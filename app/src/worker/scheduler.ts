// The scheduler: matches queued jobs to printers, drives job state changes, and keeps the
// filament inventory in step. See docs/PROJECT.md sections 5.5 to 5.7.
//
// Concurrency: every claim (job or printer) is a conditional UPDATE that checks the
// current status, so two overlapping ticks can't assign the same job or printer twice.

import type { Settings } from "../shared/types.ts";
import {
	DEFAULT_SETTINGS,
	WAITING_JOB_STATUSES,
	eventStmt,
	getSettings,
	newId,
	now,
	type JobRow,
	type PrinterRow,
	type SpoolRow,
} from "./db.ts";
import { colourClose, colourName } from "./colours.ts";
import {
	notifyApprovalRequest,
	notifyStudent,
	notifyTechnicians,
	refreshJobMessages,
} from "./notify.ts";

export interface Ctx {
	env: Env;
	appUrl: string;
	/** Runs work after the response is sent (notifications). */
	bg: (p: Promise<unknown>) => void;
}

const BRIDGE_STALE_MS = 2 * 60_000;
/** How long an automatic printer's bridge can be silent mid-print before the technicians hear. */
const QUIET_BRIDGE_MS = 5 * 60_000;
const MYT_OFFSET_MIN = 8 * 60; // Malaysia is UTC+8, no daylight saving

// ---------------------------------------------------------------- tick

/** Brings everything up to date. Called by the cron trigger and after every state change. */
export async function tick(ctx: Ctx): Promise<void> {
	const settings = await getSettings(ctx.env.DB);
	// A lab-wide mode change reaches busy printers once their print is over.
	await ctx.env.DB.prepare(
		`UPDATE printers SET mode = pending_mode, pending_mode = NULL
		 WHERE pending_mode IS NOT NULL AND status IN ('idle','offline','awaiting_clear')`,
	).run();
	await advanceRunning(ctx, settings);
	await warnQuietBridges(ctx);
	await expireSlots(ctx);
	await assignQueued(ctx, settings);
}

/**
 * Prints with no printer reporting back go by the clock. Simulated printers run at the demo speed;
 * Technician prints and Students print run at real time from the slicer's estimate and count as
 * finished when it's up (whoever started it can still mark it finished or failed before then).
 */
async function advanceRunning(ctx: Ctx, settings: Settings): Promise<void> {
	const { results } = await ctx.env.DB.prepare(
		`SELECT j.*, p.mode AS mode FROM jobs j JOIN printers p ON p.id = j.printer_id
		 WHERE j.status = 'printing' AND p.mode IN ('simulated','tech_manual','student_self')`,
	).all<JobRow & { mode: string }>();
	const t = now();
	for (const job of results) {
		const speed = job.mode === "simulated" ? Math.max(1, settings.simSpeed) : 1;
		const elapsed = ((t - (job.started_at ?? t)) / 1000) * speed;
		const progress = Math.min(1, elapsed / Math.max(1, job.est_seconds));
		if (progress >= 1) {
			if (job.mode !== "simulated")
				await eventStmt(
					ctx.env.DB,
					"info",
					"The estimated print time is up, so it's counted as finished.",
					{
						jobId: job.id,
					},
				).run();
			await finishJob(ctx, job.id, "done", 1);
		} else if (progress - job.progress > 0.005) {
			await ctx.env.DB.prepare(`UPDATE jobs SET progress = ? WHERE id = ? AND status = 'printing'`)
				.bind(progress, job.id)
				.run();
		}
	}
}

/**
 * An automatic printer with a print on it whose bridge laptop has gone quiet (closed lid, Wi-Fi
 * dropped): the print may carry on, but nobody will hear when it ends. Tell the technicians once.
 */
async function warnQuietBridges(ctx: Ctx): Promise<void> {
	const db = ctx.env.DB;
	const t = now();
	const { results } = await db
		.prepare(
			`SELECT p.id, p.name, p.current_job_id, p.last_seen_at FROM printers p
			 WHERE p.mode = 'auto' AND p.status IN ('reserved','printing') AND p.current_job_id IS NOT NULL
			   AND p.last_seen_at IS NOT NULL AND p.last_seen_at < ?`,
		)
		.bind(t - QUIET_BRIDGE_MS)
		.all<{ id: string; name: string; current_job_id: string; last_seen_at: number }>();
	for (const p of results) {
		const key = `bridge_quiet:${p.id}`;
		const claimed = await db
			.prepare(
				`INSERT INTO meta (key, value) VALUES (?, ?)
				 ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE meta.value != excluded.value
				 RETURNING key`,
			)
			.bind(key, String(p.last_seen_at))
			.first();
		if (!claimed) continue; // already warned about this silence
		ctx.bg(
			notifyTechnicians(
				ctx.env,
				"printerProblem",
				`Lost touch with ${p.name}`,
				p.current_job_id,
				`The bridge laptop for ${p.name} hasn't checked in for ${Math.round((t - p.last_seen_at) / 60_000)} minutes. The print may still be going, but the app can't see it. Check the laptop is awake and on the network.`,
				ctx.appUrl,
			),
		);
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
				`UPDATE jobs SET status = 'queued', printer_id = NULL, spool_id = NULL, slot_expires_at = NULL, queue_pos = ?1, updated_at = ?1
				 WHERE id = ?2 AND status = 'slot_offered'`,
			).bind(t, job.id),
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

/** Whether a spool can print a job: same material, close enough colour (unless matching is by material only), enough left. */
export function spoolFits(settings: Settings, s: SpoolRow, job: JobRow): boolean {
	if (s.material.toUpperCase() !== job.material.toUpperCase()) return false;
	if (settings.colorMatch === "strict" && !colourClose(s.color_hex, job.color_hex)) return false;
	return s.remaining_g >= job.est_grams;
}

/** False for an automatic printer whose bridge laptop hasn't reported in lately: it can't be sent work. */
export function bridgeLive(p: PrinterRow, t: number): boolean {
	return p.mode !== "auto" || (p.last_seen_at !== null && t - p.last_seen_at < BRIDGE_STALE_MS);
}

/** Printers the scheduler may hand a job to right now: idle, plate cleared, bridge seen recently. */
function isFree(p: PrinterRow, t: number): boolean {
	return p.status === "idle" && !!p.bed_clear && bridgeLive(p, t);
}

/**
 * Why each queued job hasn't started, in plain words, checked in the same order as assignQueued.
 * Jobs that could start on the next run (or are only waiting for the jobs ahead) get no reason.
 */
export async function waitingReasons(db: D1Database, jobs: JobRow[]): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	const queued = jobs.filter((j) => j.status === "queued");
	if (!queued.length) return out;
	const settings = await getSettings(db);
	const { results: printers } = await db
		.prepare(`SELECT * FROM printers ORDER BY name`)
		.all<PrinterRow>();
	const { results: spools } = await db
		.prepare(`SELECT * FROM spools WHERE archived = 0`)
		.all<SpoolRow>();
	const { results: active } = await db
		.prepare(
			`SELECT j.user_id, COUNT(*) AS n FROM jobs j WHERE j.status IN ('assigned','slot_offered','printing') GROUP BY j.user_id`,
		)
		.all<{ user_id: string; n: number }>();
	const activeByUser = new Map(active.map((a) => [a.user_id, a.n]));
	const t = now();

	for (const job of queued) {
		const what =
			settings.colorMatch === "strict"
				? `${colourName(job.color_hex)} ${job.material}`
				: job.material;
		const models = printers.filter((p) => !job.printer_model || p.model === job.printer_model);
		const model = job.printer_model;
		const ready = models.filter((p) => {
			const s = spools.find((x) => x.printer_id === p.id);
			return s && spoolFits(settings, s, job);
		});
		let reason: string | null = null;
		if ((activeByUser.get(job.user_id) ?? 0) >= settings.maxPrintingPerUser)
			reason = `Waiting for another print by the same student to finish or release its reservation (${settings.maxPrintingPerUser} at a time).`;
		else if (!withinOpeningHours(settings, job.est_seconds))
			reason = `Waiting for opening hours (${settings.openingHours.open}–${settings.openingHours.close}): it has to finish before closing.`;
		else if (!models.length)
			reason = model
				? `The lab has no ${model} printer, which this file was sliced for.`
				: "The lab has no printers yet.";
		else if (!spools.some((s) => spoolFits(settings, s, job)))
			reason = `No ${what} spool with ${Math.ceil(job.est_grams)} g left in stock.`;
		else if (!ready.length)
			reason = `Needs a ${what} spool loaded on ${models.length > 1 ? (model ? `an ${model} printer` : "a printer") : models[0]!.name}.`;
		else if (!ready.some((p) => isFree(p, t))) {
			const names = ready.map((p) => p.name).join(" or ");
			const are = ready.length > 1 ? "are" : "is";
			reason = ready.every((p) => p.status === "offline")
				? `${names} ${are} offline.`
				: ready.every((p) => p.status === "offline" || !bridgeLive(p, t))
					? `${names} ${are} not connected right now (the bridge laptop isn't reporting in).`
					: `Waiting for ${names} to be free.`;
		}
		if (reason) out.set(job.id, reason);
	}
	return out;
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
	let free = printers.filter((p) => isFree(p, t));
	if (!free.length) return;

	const { results: spools } = await db
		.prepare(`SELECT * FROM spools WHERE archived = 0 AND printer_id IS NOT NULL`)
		.all<SpoolRow>();
	const spoolOf = new Map(spools.map((s) => [s.printer_id!, s]));
	const usage = await usageSeconds7d(db);

	// Reserve future starts so two pending starts cannot exceed the running-print limit.
	// Finished jobs block their own printer until the bed is clear.
	const { results: active } = await db
		.prepare(
			`SELECT j.user_id, COUNT(*) AS n FROM jobs j WHERE j.status IN ('assigned','slot_offered','printing') GROUP BY j.user_id`,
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
			return spoolFits(settings, s, job);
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
			 WHERE id = ?7 AND status = 'queued'
			   AND (SELECT COUNT(*) FROM jobs AS active WHERE active.user_id = jobs.user_id
			     AND active.status IN ('assigned','slot_offered','printing')) < ?8`,
		)
		.bind(
			status,
			printer.id,
			spool.id,
			slotExpires,
			startedAt,
			t,
			job.id,
			settings.maxPrintingPerUser,
		)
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
				"manualStart",
				`Please start this print on ${printer.name}`,
				job.id,
				`Download the file, start it on ${printer.name}, then tap "I've started it".`,
				ctx.appUrl,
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
			`UPDATE jobs SET status = 'printing', started_at = ?1, slot_expires_at = NULL, progress = 0, updated_at = ?1
			 WHERE id = ?2 AND status IN ('assigned','slot_offered')
			   AND (SELECT COUNT(*) FROM jobs AS active
			     WHERE active.user_id = jobs.user_id AND active.status = 'printing')
			     < COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'maxPrintingPerUser'), ?3)`,
		)
		.bind(t, jobId, DEFAULT_SETTINGS.maxPrintingPerUser)
		.run();
	if (!res.meta.changes) return false;
	const job = (await db.prepare(`SELECT * FROM jobs WHERE id = ?`).bind(jobId).first<JobRow>())!;
	await db.batch([
		db.prepare(`UPDATE printers SET status = 'printing' WHERE id = ?`).bind(job.printer_id),
		eventStmt(db, "printing", `Print started (${by}).`, { jobId, printerId: job.printer_id }),
	]);
	ctx.bg(notifyStudent(ctx.env, jobId, "printing", ctx.appUrl));
	ctx.bg(refreshJobMessages(ctx.env, jobId, ctx.appUrl));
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
			// Assigned to an automatic printer and the bridge already has this attempt's start (it may be
			// uploading, or the printer warming up before it reports): send a stop as well, so the printer
			// doesn't print a cancelled job. The bridge only stops it if the printer is on this job.
			...(job.status === "assigned"
				? [
						db
							.prepare(
								`INSERT INTO bridge_commands (id, printer_id, job_id, type, status, created_at, updated_at)
								 SELECT ?, printer_id, job_id, 'stop', 'pending', ?, ? FROM (
								   SELECT printer_id, job_id, status FROM bridge_commands
								   WHERE job_id = ? AND type = 'start' ORDER BY created_at DESC LIMIT 1
								 ) WHERE status IN ('sent','done')`,
							)
							.bind(newId("c_"), t, t, jobId),
					]
				: []),
			eventStmt(db, "cancelled", reason ? `Cancelled: ${reason}` : "Cancelled.", { jobId }),
		]);
		ctx.bg(refreshJobMessages(ctx.env, jobId, ctx.appUrl));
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
				"done",
				`Ready to collect: ${job.title}`,
				jobId,
				`${printerName ?? "The printer"} finished. Hand it to the student, or take it off the plate to free the printer and keep it at the lab (the student gets an email).`,
				ctx.appUrl,
			),
		);
	if (outcome === "failed")
		ctx.bg(notifyTechnicians(ctx.env, "failed", "A print failed", jobId, reason, ctx.appUrl));
	if (outcome === "cancelled") ctx.bg(refreshJobMessages(ctx.env, jobId, ctx.appUrl));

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
				"lowFilament",
				`Low filament: ${spool.color_name} ${spool.material} has ${Math.round(spool.remaining_g)} g left`,
			),
		);
	}
	return true;
}

/** Owner (or technician) has the print: the bed is clear and the printer can take the next job. */
/**
 * The plate is cleared. When the student does it, a finished print is collected. When anyone else (a
 * technician) does it, the printer is freed but a finished print is "held" at the lab until it's handed
 * to the student, who is emailed to come for it.
 */
export async function clearBed(
	ctx: Ctx,
	jobId: string,
	byUserId: string,
	/** The technician gave it straight to the student, so there's nothing to hold. */
	handedOver = false,
): Promise<boolean> {
	const db = ctx.env.DB;
	const job = await db.prepare(`SELECT * FROM jobs WHERE id = ?`).bind(jobId).first<JobRow>();
	if (!job || !["done", "failed", "cancelled"].includes(job.status) || job.collected_at)
		return false;
	const t = now();
	const hold = job.status === "done" && byUserId !== job.user_id && !handedOver;
	const by = await db
		.prepare(`SELECT name FROM users WHERE id = ?`)
		.bind(byUserId)
		.first<{ name: string }>();
	await db.batch([
		hold
			? db
					.prepare(
						`UPDATE jobs SET status = 'held', updated_at = ? WHERE id = ? AND status = 'done'`,
					)
					.bind(t, jobId)
			: db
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
			hold ? "held" : "collected",
			hold
				? `Taken off the plate by ${by?.name ?? "a technician"}; waiting at the lab to be picked up.`
				: job.status !== "done"
					? "Plate cleared."
					: byUserId === job.user_id
						? "Collected; plate cleared."
						: `Handed to the student by ${by?.name ?? "a technician"}; plate cleared.`,
			{
				jobId,
				printerId: job.printer_id,
			},
		),
	]);
	if (hold) ctx.bg(notifyStudent(ctx.env, jobId, "held", ctx.appUrl));
	// Collected (by the student, or handed straight over by a technician): a receipt for the student.
	if (job.status === "done" && !hold)
		ctx.bg(notifyStudent(ctx.env, jobId, "collected", ctx.appUrl));
	ctx.bg(refreshJobMessages(ctx.env, jobId, ctx.appUrl));
	await tick(ctx);
	return true;
}

/**
 * Technician prints and Students print count as finished when the slicer's estimate is up, before
 * anyone has looked. If it turns out to have failed (still on the plate, not collected), record the
 * failure instead: give back the filament it didn't use and tell the student and technicians.
 */
export async function failAfterFinish(
	ctx: Ctx,
	jobId: string,
	progress: number,
	reason?: string,
): Promise<boolean> {
	const db = ctx.env.DB;
	const job = await db.prepare(`SELECT * FROM jobs WHERE id = ?`).bind(jobId).first<JobRow>();
	if (!job || job.status !== "done") return false;
	const p = Math.max(0, Math.min(1, progress));
	const grams = Math.round(job.est_grams * p * 100) / 100;
	const refund = Math.max(0, (job.grams_used ?? 0) - grams);
	const t = now();
	const res = await db
		.prepare(
			`UPDATE jobs SET status = 'failed', progress = ?, grams_used = ?, failure_reason = ?, updated_at = ?
			 WHERE id = ? AND status = 'done'`,
		)
		.bind(p, grams, reason ?? null, t, jobId)
		.run();
	if (!res.meta.changes) return false;
	await db.batch([
		db
			.prepare(`UPDATE spools SET remaining_g = remaining_g + ? WHERE id = ?`)
			.bind(refund, job.spool_id),
		db
			.prepare(
				`UPDATE usage SET outcome = 'failed', grams = ?, seconds = ? WHERE job_id = ? AND outcome = 'done'`,
			)
			.bind(grams, Math.round(job.est_seconds * p), jobId),
		eventStmt(
			db,
			"failed",
			`Failed at ${Math.round(p * 100)}%${reason ? ` (${reason})` : ""}. ${grams.toFixed(1)} g used.`,
			{ jobId, printerId: job.printer_id },
		),
	]);
	ctx.bg(notifyStudent(ctx.env, jobId, "failed", ctx.appUrl));
	ctx.bg(notifyTechnicians(ctx.env, "failed", "A print failed", jobId, reason, ctx.appUrl));
	return true;
}

/**
 * A technician calls off a print that already finished (on the plate or waiting at the lab): it
 * won't be collected. The filament stays counted. A print still on the plate keeps the printer
 * waiting for "Plate cleared", because the part is physically still there.
 */
export async function discardFinished(ctx: Ctx, jobId: string, reason: string): Promise<boolean> {
	const t = now();
	const res = await ctx.env.DB.prepare(
		`UPDATE jobs SET status = 'cancelled', failure_reason = ?, updated_at = ?
		 WHERE id = ? AND status IN ('done','held')`,
	)
		.bind(reason, t, jobId)
		.run();
	if (!res.meta.changes) return false;
	await eventStmt(ctx.env.DB, "cancelled", `Cancelled: ${reason}`, { jobId }).run();
	ctx.bg(refreshJobMessages(ctx.env, jobId, ctx.appUrl));
	await tick(ctx);
	return true;
}

/** A held print reaches its student: a technician hands it over, or the student says they've got it. */
export async function handOver(
	ctx: Ctx,
	jobId: string,
	byId: string,
	byName: string,
	byStudent = false,
) {
	const db = ctx.env.DB;
	const t = now();
	const res = await db
		.prepare(
			`UPDATE jobs SET status = 'collected', collected_at = ?, collected_by = ?, updated_at = ?
			 WHERE id = ? AND status = 'held'`,
		)
		.bind(t, byId, t, jobId)
		.run();
	if (!res.meta.changes) return false;
	await eventStmt(
		db,
		"collected",
		byStudent ? "Picked up by the student." : `Handed to the student by ${byName}.`,
		{ jobId },
	).run();
	ctx.bg(notifyStudent(ctx.env, jobId, "collected", ctx.appUrl));
	ctx.bg(refreshJobMessages(ctx.env, jobId, ctx.appUrl));
	return true;
}

/**
 * Failed or cancelled job goes back in the queue. With the retryNeedsApproval setting it goes back to the
 * technicians for approval first; otherwise it skips approval, since the file hasn't changed.
 */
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
			`UPDATE jobs SET status = ?6, queue_pos = ?2, printer_id = NULL, spool_id = NULL, progress = 0,
			   started_at = NULL, finished_at = NULL, grams_used = NULL, failure_reason = NULL,
			   collected_at = NULL, collected_by = NULL, updated_at = ?3
			 WHERE id = ?1 AND status IN ('failed','cancelled')
			   AND approved_by IS NOT NULL AND (grams_used IS NULL OR collected_at IS NOT NULL)
			   AND ((SELECT role FROM users WHERE id = ?5) = 'technician'
			     OR (SELECT COUNT(*) FROM jobs AS mine WHERE mine.user_id = ?5 AND mine.status IN (${WAITING_JOB_STATUSES})) < COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'maxQueuedPerUser'), ?4))`,
		)
		.bind(
			jobId,
			pos,
			t,
			DEFAULT_SETTINGS.maxQueuedPerUser,
			job.user_id,
			settings.retryNeedsApproval ? "pending_approval" : "queued",
		)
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
			settings.retryNeedsApproval
				? "Sent back for approval before printing again."
				: `Back in the queue (${settings.requeuePosition === "keep" ? "kept its place" : "at the back"}).`,
			{
				jobId,
			},
		),
	]);
	await tick(ctx);
	// Needs approval again: a fresh approval message; otherwise the old one shows it's back.
	if (settings.retryNeedsApproval) ctx.bg(notifyApprovalRequest(ctx.env, jobId, ctx.appUrl));
	else ctx.bg(refreshJobMessages(ctx.env, jobId, ctx.appUrl));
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
