// API for the bridge agent (bridge/bambu_bridge.py) running on a 3D Printer Hub laptop.
// The agent only makes outbound HTTPS calls: it polls for commands and pushes printer status.

import { Hono } from "hono";
import type { AppEnv } from "../auth.ts";
import { eventStmt, newId, now, sha256, type JobRow, type PrinterRow } from "../db.ts";
import { notifyTechnicians, refreshJobMessages } from "../notify.ts";
import { finishJob, startPrinting, tick } from "../scheduler.ts";
import { ctxOf } from "./ctx.ts";

export const bridge = new Hono<AppEnv>();

/** A command handed to a bridge with no answer after this long is handed out again. */
const RESEND_MS = 10 * 60_000;

bridge.use(async (c, next) => {
	const token = c.req.header("authorization")?.replace(/^Bearer\s+/i, "");
	if (!token) return c.json({ error: "Missing bridge token." }, 401);
	const row = await c.env.DB.prepare(`SELECT id FROM bridges WHERE token_hash = ?`)
		.bind(await sha256(token))
		.first<{ id: string }>();
	if (!row) return c.json({ error: "Unknown bridge token." }, 401);
	await c.env.DB.prepare(`UPDATE bridges SET last_seen_at = ? WHERE id = ?`)
		.bind(now(), row.id)
		.run();
	await next();
});

/**
 * Poll. Body: { printers: ["prn_..."] } — the printer ids this agent manages (from its config).
 * Marks them as seen (so the scheduler will dispatch to them) and returns pending commands.
 */
bridge.post("/poll", async (c) => {
	const { printers } = await c.req.json<{ printers: string[] }>();
	if (!Array.isArray(printers) || !printers.length) return c.json({ commands: [] });
	const ph = printers.map(() => "?").join(",");
	const t = now();
	await c.env.DB.prepare(
		`UPDATE printers SET last_seen_at = ? WHERE id IN (${ph}) AND mode = 'auto'`,
	)
		.bind(t, ...printers)
		.run();
	// Each command goes out once. One handed out but never answered (the laptop crashed or lost
	// the network mid-upload) goes out again after RESEND_MS.
	const { results } = await c.env.DB.prepare(
		`SELECT c.id, c.printer_id AS printerId, c.job_id AS jobId, c.type, j.plate_index AS plateIndex,
		   j.filename, j.title
		 FROM bridge_commands c LEFT JOIN jobs j ON j.id = c.job_id
		 WHERE c.printer_id IN (${ph})
		   AND (c.status = 'pending' OR (c.status = 'sent' AND c.updated_at < ?))
		 ORDER BY c.created_at`,
	)
		.bind(...printers, t - RESEND_MS)
		.all<{ id: string }>();
	if (results.length) {
		const ids = results.map(() => "?").join(",");
		await c.env.DB.prepare(
			`UPDATE bridge_commands SET status = 'sent', updated_at = ? WHERE id IN (${ids})`,
		)
			.bind(t, ...results.map((r) => r.id))
			.run();
	}
	return c.json({ commands: results });
});

/** Command result: { ok: boolean, error?: string }. */
bridge.post("/commands/:id/result", async (c) => {
	const { ok, error } = await c.req.json<{ ok: boolean; error?: string }>();
	const cmd = await c.env.DB.prepare(`SELECT * FROM bridge_commands WHERE id = ?`)
		.bind(c.req.param("id"))
		.first<{ id: string; job_id: string | null; printer_id: string; type: string }>();
	if (!cmd) return c.json({ error: "Not found." }, 404);
	await c.env.DB.prepare(
		`UPDATE bridge_commands SET status = ?, error = ?, updated_at = ? WHERE id = ?`,
	)
		.bind(ok ? "done" : "error", error ?? null, now(), cmd.id)
		.run();
	// Only when this answer really sent the print back (not a late or repeated answer).
	if (
		!ok &&
		cmd.type === "start" &&
		cmd.job_id &&
		(await returnFailedStart(c.env.DB, cmd.job_id, cmd.printer_id, error))
	) {
		const ctx = ctxOf(c);
		const p = await c.env.DB.prepare(`SELECT name FROM printers WHERE id = ?`)
			.bind(cmd.printer_id)
			.first<{ name: string }>();
		ctx.bg(
			notifyTechnicians(
				c.env,
				"printerProblem",
				`Couldn't start a print on ${p?.name ?? "a printer"}`,
				cmd.job_id,
				`${error ?? "Unknown error"}\n\nThe print went back to the front of its place in the queue and ${p?.name ?? "the printer"} is out of rotation until you put it back online (Printers page).`,
				ctx.appUrl,
			),
		);
		await tick(ctx);
	}
	return c.json({ ok: true });
});

/** A failed start keeps the job's approval, queue position and waiting slot. */
async function returnFailedStart(
	db: D1Database,
	jobId: string,
	printerId: string,
	error?: string,
): Promise<boolean> {
	const [returned] = await db.batch([
		db
			.prepare(
				`UPDATE printers SET status = 'offline', current_job_id = NULL
			 WHERE id = ?2 AND current_job_id = ?1 AND status = 'reserved'
			   AND EXISTS (SELECT 1 FROM jobs WHERE id = ?1 AND printer_id = ?2 AND status = 'assigned')`,
			)
			.bind(jobId, printerId),
		db
			.prepare(
				`UPDATE jobs SET status = 'queued', printer_id = NULL, spool_id = NULL, updated_at = ?3
			 WHERE id = ?1 AND printer_id = ?2 AND status = 'assigned' AND changes() = 1`,
			)
			.bind(jobId, printerId, now()),
	]);
	if (!returned?.meta.changes) return false;
	await eventStmt(
		db,
		"dispatch_failed",
		`The printer couldn't start: ${error ?? "unknown error"}. Job returned to the queue and printer set offline.`,
		{ jobId, printerId },
	).run();
	return true;
}

/** The .3mf for a start command. */
bridge.get("/jobs/:id/file", async (c) => {
	const job = await c.env.DB.prepare(`SELECT file_key FROM jobs WHERE id = ?`)
		.bind(c.req.param("id"))
		.first<{ file_key: string }>();
	if (!job) return c.json({ error: "Not found." }, 404);
	const obj = await c.env.FILES.get(job.file_key);
	if (!obj) return c.json({ error: "File missing." }, 404);
	return new Response(obj.body, { headers: { "content-type": "application/octet-stream" } });
});

/**
 * Status report from a printer's MQTT feed.
 * { printerId, jobId (the job the agent started, or null), state: gcode_state, progress: 0..100, remainingMinutes, error? }
 */
bridge.post("/status", async (c) => {
	const s = await c.req.json<{
		printerId: string;
		jobId: string | null;
		state: string;
		progress: number;
		remainingMinutes?: number;
		error?: string;
		/** The name of the print the printer says it's on (bridges from v2 on). */
		subtask?: string | null;
	}>();
	const db = c.env.DB;
	const printer = await db
		.prepare(`SELECT * FROM printers WHERE id = ?`)
		.bind(s.printerId)
		.first<PrinterRow>();
	if (!printer) return c.json({ error: "Unknown printer." }, 404);
	await db
		.prepare(`UPDATE printers SET last_seen_at = ? WHERE id = ?`)
		.bind(now(), printer.id)
		.run();

	// Which of our jobs is this about? The bridge says, or the printer's own print name says (it's
	// the job id we sent). A print someone started on the printer's screen is not ours: leave it.
	const ours = (id: string | null | undefined) => !!id && !!s.subtask && s.subtask.startsWith(id);
	let jobId = s.jobId ?? null;
	if (!jobId && printer.current_job_id) {
		if (s.subtask === undefined) jobId = printer.current_job_id; // older bridge: trust it
		else if (ours(printer.current_job_id)) jobId = printer.current_job_id;
	}
	if (!jobId) return c.json({ ok: true });
	const job = await db.prepare(`SELECT * FROM jobs WHERE id = ?`).bind(jobId).first<JobRow>();
	if (!job || job.printer_id !== printer.id) return c.json({ ok: true });

	const ctx = ctxOf(c);
	const progress = Math.max(0, Math.min(1, (s.progress || 0) / 100));
	const state = (s.state || "").toUpperCase();
	// Safety net: the printer is running a job that was cancelled here (say, while it was being
	// uploaded). Tell it to stop, once.
	if (
		["PREPARE", "RUNNING", "SLICING", "PAUSE"].includes(state) &&
		["cancelled", "rejected"].includes(job.status)
	) {
		const t = now();
		await db
			.prepare(
				`INSERT INTO bridge_commands (id, printer_id, job_id, type, status, created_at, updated_at)
				 SELECT ?, ?, ?, 'stop', 'pending', ?, ?
				 WHERE NOT EXISTS (SELECT 1 FROM bridge_commands WHERE job_id = ? AND type = 'stop' AND created_at > ?)`,
			)
			.bind(newId("c_"), printer.id, job.id, t, t, job.id, t - 5 * 60_000)
			.run();
		return c.json({ ok: true });
	}
	// The printer says this print of ours failed before it really got going: back to the queue.
	if (state === "FAILED" && job.status === "assigned" && (s.jobId === job.id || ours(job.id))) {
		await returnFailedStart(db, job.id, printer.id, s.error);
	} else if (state === "RUNNING" && job.status === "assigned") {
		// Only RUNNING counts as started: a print can still fail while heating and levelling (PREPARE).
		await startPrinting(ctx, job.id, "printer reported it started");
	}
	if (state === "RUNNING" || state === "PAUSE") {
		await db
			.prepare(`UPDATE jobs SET progress = ? WHERE id = ? AND status = 'printing'`)
			.bind(progress, job.id)
			.run();
		await notePause(ctx, job.id, printer.name, state === "PAUSE", s.error);
	} else if (state === "FINISH" && job.status === "printing") {
		await finishJob(ctx, job.id, "done", 1);
	} else if (state === "FAILED" && job.status === "printing") {
		await finishJob(ctx, job.id, "failed", progress, s.error || "Printer reported a failure");
	}
	return c.json({ ok: true });
});

/**
 * The printer paused itself (filament ran out, a fault, someone pressed pause): note it once on the
 * print and tell the technicians; note it again when it carries on.
 */
async function notePause(
	ctx: ReturnType<typeof ctxOf>,
	jobId: string,
	printerName: string,
	paused: boolean,
	error?: string,
) {
	const db = ctx.env.DB;
	const last = await db
		.prepare(
			`SELECT type FROM events WHERE job_id = ? AND type IN ('paused','resumed') ORDER BY created_at DESC, rowid DESC LIMIT 1`,
		)
		.bind(jobId)
		.first<{ type: string }>();
	const wasPaused = last?.type === "paused";
	if (paused && !wasPaused) {
		await eventStmt(db, "paused", `Paused on ${printerName}${error ? ` (${error})` : ""}.`, {
			jobId,
		}).run();
		ctx.bg(
			notifyTechnicians(
				ctx.env,
				"printerProblem",
				`Paused on ${printerName}`,
				jobId,
				`${error ? `${error}. ` : ""}Check the printer (filament, the plate, the screen) and resume it there, or stop the print.`,
				ctx.appUrl,
			),
		);
	} else if (!paused && wasPaused) {
		await eventStmt(db, "resumed", `Printing again on ${printerName}.`, { jobId }).run();
		ctx.bg(refreshJobMessages(ctx.env, jobId, ctx.appUrl));
	}
}
