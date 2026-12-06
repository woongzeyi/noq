// The scheduler: matches queued jobs to printers, drives job state changes, and keeps the
// filament inventory in step. See docs/PROJECT.md sections 5.5 to 5.7.
//
// Concurrency: every claim (job or printer) is a conditional UPDATE that checks the
// current status, so two overlapping ticks can't assign the same job or printer twice.

import type { Settings } from "../shared/types.ts";
import {
	eventStmt,
	getSettings,
	newId,
	now,
	type JobRow,
	type PrinterRow,
	type SpoolRow,
} from "./db.ts";
import { notifyStudent, notifyTechnicians } from "./notify.ts";

export interface Ctx {
	env: Env;
	appUrl: string;
	/** Runs work after the response is sent (notifications). */
	bg: (p: Promise<unknown>) => void;
}

const BRIDGE_STALE_MS = 2 * 60_000;
const MYT_OFFSET_MIN = 8 * 60; // Malaysia is UTC+8, no daylight saving

// ---------------------------------------------------------------- tick

/** Brings everything up to date. Called by the cron trigger and after every state change. */
export async function tick(ctx: Ctx): Promise<void> {
	const settings = await getSettings(ctx.env.DB);
	await advanceSimulated(ctx, settings);
	await expireSlots(ctx);
	await assignQueued(ctx, settings);
}

/** Isolated test-only mode: one job at a time on a compatible printer, about 60 seconds each,
 *  to exercise the collection workflow without touching real timing or the bridge. */
export const COLLECTION_TEST_SECONDS = 60;

async function advanceSimulated(ctx: Ctx, settings: Settings): Promise<void> {
	const { results } = await ctx.env.DB.prepare(
		`SELECT j.*, p.mode AS printer_mode FROM jobs j JOIN printers p ON p.id = j.printer_id
		 WHERE j.status = 'printing' AND (p.mode = 'simulated' OR p.mode = 'collection_test')`,
	).all<JobRow & { printer_mode: string }>();
	const t = now();
	for (const job of results) {
		// Test mode ignores est_seconds and simSpeed: every job takes the same minute.
		const duration =
			job.printer_mode === "collection_test"
				? COLLECTION_TEST_SECONDS
				: Math.max(1, job.est_seconds / Math.max(1, settings.simSpeed));
		const elapsed = (t - (job.started_at ?? t)) / 1000;
		const progress = Math.min(1, elapsed / Math.max(1, duration));
		if (progress >= 1) {
			await finishJob(ctx, job.id, "done", 1);
		} else if (progress - job.progress > 0.005) {
			await ctx.env.DB.prepare(`UPDATE jobs SET progress = ? WHERE id = ? AND status = 'printing'`)
				.bind(progress, job.id)
				.run();
		}
	}
}

async function expireSlots(ctx: Ctx): Promise<void> {
	const { results } = await ctx.env.DB.prepare(
		`SELECT * FROM jobs WHERE status = 'slot_offered' AND slot_expires_at < ?`,
	)
		.bind(now())
		.all<JobRow>();
	for (const job of results) {
		const t = now();
		const res = await ctx.env.DB.batch([
			// To the back of the queue, so the printer goes to the next person rather than straight back to this job.
			ctx.env.DB.prepare(
				`UPDATE jobs SET status = 'queued', printer_id = NULL, spool_id = NULL, slot_expires_at = NULL, queue_pos = ?, updated_at = ?
				 WHERE id = ? AND status = 'slot_offered'`,
			).bind(t, t, job.id),
			ctx.env.DB.prepare(
				`UPDATE printers SET status = 'idle', current_job_id = NULL WHERE id = ? AND current_job_id = ?`,
			).bind(job.printer_id, job.id),
			eventStmt(
				ctx.env.DB,
				"slot_expired",
				"Slot expired without the print being started; moved to the back of the queue.",
				{
					jobId: job.id,
					printerId: job.printer_id,
				},
			),
		]);
		if (res[0]!.meta.changes) ctx.bg(notifyStudent(ctx.env, job.id, "slot_expired", ctx.appUrl));
	}
}

function withinOpeningHours(settings: Settings, durationS: number): boolean {
	const oh = settings.openingHours;
	if (!oh.enabled) return true;
	const toMin = (hhmm: string) => {
		const [h, m] = hhmm.split(":").map(Number);
		return (h ?? 0) * 60 + (m ?? 0);
	};
	const nowMin = (Math.floor(now() / 60_000) + MYT_OFFSET_MIN) % 1440;
	const open = toMin(oh.open);
	const close = toMin(oh.close);
	return nowMin >= open && nowMin + durationS / 60 <= close;
}

function colourClose(a: string, b: string): boolean {
	const rgb = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
	const [x, y] = [rgb(a), rgb(b)];
	if (x.some(Number.isNaN) || y.some(Number.isNaN)) return a.toUpperCase() === b.toUpperCase();
	// Slicer presets and real spools rarely share the exact hex; allow near matches.
	return Math.hypot(x[0]! - y[0]!, x[1]! - y[1]!, x[2]! - y[2]!) < 60;
}

/** Print-seconds per printer over the last 7 days, including prints running now. */
export async function usageSeconds7d(db: D1Database): Promise<Map<string, number>> {
	const since = now() - 7 * 86400_000;
	const { results } = await db
		.prepare(
			`SELECT printer_id, SUM(seconds) AS s FROM usage WHERE created_at > ? GROUP BY printer_id`,
		)
		.bind(since)
		.all<{ printer_id: string; s: number }>();
	const m = new Map(results.map((r) => [r.printer_id, r.s]));
	const { results: running } = await db
		.prepare(`SELECT printer_id, est_seconds, progress FROM jobs WHERE status = 'printing'`)
		.all<{ printer_id: string; est_seconds: number; progress: number }>();
	for (const r of running)
		m.set(r.printer_id, (m.get(r.printer_id) ?? 0) + r.est_seconds * r.progress);
	return m;
}

async function assignQueued(ctx: Ctx, settings: Settings): Promise<void> {
	const db = ctx.env.DB;
	const { results: queued } = await db
		.prepare(`SELECT * FROM jobs WHERE status = 'queued' ORDER BY priority DESC, queue_pos ASC`)
		.all<JobRow>();
	if (!queued.length) return;

	const { results: printers } = await db
		.prepare(`SELECT * FROM printers WHERE status = 'idle' AND bed_clear = 1`)
		.all<PrinterRow>();
	const t = now();
	let free = printers.filter(
		(p) => p.mode !== "auto" || (p.last_seen_at !== null && t - p.last_seen_at < BRIDGE_STALE_MS),
	);
	if (!free.length) return;

	const { results: spools } = await db
		.prepare(`SELECT * FROM spools WHERE archived = 0 AND printer_id IS NOT NULL`)
		.all<SpoolRow>();
	const spoolOf = new Map(spools.map((s) => [s.printer_id!, s]));
	const usage = await usageSeconds7d(db);

	// Jobs each student already has on printers.
	const { results: active } = await db
		.prepare(
			`SELECT user_id, COUNT(*) AS n FROM jobs WHERE status IN ('assigned','slot_offered','printing') GROUP BY user_id`,
		)
		.all<{ user_id: string; n: number }>();
	const activeByUser = new Map(active.map((a) => [a.user_id, a.n]));

	for (const job of queued) {
		if (!free.length) break;
		if ((activeByUser.get(job.user_id) ?? 0) >= settings.maxPrintingPerUser) continue;
		if (!withinOpeningHours(settings, job.est_seconds)) continue;

		const eligible = free.filter((p) => {
			const s = spoolOf.get(p.id);
			if (!s) return false;
			if (job.printer_model && p.model !== job.printer_model) return false;
			if (s.material.toUpperCase() !== job.material.toUpperCase()) return false;
			if (settings.colorMatch === "strict" && !colourClose(s.color_hex, job.color_hex))
				return false;
			return s.remaining_g >= job.est_grams;
		});
		if (!eligible.length) continue;

		// Even use: least print-hours over the last 7 days. Never wait for a "fairer" printer.
		// Ties (e.g. two unused printers) go to the lower name, so the choice is predictable.
		eligible.sort(
			(a, b) => (usage.get(a.id) ?? 0) - (usage.get(b.id) ?? 0) || a.name.localeCompare(b.name),
		);
		const printer = eligible[0]!;
		const spool = spoolOf.get(printer.id)!;

		const claimed = await assign(ctx, settings, job, printer, spool);
		if (claimed) {
			free = free.filter((p) => p.id !== printer.id);
			activeByUser.set(job.user_id, (activeByUser.get(job.user_id) ?? 0) + 1);
		}
	}
}

async function assign(
	ctx: Ctx,
	settings: Settings,
	job: JobRow,
	printer: PrinterRow,
	spool: SpoolRow,
): Promise<boolean> {
	const db = ctx.env.DB;
	const t = now();
	const claim = await db
		.prepare(
			`UPDATE printers SET status = 'reserved', current_job_id = ? WHERE id = ? AND status = 'idle' AND bed_clear = 1`,
		)
		.bind(job.id, printer.id)
		.run();
	if (!claim.meta.changes) return false;

	let status: string;
	let slotExpires: number | null = null;
	let startedAt: number | null = null;
	switch (printer.mode) {
		case "simulated":
		case "collection_test":
			status = "printing";
			startedAt = t;
			break;
		case "student_self":
			status = "slot_offered";
			slotExpires = t + settings.slotWindowMinutes * 60_000;
			break;
		default: // auto, tech_manual
			status = "assigned";
	}

	const res = await db
		.prepare(
			`UPDATE jobs SET status = ?, printer_id = ?, spool_id = ?, slot_expires_at = ?, started_at = ?,
			   progress = 0, attempts = attempts + 1, updated_at = ?
			 WHERE id = ? AND status = 'queued'`,
		)
		.bind(status, printer.id, spool.id, slotExpires, startedAt, t, job.id)
		.run();
	if (!res.meta.changes) {
		await db
			.prepare(
				`UPDATE printers SET status = 'idle', current_job_id = NULL WHERE id = ? AND current_job_id = ?`,
			)
			.bind(printer.id, job.id)
			.run();
		return false;
	}
	if (status === "printing")
		await db.prepare(`UPDATE printers SET status = 'printing' WHERE id = ?`).bind(printer.id).run();

	const stmts = [
		eventStmt(db, "assigned", `Assigned to ${printer.name} (${printer.mode.replace("_", " ")}).`, {
			jobId: job.id,
			printerId: printer.id,
		}),
	];
	if (printer.mode === "auto") {
		stmts.push(
			db
				.prepare(
					`INSERT INTO bridge_commands (id, printer_id, job_id, type, status, created_at, updated_at)
					 VALUES (?, ?, ?, 'start', 'pending', ?, ?)`,
				)
				.bind(newId("c_"), printer.id, job.id, t, t),
		);
	}
	await db.batch(stmts);

	if (status === "printing") ctx.bg(notifyStudent(ctx.env, job.id, "printing", ctx.appUrl));
	if (status === "slot_offered") ctx.bg(notifyStudent(ctx.env, job.id, "slot_offered", ctx.appUrl));
	if (printer.mode === "tech_manual")
		ctx.bg(
			notifyTechnicians(
				ctx.env,
				`Please start this print on ${printer.name}`,
				job.id,
				`Download the file from the web app.`,
			),
		);
	// Collection test mode: tell the technician the job started so the one-minute run can be watched.
	if (printer.mode === "collection_test")
		ctx.bg(
			notifyTechnicians(
				ctx.env,
				`Collection test started: ${job.title}`,
				job.id,
				`${printer.name} — this job runs for about ${COLLECTION_TEST_SECONDS} seconds, then waits for you to confirm it's collected before the next one starts.`,
			),
		);
	return true;
}

// ---------------------------------------------------------------- transitions

/** assigned / slot_offered -> printing (bridge reports RUNNING, or a person taps "Started"). */
export async function startPrinting(ctx: Ctx, jobId: string, by: string): Promise<boolean> {
	const db = ctx.env.DB;
	const t = now();
	const res = await db
		.prepare(
			`UPDATE jobs SET status = 'printing', started_at = ?, slot_expires_at = NULL, progress = 0, updated_at = ?
			 WHERE id = ? AND status IN ('assigned','slot_offered')`,
		)
		.bind(t, t, jobId)
		.run();
	if (!res.meta.changes) return false;
	const job = (await db.prepare(`SELECT * FROM jobs WHERE id = ?`).bind(jobId).first<JobRow>())!;
	await db.batch([
		db.prepare(`UPDATE printers SET status = 'printing' WHERE id = ?`).bind(job.printer_id),
		eventStmt(db, "printing", `Print started (${by}).`, { jobId, printerId: job.printer_id }),
	]);
	ctx.bg(notifyStudent(ctx.env, jobId, "printing", ctx.appUrl));
	return true;
}

/**
 * Ends a print: deducts filament (pro-rated by progress if it didn't finish),
 * records usage, and leaves the printer waiting for its bed to be cleared.
 */
export async function finishJob(
	ctx: Ctx,
	jobId: string,
	outcome: "done" | "failed" | "cancelled",
	progress: number,
	reason?: string,
): Promise<boolean> {
	const db = ctx.env.DB;
	const job = await db.prepare(`SELECT * FROM jobs WHERE id = ?`).bind(jobId).first<JobRow>();
	if (!job) return false;
	const printerName = job.printer_id
		? (
				await db
					.prepare(`SELECT name FROM printers WHERE id = ?`)
					.bind(job.printer_id)
					.first<{ name: string }>()
			)?.name
		: null;
	const t = now();

	// Cancelled before it started printing: nothing used, printer just goes back to idle.
	if (job.status !== "printing") {
		if (outcome !== "cancelled") return false;
		const res = await db
			.prepare(
				`UPDATE jobs SET status = 'cancelled', finished_at = ?, failure_reason = ?, updated_at = ?
				 WHERE id = ? AND status IN ('draft','pending_approval','queued','assigned','slot_offered')`,
			)
			.bind(t, reason ?? null, t, jobId)
			.run();
		if (!res.meta.changes) return false;
		await db.batch([
			db
				.prepare(
					`UPDATE printers SET status = 'idle', current_job_id = NULL WHERE current_job_id = ? AND status = 'reserved'`,
				)
				.bind(jobId),
			db
				.prepare(
					`UPDATE bridge_commands SET status = 'cancelled', updated_at = ? WHERE job_id = ? AND status = 'pending'`,
				)
				.bind(t, jobId),
			eventStmt(db, "cancelled", reason ? `Cancelled: ${reason}` : "Cancelled.", { jobId }),
		]);
		await tick(ctx);
		return true;
	}

	const p = outcome === "done" ? 1 : Math.max(0, Math.min(1, progress));
	const grams = Math.round(job.est_grams * p * 100) / 100;
	const usedSeconds = Math.round(job.est_seconds * p); // in estimated print-time units, for fair balancing

	const res = await db
		.prepare(
			`UPDATE jobs SET status = ?, progress = ?, finished_at = ?, grams_used = ?, failure_reason = ?, updated_at = ?
			 WHERE id = ? AND status = 'printing'`,
		)
		.bind(outcome, p, t, grams, reason ?? null, t, jobId)
		.run();
	if (!res.meta.changes) return false;

	await db.batch([
		db
			.prepare(`UPDATE spools SET remaining_g = MAX(0, remaining_g - ?) WHERE id = ?`)
			.bind(grams, job.spool_id),
		db
			.prepare(`UPDATE printers SET status = 'awaiting_clear', bed_clear = 0 WHERE id = ?`)
			.bind(job.printer_id),
		db
			.prepare(
				`INSERT INTO usage (id, job_id, user_id, printer_id, spool_id, material, grams, seconds, outcome, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.bind(
				newId("u_"),
				jobId,
				job.user_id,
				job.printer_id,
				job.spool_id,
				job.material,
				grams,
				usedSeconds,
				outcome,
				t,
			),
		eventStmt(
			db,
			outcome,
			outcome === "done"
				? `Finished. ${grams.toFixed(1)} g used.`
				: `${outcome === "failed" ? "Failed" : "Cancelled"} at ${Math.round(p * 100)}%${reason ? ` (${reason})` : ""}. ${grams.toFixed(1)} g used.`,
			{ jobId, printerId: job.printer_id },
		),
	]);

	ctx.bg(notifyStudent(ctx.env, jobId, outcome === "done" ? "done" : "failed", ctx.appUrl));
	// Tell the technicians too so someone can hand the print over or clear the bed.
	if (outcome === "done")
		ctx.bg(
			notifyTechnicians(
				ctx.env,
				`Ready to collect: ${job.title}`,
				jobId,
				`${printerName ?? "The printer"} finished — the plate can be cleared once it's collected.`,
			),
		);
	if (outcome === "failed") ctx.bg(notifyTechnicians(ctx.env, "A print failed", jobId, reason));

	// Low-stock alert, once when crossing the threshold.
	const spool = await db
		.prepare(`SELECT * FROM spools WHERE id = ?`)
		.bind(job.spool_id)
		.first<SpoolRow>();
	if (
		spool &&
		spool.remaining_g < spool.low_threshold_g &&
		spool.remaining_g + grams >= spool.low_threshold_g
	) {
		ctx.bg(
			notifyTechnicians(
				ctx.env,
				`Low filament: ${spool.color_name} ${spool.material} has ${Math.round(spool.remaining_g)} g left`,
			),
		);
	}
	return true;
}

/** Owner (or technician) has the print: the bed is clear and the printer can take the next job. */
export async function clearBed(ctx: Ctx, jobId: string, byUserId: string): Promise<boolean> {
	const db = ctx.env.DB;
	const job = await db.prepare(`SELECT * FROM jobs WHERE id = ?`).bind(jobId).first<JobRow>();
	if (!job || !["done", "failed", "cancelled"].includes(job.status) || job.collected_at)
		return false;
	const t = now();
	await db.batch([
		db
			.prepare(
				`UPDATE jobs SET status = CASE WHEN status = 'done' THEN 'collected' ELSE status END,
				   collected_at = ?, collected_by = ?, updated_at = ? WHERE id = ?`,
			)
			.bind(t, byUserId, t, jobId),
		db
			.prepare(
				`UPDATE printers SET status = CASE WHEN status = 'offline' THEN 'offline' ELSE 'idle' END,
				   bed_clear = 1, current_job_id = NULL WHERE id = ? AND current_job_id = ?`,
			)
			.bind(job.printer_id, jobId),
		eventStmt(
			db,
			"collected",
			job.status === "done" ? "Collected; plate cleared." : "Plate cleared.",
			{
				jobId,
				printerId: job.printer_id,
			},
		),
	]);
	await tick(ctx);
	return true;
}

/** Failed or cancelled job goes back in the queue (no second approval; the file hasn't changed). */
export async function requeue(
	ctx: Ctx,
	jobId: string,
): Promise<"ok" | "invalid" | "plate" | "limit"> {
	const db = ctx.env.DB;
	const settings = await getSettings(db);
	const job = await db.prepare(`SELECT * FROM jobs WHERE id = ?`).bind(jobId).first<JobRow>();
	if (!job || !["failed", "cancelled"].includes(job.status) || !job.approved_by) return "invalid";
	// The failed print is still on the plate: it has to be cleared first.
	if (job.grams_used !== null && !job.collected_at) return "plate";
	const t = now();
	const pos = settings.requeuePosition === "keep" && job.queue_pos !== null ? job.queue_pos : t;
	// The per-student limit is checked inside the UPDATE so a retry racing with another
	// submit can't push a student over the limit.
	const res = await db
		.prepare(
			`UPDATE jobs SET status = 'queued', queue_pos = ?2, printer_id = NULL, spool_id = NULL, progress = 0,
			   started_at = NULL, finished_at = NULL, grams_used = NULL, failure_reason = NULL,
			   collected_at = NULL, collected_by = NULL, updated_at = ?3
			 WHERE id = ?1
			   AND ((SELECT role FROM users WHERE id = ?5) = 'technician'
			     OR (SELECT COUNT(*) FROM jobs AS mine WHERE mine.user_id = ?5 AND mine.status IN ('pending_approval','queued')) < ?4)`,
		)
		.bind(jobId, pos, t, settings.maxQueuedPerUser, job.user_id)
		.run();
	if (!res.meta.changes) {
		// Owner may be a technician (no limit), or the limit was hit.
		const owner = await db
			.prepare(`SELECT role FROM users WHERE id = ?`)
			.bind(job.user_id)
			.first<{ role: string }>();
		if (owner?.role === "technician") return "invalid";
		return "limit";
	}
	await db.batch([
		eventStmt(
			db,
			"requeued",
			`Back in the queue (${settings.requeuePosition === "keep" ? "kept its place" : "at the back"}).`,
			{
				jobId,
			},
		),
	]);
	await tick(ctx);
	return "ok";
}

/** Stop an auto-mode print through the bridge, or record a manual stop. */
export async function requestStop(ctx: Ctx, jobId: string, reason: string): Promise<void> {
	const db = ctx.env.DB;
	const job = await db
		.prepare(
			`SELECT j.*, p.mode AS mode FROM jobs j JOIN printers p ON p.id = j.printer_id WHERE j.id = ?`,
		)
		.bind(jobId)
		.first<JobRow & { mode: string }>();
	if (!job || job.status !== "printing") return;
	if (job.mode === "auto") {
		const t = now();
		await db
			.prepare(
				`INSERT INTO bridge_commands (id, printer_id, job_id, type, status, created_at, updated_at)
				 VALUES (?, ?, ?, 'stop', 'pending', ?, ?)`,
			)
			.bind(newId("c_"), job.printer_id, jobId, t, t)
			.run();
	}
	// Record it now; the bridge's FAILED/IDLE report afterwards is ignored because the job is no longer printing.
	await finishJob(ctx, jobId, "cancelled", job.progress, reason);
}
