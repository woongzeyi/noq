// Technician-only: printers, spools, settings, usage stats, bridge agents.

import { Hono } from "hono";
import type { Printer, PrinterMode, Settings, UsageStats } from "../../shared/types.ts";
import { isDemo, requireTech, type AppEnv } from "../auth.ts";
import {
	JOB_SELECT,
	eventStmt,
	getSettings,
	jobFromRow,
	newId,
	now,
	randomToken,
	saveSettings,
	sha256,
	spoolFromRow,
	type JobJoinRow,
	type PrinterRow,
	type SpoolRow,
	type Audience,
} from "../db.ts";
import { resetDemo } from "../demo.ts";
import { estimateTimes, type Plan } from "../eta.ts";
import { clearBed, tick, usageSeconds7d } from "../scheduler.ts";
import { audienceOf, ctxOf } from "./ctx.ts";

const MODES: PrinterMode[] = ["auto", "tech_manual", "student_self", "simulated"];

export const admin = new Hono<AppEnv>();

/** Printers are readable by everyone signed in (students see availability); edits are technician-only. */
admin.get("/printers", async (c) => {
	if (!c.get("user")) return c.json({ error: "Please sign in." }, 401);
	await tick(ctxOf(c));
	const eta = await estimateTimes(c.env.DB);
	return c.json({
		printers: await listPrinters(c.env.DB, audienceOf(c), eta),
		/** The plate-clearing wait the estimates assume after each print. */
		plateClearMinutes: Math.round(eta.clearMs / 60_000),
		automaticReady: await automaticReady(c.env.DB),
	});
});

/** Automatic printing needs a bridge laptop that has connected at least once. */
export async function automaticReady(db: D1Database): Promise<boolean> {
	return !!(await db
		.prepare(`SELECT 1 FROM bridges WHERE last_seen_at IS NOT NULL LIMIT 1`)
		.first());
}

const NO_BRIDGE = "Automatic printing needs a bridge laptop. Set one up under Settings first.";
/** Printer states where the mode can change straight away. */
const IDLE_STATES = ["idle", "offline", "awaiting_clear"];

export async function listPrinters(
	db: D1Database,
	audience: Audience,
	eta: Plan,
): Promise<Printer[]> {
	const { results: printers } = await db
		.prepare(`SELECT * FROM printers ORDER BY name`)
		.all<PrinterRow>();
	const { results: spools } = await db
		.prepare(`SELECT * FROM spools WHERE archived = 0 AND printer_id IS NOT NULL`)
		.all<SpoolRow>();
	const usage = await usageSeconds7d(db);
	const jobIds = printers.map((p) => p.current_job_id).filter((x): x is string => !!x);
	const jobs = jobIds.length
		? (
				await db
					.prepare(`${JOB_SELECT} WHERE j.id IN (${jobIds.map(() => "?").join(",")})`)
					.bind(...jobIds)
					.all<JobJoinRow>()
			).results
		: [];
	return printers.map((p) => {
		const spool = spools.find((s) => s.printer_id === p.id);
		const job = jobs.find((j) => j.id === p.current_job_id);
		return {
			id: p.id,
			name: p.name,
			model: p.model,
			mode: p.mode,
			pendingMode: p.pending_mode,
			status: p.status as Printer["status"],
			bedClear: !!p.bed_clear,
			currentJobId: p.current_job_id,
			spool: spool ? spoolFromRow(spool) : null,
			lastSeenAt: p.last_seen_at,
			usageSeconds7d: Math.round(usage.get(p.id) ?? 0),
			currentJob: job
				? {
						...jobFromRow(job, null, audience),
						estStartAt: eta.jobs.get(job.id)?.startAt ?? null,
						estReadyAt: eta.jobs.get(job.id)?.readyAt ?? null,
					}
				: null,
			freeAt: eta.printers.get(p.id)?.freeAt ?? null,
			bookedUntil: eta.printers.get(p.id)?.bookedUntil ?? null,
			plannedJobs: eta.printers.get(p.id)?.plannedJobs ?? 0,
		};
	});
}

admin.use(requireTech);

admin.post("/printers", async (c) => {
	const b = await c.req.json<{ name: string; model: string; mode?: PrinterMode }>();
	if (!b.name?.trim() || !b.model?.trim())
		return c.json({ error: "Name and model are required." }, 400);
	const mode = MODES.includes(b.mode as PrinterMode) ? b.mode : "simulated";
	if (mode === "auto" && !(await automaticReady(c.env.DB)))
		return c.json({ error: NO_BRIDGE }, 409);
	const id = newId("prn_");
	await c.env.DB.prepare(
		`INSERT INTO printers (id, name, model, mode, created_at) VALUES (?, ?, ?, ?, ?)`,
	)
		.bind(id, b.name.trim(), b.model.trim(), mode, now())
		.run();
	return c.json({ id });
});

admin.patch("/printers/:id", async (c) => {
	const b = await c.req.json<{
		name?: string;
		model?: string;
		mode?: PrinterMode;
		offline?: boolean;
	}>();
	const p = await c.env.DB.prepare(`SELECT * FROM printers WHERE id = ?`)
		.bind(c.req.param("id"))
		.first<PrinterRow>();
	if (!p) return c.json({ error: "Not found." }, 404);
	if (b.mode && !MODES.includes(b.mode)) return c.json({ error: "Unknown mode." }, 400);
	if (b.mode && b.mode !== p.mode && !IDLE_STATES.includes(p.status))
		return c.json({ error: "Change the mode when the printer isn't busy." }, 409);
	if (b.mode === "auto" && p.mode !== "auto" && !(await automaticReady(c.env.DB)))
		return c.json({ error: NO_BRIDGE }, 409);
	let status = p.status;
	if (b.offline === true) {
		if (!["idle", "awaiting_clear", "offline"].includes(p.status))
			return c.json({ error: "Wait for the current print to finish." }, 409);
		status = "offline";
	}
	if (b.offline === false && p.status === "offline")
		status = p.bed_clear ? "idle" : "awaiting_clear";
	await c.env.DB.batch([
		c.env.DB.prepare(
			`UPDATE printers SET name = ?, model = ?, mode = ?, status = ?,
			   pending_mode = CASE WHEN ? THEN NULL ELSE pending_mode END WHERE id = ?`,
		).bind(
			b.name?.trim() || p.name,
			b.model?.trim() || p.model,
			b.mode || p.mode,
			status,
			b.mode ? 1 : 0,
			p.id,
		),
		eventStmt(c.env.DB, "printer_updated", `Printer settings changed.`, { printerId: p.id }),
	]);
	await tick(ctxOf(c));
	return c.json({ ok: true });
});

/**
 * Lab-wide "How prints start": every printer switches to `mode`. Idle ones switch now; busy ones
 * switch when their current print ends (the scheduler applies pending_mode).
 */
admin.post("/printers/mode", async (c) => {
	const { mode } = await c.req.json<{ mode: PrinterMode }>();
	if (!MODES.includes(mode)) return c.json({ error: "Unknown mode." }, 400);
	if (mode === "auto" && !(await automaticReady(c.env.DB)))
		return c.json({ error: NO_BRIDGE }, 409);
	const idle = IDLE_STATES.map((s) => `'${s}'`).join(",");
	const res = await c.env.DB.batch([
		c.env.DB.prepare(
			`UPDATE printers SET pending_mode = CASE WHEN status IN (${idle}) OR mode = ?1 THEN NULL ELSE ?1 END,
			   mode = CASE WHEN status IN (${idle}) THEN ?1 ELSE mode END`,
		).bind(mode),
		c.env.DB.prepare(`SELECT COUNT(*) AS n FROM printers WHERE pending_mode IS NOT NULL`),
		eventStmt(c.env.DB, "printer_updated", "How prints start changed for every printer.", {}),
	]);
	await tick(ctxOf(c));
	const waiting = (res[1]!.results[0] as { n: number }).n;
	return c.json({ ok: true, waiting });
});

admin.delete("/printers/:id", async (c) => {
	const p = await c.env.DB.prepare(`SELECT * FROM printers WHERE id = ?`)
		.bind(c.req.param("id"))
		.first<PrinterRow>();
	if (!p) return c.json({ error: "Not found." }, 404);
	if (p.current_job_id) return c.json({ error: "This printer has a job on it." }, 409);
	await c.env.DB.batch([
		c.env.DB.prepare(`UPDATE spools SET printer_id = NULL WHERE printer_id = ?`).bind(p.id),
		c.env.DB.prepare(`DELETE FROM printers WHERE id = ?`).bind(p.id),
	]);
	return c.json({ ok: true });
});

/** Technician cleared the plate directly from the printer card. */
admin.post("/printers/:id/clear-bed", async (c) => {
	const p = await c.env.DB.prepare(`SELECT * FROM printers WHERE id = ?`)
		.bind(c.req.param("id"))
		.first<PrinterRow>();
	if (!p) return c.json({ error: "Not found." }, 404);
	if (p.status === "printing" || p.status === "reserved")
		return c.json({ error: "The printer is busy." }, 409);
	await clearPlate(ctxOf(c), p, c.get("user")!.id);
	return c.json({ ok: true });
});

/** "Plate cleared" on a printer, from the web app or Telegram. */
export async function clearPlate(ctx: ReturnType<typeof ctxOf>, p: PrinterRow, userId: string) {
	// A print on the plate: clear it the same way as from the job (a finished one waits at the lab for its student).
	if (p.current_job_id && (await clearBed(ctx, p.current_job_id, userId))) return;
	await ctx.env.DB.batch([
		ctx.env.DB.prepare(
			`UPDATE printers SET bed_clear = 1, current_job_id = NULL, status = CASE WHEN status = 'offline' THEN 'offline' ELSE 'idle' END WHERE id = ?`,
		).bind(p.id),
		eventStmt(ctx.env.DB, "collected", "Plate cleared by technician.", {
			printerId: p.id,
			jobId: p.current_job_id,
		}),
	]);
	await tick(ctx);
}

// ---------------------------------------------------------------- spools

admin.get("/spools", async (c) => {
	const { results } = await c.env.DB.prepare(
		`SELECT * FROM spools WHERE archived = 0 ORDER BY material, color_name, remaining_g`,
	).all<SpoolRow>();
	return c.json({ spools: results.map(spoolFromRow) });
});

admin.post("/spools", async (c) => {
	const b = await c.req.json<{
		material: string;
		colorHex: string;
		colorName: string;
		grams: number;
		remainingGrams?: number;
	}>();
	if (!b.material?.trim() || !b.colorName?.trim() || !(b.grams > 0))
		return c.json({ error: "Material, colour and weight are required." }, 400);
	const id = newId("spl_");
	await c.env.DB.prepare(
		`INSERT INTO spools (id, material, color_hex, color_name, initial_g, remaining_g, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
	)
		.bind(
			id,
			b.material.trim().toUpperCase(),
			b.colorHex || "#FFFFFF",
			b.colorName.trim(),
			b.grams,
			b.remainingGrams ?? b.grams,
			now(),
		)
		.run();
	return c.json({ id });
});

/** Correct the remaining weight (e.g. after weighing), change the warning level, or archive. */
admin.patch("/spools/:id", async (c) => {
	const b = await c.req.json<{
		remainingGrams?: number;
		lowThresholdGrams?: number;
		archived?: boolean;
	}>();
	const s = await c.env.DB.prepare(`SELECT * FROM spools WHERE id = ?`)
		.bind(c.req.param("id"))
		.first<SpoolRow>();
	if (!s) return c.json({ error: "Not found." }, 404);
	if (b.archived && s.printer_id) {
		const busy = await c.env.DB.prepare(`SELECT status FROM printers WHERE id = ?`)
			.bind(s.printer_id)
			.first<{ status: string }>();
		if (busy && ["printing", "reserved"].includes(busy.status))
			return c.json({ error: "This spool is in use." }, 409);
	}
	await c.env.DB.prepare(
		`UPDATE spools SET remaining_g = ?, low_threshold_g = ?, archived = ?, printer_id = CASE WHEN ? THEN NULL ELSE printer_id END WHERE id = ?`,
	)
		.bind(
			b.remainingGrams ?? s.remaining_g,
			b.lowThresholdGrams ?? s.low_threshold_g,
			b.archived ? 1 : 0,
			b.archived ? 1 : 0,
			s.id,
		)
		.run();
	if (b.remainingGrams !== undefined && Math.abs(b.remainingGrams - s.remaining_g) > 0.5)
		await eventStmt(
			c.env.DB,
			"spool_adjusted",
			`${s.color_name} ${s.material} corrected from ${Math.round(s.remaining_g)} g to ${Math.round(b.remainingGrams)} g.`,
			{ printerId: s.printer_id },
		).run();
	await tick(ctxOf(c));
	return c.json({ ok: true });
});

/** Load a spool onto a printer (unloads whatever was there). spoolId null = unload. */
admin.post("/printers/:id/spool", async (c) => {
	const { spoolId } = await c.req.json<{ spoolId: string | null }>();
	const p = await c.env.DB.prepare(`SELECT * FROM printers WHERE id = ?`)
		.bind(c.req.param("id"))
		.first<PrinterRow>();
	if (!p) return c.json({ error: "Not found." }, 404);
	if (["printing", "reserved"].includes(p.status))
		return c.json({ error: "Swap filament when the printer isn't busy." }, 409);
	const stmts = [
		c.env.DB.prepare(`UPDATE spools SET printer_id = NULL WHERE printer_id = ?`).bind(p.id),
	];
	if (spoolId)
		stmts.push(
			c.env.DB.prepare(`UPDATE spools SET printer_id = ? WHERE id = ? AND archived = 0`).bind(
				p.id,
				spoolId,
			),
		);
	stmts.push(
		eventStmt(c.env.DB, "spool_loaded", spoolId ? "Filament changed." : "Filament unloaded.", {
			printerId: p.id,
		}),
	);
	await c.env.DB.batch(stmts);
	await tick(ctxOf(c));
	return c.json({ ok: true });
});

// ---------------------------------------------------------------- settings & stats

admin.get("/settings", async (c) => c.json({ settings: await getSettings(c.env.DB) }));

admin.put("/settings", async (c) => {
	const b = await c.req.json<Partial<Settings>>();
	const clean: Partial<Settings> = {};
	if (b.maxQueuedPerUser !== undefined)
		clean.maxQueuedPerUser = Math.max(1, Math.min(20, Math.round(b.maxQueuedPerUser)));
	if (b.maxPrintingPerUser !== undefined)
		clean.maxPrintingPerUser = Math.max(1, Math.min(10, Math.round(b.maxPrintingPerUser)));
	if (b.colorMatch === "strict" || b.colorMatch === "material_only")
		clean.colorMatch = b.colorMatch;
	if (b.requeuePosition === "keep" || b.requeuePosition === "back")
		clean.requeuePosition = b.requeuePosition;
	if (b.slotWindowMinutes !== undefined)
		clean.slotWindowMinutes = Math.max(5, Math.min(240, Math.round(b.slotWindowMinutes)));
	if (b.simSpeed !== undefined) clean.simSpeed = Math.max(1, Math.min(600, Math.round(b.simSpeed)));
	if (typeof b.aiCheck === "boolean") clean.aiCheck = b.aiCheck;
	if (typeof b.retryNeedsApproval === "boolean") clean.retryNeedsApproval = b.retryNeedsApproval;
	if (b.techAlerts && typeof b.techAlerts === "object") {
		const current = (await getSettings(c.env.DB)).techAlerts;
		clean.techAlerts = { ...current };
		for (const k of Object.keys(current) as (keyof typeof current)[])
			if (typeof b.techAlerts[k] === "boolean") clean.techAlerts[k] = b.techAlerts[k];
	}
	if (b.openingHours) {
		const hhmm = /^([01]\d|2[0-3]):[0-5]\d$/;
		if (!hhmm.test(b.openingHours.open) || !hhmm.test(b.openingHours.close))
			return c.json({ error: "Use HH:MM times." }, 400);
		clean.openingHours = {
			enabled: !!b.openingHours.enabled,
			open: b.openingHours.open,
			close: b.openingHours.close,
		};
	}
	const settings = await saveSettings(c.env.DB, clean);
	await tick(ctxOf(c));
	return c.json({ settings });
});

admin.get("/stats", async (c) => {
	const db = c.env.DB;
	const t = now();
	const d7 = t - 7 * 86400_000;
	const d30 = t - 30 * 86400_000;
	const usage = await usageSeconds7d(db);
	const { results: printers } = await db
		.prepare(`SELECT id, name FROM printers ORDER BY name`)
		.all<{ id: string; name: string }>();
	const { results: grams7 } = await db
		.prepare(
			`SELECT printer_id, SUM(grams) AS g FROM usage WHERE created_at > ? GROUP BY printer_id`,
		)
		.bind(d7)
		.all<{ printer_id: string; g: number }>();
	const { results: perMaterial } = await db
		.prepare(
			`SELECT material, SUM(grams) AS grams FROM usage WHERE created_at > ? GROUP BY material ORDER BY grams DESC`,
		)
		.bind(d30)
		.all<{ material: string; grams: number }>();
	const { results: perUser } = await db
		.prepare(
			`SELECT u.user_id AS userId, us.name AS name, SUM(u.grams) AS grams, COUNT(*) AS jobs
			 FROM usage u JOIN users us ON us.id = u.user_id WHERE u.created_at > ?
			 GROUP BY u.user_id ORDER BY grams DESC LIMIT 20`,
		)
		.bind(d30)
		.all<{ userId: string; name: string; grams: number; jobs: number }>();
	const { results: recent } = await db
		.prepare(
			`SELECT u.job_id AS jobId, COALESCE(j.title, 'Earlier print') AS title, us.name AS ownerName,
			   COALESCE(p.name, '?') AS printerName, u.grams, u.seconds, u.outcome, u.created_at AS createdAt
			 FROM usage u
			 JOIN users us ON us.id = u.user_id
			 LEFT JOIN jobs j ON j.id = u.job_id
			 LEFT JOIN printers p ON p.id = u.printer_id
			 ORDER BY u.created_at DESC LIMIT 50`,
		)
		.all<UsageStats["recent"][number]>();
	const stats: UsageStats = {
		perPrinter: printers.map((p) => ({
			printerId: p.id,
			name: p.name,
			seconds7d: Math.round(usage.get(p.id) ?? 0),
			grams7d: Math.round((grams7.find((g) => g.printer_id === p.id)?.g ?? 0) * 10) / 10,
		})),
		perMaterial30d: perMaterial.map((m) => ({
			material: m.material,
			grams: Math.round(m.grams * 10) / 10,
		})),
		perUser30d: perUser.map((u) => ({ ...u, grams: Math.round(u.grams * 10) / 10 })),
		recent,
	};
	return c.json({ stats });
});

/** Spreadsheet export of the filament history (what the technician used to keep by hand). */
admin.get("/usage.csv", async (c) => {
	const { results } = await c.env.DB.prepare(
		`SELECT u.created_at, us.name, us.email, COALESCE(j.title, '') AS title, COALESCE(p.name, '') AS printer,
		   u.material, COALESCE(s.color_name, '') AS colour, u.grams, u.seconds, u.outcome
		 FROM usage u JOIN users us ON us.id = u.user_id
		 LEFT JOIN jobs j ON j.id = u.job_id LEFT JOIN printers p ON p.id = u.printer_id LEFT JOIN spools s ON s.id = u.spool_id
		 ORDER BY u.created_at DESC`,
	).all<Record<string, string | number>>();
	const cell = (v: string | number) => `"${String(v).replace(/"/g, '""')}"`;
	const lines = [
		"date,student,email,print,printer,material,colour,grams,print_minutes,outcome",
		...results.map((r) =>
			[
				new Date(r.created_at as number).toISOString(),
				r.name,
				r.email,
				r.title,
				r.printer,
				r.material,
				r.colour,
				r.grams,
				Math.round((r.seconds as number) / 60),
				r.outcome,
			]
				.map(cell)
				.join(","),
		),
	];
	return new Response(lines.join("\n"), {
		headers: {
			"content-type": "text/csv",
			"content-disposition": `attachment; filename="filament-usage.csv"`,
		},
	});
});

// ---------------------------------------------------------------- bridges

admin.get("/bridges", async (c) => {
	const { results } = await c.env.DB.prepare(
		`SELECT id, name, last_seen_at AS lastSeenAt FROM bridges ORDER BY created_at`,
	).all();
	return c.json({ bridges: results });
});

/** Creates a bridge token. Shown once; only its hash is stored. */
admin.post("/bridges", async (c) => {
	const { name } = await c.req.json<{ name?: string }>().catch(() => ({ name: "" }));
	const token = `bridge_${randomToken()}`;
	const id = newId("brg_");
	await c.env.DB.prepare(
		`INSERT INTO bridges (id, name, token_hash, created_at) VALUES (?, ?, ?, ?)`,
	)
		.bind(id, name?.trim() || "3D Printer Hub laptop", await sha256(token), now())
		.run();
	return c.json({ id, token });
});

admin.delete("/bridges/:id", async (c) => {
	await c.env.DB.prepare(`DELETE FROM bridges WHERE id = ?`).bind(c.req.param("id")).run();
	return c.json({ ok: true });
});

admin.post("/demo/reset", async (c) => {
	if (!isDemo(c.env)) return c.json({ error: "Only on the demo deployment." }, 403);
	await resetDemo(c.env);
	return c.json({ ok: true });
});
