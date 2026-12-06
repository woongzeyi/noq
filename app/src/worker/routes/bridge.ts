// API for the bridge agent (bridge/bambu_bridge.py) running on a makerspace laptop.
// The agent only makes outbound HTTPS calls: it polls for commands and pushes printer status.

import { Hono } from "hono";
import type { AppEnv } from "../auth.ts";
import { eventStmt, now, sha256, type JobRow, type PrinterRow } from "../db.ts";
import { finishJob, startPrinting } from "../scheduler.ts";
import { ctxOf } from "./ctx.ts";

export const bridge = new Hono<AppEnv>();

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
	const { results } = await c.env.DB.prepare(
		`SELECT c.id, c.printer_id AS printerId, c.job_id AS jobId, c.type, j.plate_index AS plateIndex, j.filename
		 FROM bridge_commands c LEFT JOIN jobs j ON j.id = c.job_id
		 WHERE c.status = 'pending' AND c.printer_id IN (${ph}) ORDER BY c.created_at`,
	)
		.bind(...printers)
		.all();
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
	if (!ok && cmd.type === "start" && cmd.job_id) {
		await returnFailedStart(c.env.DB, cmd.job_id, cmd.printer_id, error);
	}
	return c.json({ ok: true });
});

/** A failed start keeps the job's approval, queue position and waiting slot. */
async function returnFailedStart(db: D1Database, jobId: string, printerId: string, error?: string) {
	const [returned] = await db.batch([
		db.prepare(
			`UPDATE printers SET status = 'offline', current_job_id = NULL
			 WHERE id = ?2 AND current_job_id = ?1 AND status = 'reserved'
			   AND EXISTS (SELECT 1 FROM jobs WHERE id = ?1 AND printer_id = ?2 AND status = 'assigned')`,
		).bind(jobId, printerId),
		db.prepare(
			`UPDATE jobs SET status = 'queued', printer_id = NULL, spool_id = NULL, updated_at = ?3
			 WHERE id = ?1 AND printer_id = ?2 AND status = 'assigned' AND changes() = 1`,
		).bind(jobId, printerId, now()),
	]);
	if (returned?.meta.changes)
		await eventStmt(db, "dispatch_failed",
			`The printer couldn't start: ${error ?? "unknown error"}. Job returned to the queue and printer set offline.`,
			{ jobId, printerId },
		).run();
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

	const jobId = s.jobId ?? printer.current_job_id;
	if (!jobId) return c.json({ ok: true });
	const job = await db.prepare(`SELECT * FROM jobs WHERE id = ?`).bind(jobId).first<JobRow>();
	if (!job || job.printer_id !== printer.id) return c.json({ ok: true });

	const ctx = ctxOf(c);
	const progress = Math.max(0, Math.min(1, (s.progress || 0) / 100));
	const state = (s.state || "").toUpperCase();
	if (state === "FAILED" && job.status === "assigned" && s.jobId === job.id) {
		await returnFailedStart(db, job.id, printer.id, s.error);
	} else if (state === "RUNNING" && job.status === "assigned") {
		await startPrinting(ctx, job.id, "printer reported it started");
	}
	if (state === "RUNNING" || state === "PAUSE") {
		await db
			.prepare(`UPDATE jobs SET progress = ? WHERE id = ? AND status = 'printing'`)
			.bind(progress, job.id)
			.run();
	} else if (state === "FINISH" && job.status === "printing") {
		await finishJob(ctx, job.id, "done", 1);
	} else if (state === "FAILED" && job.status === "printing") {
		await finishJob(ctx, job.id, "failed", progress, s.error || "Printer reported a failure");
	}
	return c.json({ ok: true });
});
