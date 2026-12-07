// Jobs: upload + parse, submit, approve/reject, manual print actions, collection, re-queue.

import { Hono, type Context } from "hono";
import { requireName, requireTech, requireUser, type AppEnv } from "../auth.ts";
import { ruleCheck } from "../ai.ts";
import {
	DEFAULT_SETTINGS,
	JOB_SELECT,
	WAITING_JOB_STATUSES,
	eventStmt,
	getJob,
	getSettings,
	jobFromRow,
	newId,
	now,
	queuePositions,
	type JobJoinRow,
} from "../db.ts";
import {
	TECH_REMOVED,
	closeApprovalMessages,
	emailConfigured,
	notifyApprovalRequest,
	notifyStudent,
} from "../notify.ts";
import { estimateTimes, type JobEta } from "../eta.ts";
import {
	clearBed,
	discardFinished,
	failAfterFinish,
	finishJob,
	handOver,
	requestStop,
	requeue,
	startPrinting,
	tick,
	waitingReasons,
} from "../scheduler.ts";
import { NotSlicedError, parse3mf } from "../threemf.ts";
import { audienceOf, ctxOf } from "./ctx.ts";
import type { AiCheck, JobEvent } from "../../shared/types.ts";

const MAX_UPLOAD = 60 * 1024 * 1024;
/** Uploads a student can make in an hour, submitted or not. */
const UPLOADS_PER_HOUR = 20;

export const jobs = new Hono<AppEnv>();
jobs.use(requireUser);
// Everything below creates or changes jobs, which carry the user's name to technicians.
jobs.use(requireName);

/** Upload a sliced .3mf: parse it, store it, run the pre-print check. Creates a draft job. */
jobs.post("/upload", async (c) => {
	const user = c.get("user")!;
	const form = await c.req.formData().catch(() => null);
	const file = form?.get("file");
	if (!(file instanceof File)) return c.json({ error: "Attach a .3mf file." }, 400);
	if (!file.name.toLowerCase().endsWith(".3mf"))
		return c.json({ error: "Only sliced Bambu Studio .3mf files are accepted." }, 400);
	if (file.size > MAX_UPLOAD) return c.json({ error: "File is larger than 60 MB." }, 400);

	const settings = await getSettings(c.env.DB);
	const isTech = user.role === "technician";
	// Unsubmitted uploads don't count toward the waiting limit: students can't see them, and the limit is
	// enforced again on submit. Uploading is refused early only when the student couldn't submit anyway.
	const waiting = await c.env.DB.prepare(
		`SELECT COUNT(*) AS n FROM jobs WHERE user_id = ? AND status IN (${WAITING_JOB_STATUSES})`,
	)
		.bind(user.id)
		.first<{ n: number }>();
	if (!isTech && (waiting?.n ?? 0) >= settings.maxQueuedPerUser)
		return c.json(
			{
				error: `You already have ${waiting!.n} print${waiting!.n === 1 ? "" : "s"} waiting. The limit is ${settings.maxQueuedPerUser}; you can add another once one of them starts printing, or withdraw one from My prints.`,
			},
			429,
		);
	const uploadsSince = now() - 60 * 60_000;

	const bytes = new Uint8Array(await file.arrayBuffer());
	let parsed;
	try {
		parsed = parse3mf(bytes);
	} catch (e) {
		const status = e instanceof NotSlicedError ? 422 : 400;
		return c.json({ error: e instanceof Error ? e.message : "Couldn't read this file." }, status);
	}

	const id = newId("job_");
	const fileKey = `jobs/${id}/${file.name.replace(/[^\w.-]+/g, "_")}`;
	const previewKey = parsed.preview ? `jobs/${id}/preview.png` : null;
	await c.env.FILES.put(fileKey, bytes, {
		httpMetadata: { contentType: "application/vnd.ms-package.3dmanufacturing-3dmodel+xml" },
	});
	if (previewKey)
		await c.env.FILES.put(previewKey, parsed.preview!, {
			httpMetadata: { contentType: "image/png" },
		});

	// Rules now, so the page shows at once; ILMU's version replaces them in the background.
	const { rules, askAi } = await ruleCheck(c.env, parsed, file.name);
	const ai: AiCheck = askAi ? { ...rules, pending: true } : rules;
	const t = now();
	const title = (parsed.objectNames[0] || file.name.replace(/\.gcode\.3mf$|\.3mf$/i, "")).slice(
		0,
		80,
	);
	// A cap on uploads per hour (checked inside the INSERT, so parallel uploads can't slip past) stops
	// anyone filling storage or the ILMU allowance.
	const inserted = await c.env.DB.prepare(
		`INSERT INTO jobs (id, user_id, title, filename, file_key, preview_key, size_bytes, plate_index, est_seconds, est_grams,
		   material, color_hex, printer_model, filaments, ai, status, created_at, updated_at)
		 SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, 'draft', ?16, ?17
		 WHERE (SELECT COUNT(*) FROM jobs WHERE user_id = ?2 AND created_at > ?19) < ?18`,
	)
		.bind(
			id,
			user.id,
			title,
			file.name,
			fileKey,
			previewKey,
			file.size,
			parsed.plateIndex,
			parsed.estSeconds,
			parsed.estGrams,
			parsed.material,
			parsed.colorHex,
			parsed.printerModel,
			JSON.stringify(parsed.filaments),
			JSON.stringify(ai),
			t,
			t,
			isTech ? Number.MAX_SAFE_INTEGER : UPLOADS_PER_HOUR,
			uploadsSince,
		)
		.run();
	if (!inserted.meta.changes)
		return c.json(
			{
				error: `You've uploaded ${UPLOADS_PER_HOUR} files in the last hour. Please wait a little before uploading another.`,
			},
			429,
		);
	if (askAi)
		c.executionCtx.waitUntil(
			askAi().then((done) =>
				c.env.DB.prepare(`UPDATE jobs SET ai = ? WHERE id = ?`)
					.bind(JSON.stringify(done), id)
					.run(),
			),
		);
	return c.json({ job: jobFromRow((await getJob(c.env.DB, id))!, null, audienceOf(c)) });
});

/** Submit a draft for approval. */
jobs.post("/:id/submit", async (c) => {
	const user = c.get("user")!;
	const body = await c.req
		.json<{ title?: string; note?: string }>()
		.catch(() => ({}) as { title?: string; note?: string });
	const job = await getJob(c.env.DB, c.req.param("id"));
	if (!job || job.user_id !== user.id) return c.json({ error: "Not found." }, 404);
	if (job.status !== "draft") return c.json({ error: "Already submitted." }, 409);

	const t = now();
	// Read the saved limit and count waiting jobs in the same UPDATE as admission.
	const res = await c.env.DB.prepare(
		`UPDATE jobs SET status = 'pending_approval', title = ?2, note = ?3, queue_pos = ?4, updated_at = ?5
		 WHERE id = ?1 AND status = 'draft'
		   AND (?6 = 1 OR (SELECT COUNT(*) FROM jobs WHERE user_id = ?7 AND status IN (${WAITING_JOB_STATUSES})) < COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'maxQueuedPerUser'), ?8))`,
	)
		.bind(
			job.id,
			(body.title || job.title).slice(0, 80),
			(body.note || "").slice(0, 500),
			t,
			t,
			user.role === "technician" ? 1 : 0,
			user.id,
			DEFAULT_SETTINGS.maxQueuedPerUser,
		)
		.run();
	if (!res.meta.changes) {
		// Distinguish "already submitted" from "limit hit just now".
		const now2 = await getJob(c.env.DB, job.id);
		if (now2 && now2.status !== "draft") return c.json({ error: "Already submitted." }, 409);
		const settings = await getSettings(c.env.DB);
		return c.json(
			{
				error: `You already have ${settings.maxQueuedPerUser} prints waiting; submit this one after one of them starts.`,
			},
			429,
		);
	}
	await eventStmt(c.env.DB, "submitted", "Submitted for approval.", { jobId: job.id }).run();
	c.executionCtx.waitUntil(notifyApprovalRequest(c.env, job.id, c.get("appUrl")));
	return c.json({ job: jobFromRow((await getJob(c.env.DB, job.id))!, null, audienceOf(c)) });
});

jobs.get("/", async (c) => {
	const user = c.get("user")!;
	await tick(ctxOf(c));
	const scope = c.req.query("scope");
	let rows: JobJoinRow[];
	if (user.role === "technician" && scope === "all") {
		const status = c.req.query("status");
		const q = status
			? c.env.DB.prepare(
					`${JOB_SELECT} WHERE j.status IN (${status
						.split(",")
						.map(() => "?")
						.join(",")}) ORDER BY j.priority DESC, j.queue_pos ASC, j.updated_at DESC LIMIT 200`,
				).bind(...status.split(","))
			: c.env.DB.prepare(
					`${JOB_SELECT} WHERE j.status != 'draft' ORDER BY j.updated_at DESC LIMIT 200`,
				);
		rows = (await q.all<JobJoinRow>()).results;
	} else {
		// Students don't see records they've deleted; technicians' views keep everything for audit.
		rows = (
			await c.env.DB.prepare(
				`${JOB_SELECT} WHERE j.user_id = ? AND j.status != 'draft' AND j.deleted_by_owner = 0 ORDER BY j.created_at DESC LIMIT 100`,
			)
				.bind(user.id)
				.all<JobJoinRow>()
		).results;
	}
	const [pos, why, eta] = await Promise.all([
		queuePositions(c.env.DB),
		waitingReasons(c.env.DB, rows),
		estimatesFor(c.env.DB, rows),
	]);
	return c.json({
		jobs: rows.map((r) => ({
			...jobFromRow(r, pos.get(r.id) ?? null, audienceOf(c)),
			waitingFor: why.get(r.id) ?? null,
			estStartAt: eta.get(r.id)?.startAt ?? null,
			estReadyAt: eta.get(r.id)?.readyAt ?? null,
		})),
	});
});

/** Statuses that get an estimated start or ready time. */
const ESTIMATED = ["queued", "assigned", "slot_offered", "printing"];

/** Estimates for these jobs; skips planning the whole lab when none of them can have one (e.g. only past prints). */
async function estimatesFor(
	db: D1Database,
	rows: { status: string }[],
): Promise<Map<string, JobEta>> {
	return rows.some((r) => ESTIMATED.includes(r.status))
		? (await estimateTimes(db)).jobs
		: new Map();
}

jobs.get("/:id", async (c) => {
	const user = c.get("user")!;
	await tick(ctxOf(c));
	const job = await getJob(c.env.DB, c.req.param("id"));
	if (!job || (job.user_id !== user.id && user.role !== "technician"))
		return c.json({ error: "Not found." }, 404);
	const pos = await queuePositions(c.env.DB);
	const { results: events } = await c.env.DB.prepare(
		`SELECT id, type, message, created_at AS createdAt FROM events WHERE job_id = ? ORDER BY created_at ASC`,
	)
		.bind(job.id)
		.all<JobEvent>();
	const [why, plan] = await Promise.all([
		waitingReasons(c.env.DB, [job]),
		estimatesFor(c.env.DB, [job]),
	]);
	const eta = plan.get(job.id);
	return c.json({
		job: {
			...jobFromRow(job, pos.get(job.id) ?? null, audienceOf(c)),
			waitingFor: why.get(job.id) ?? null,
			estStartAt: eta?.startAt ?? null,
			estReadyAt: eta?.readyAt ?? null,
		},
		events,
	});
});

/** Plate preview image. Private to the owner and technicians. */
jobs.get("/:id/preview", async (c) => {
	const user = c.get("user")!;
	const job = await getJob(c.env.DB, c.req.param("id"));
	if (!job || (job.user_id !== user.id && user.role !== "technician"))
		return c.json({ error: "Not found." }, 404);
	if (!job.preview_key) return c.json({ error: "No preview." }, 404);
	const obj = await c.env.FILES.get(job.preview_key);
	if (!obj) return c.json({ error: "No preview." }, 404);
	return new Response(obj.body, {
		headers: { "content-type": "image/png", "cache-control": "private, max-age=86400" },
	});
});

/** Original .3mf. Technicians always; owners for their own file (e.g. student self-print). */
jobs.get("/:id/file", async (c) => {
	const user = c.get("user")!;
	const job = await getJob(c.env.DB, c.req.param("id"));
	if (!job || (job.user_id !== user.id && user.role !== "technician"))
		return c.json({ error: "Not found." }, 404);
	const obj = await c.env.FILES.get(job.file_key);
	if (!obj) return c.json({ error: "File missing." }, 404);
	return new Response(obj.body, {
		headers: {
			"content-type": "application/octet-stream",
			"content-disposition": `attachment; filename="${job.filename.replace(/"/g, "")}"`,
		},
	});
});

/** Student deletes a finished/collected, withdrawn or rejected record from their own view.
 *  Soft hide only: the job, its events and any usage rows stay for the technician's audit,
 *  and a printer still holding the plate is untouched (the job stays visible until collected). */
jobs.post("/:id/delete", async (c) => {
	const user = c.get("user")!;
	const job = await getJob(c.env.DB, c.req.param("id"));
	if (!job || job.user_id !== user.id) return c.json({ error: "Not found." }, 404);
	const deletable =
		job.status === "collected" ||
		job.status === "rejected" ||
		(job.status === "cancelled" && job.grams_used === null) || // withdrawn before printing
		(job.status === "cancelled" && !!job.collected_at); // stopped, plate already cleared
	if (!deletable)
		return c.json(
			{ error: "Only collected, withdrawn or rejected prints can be removed from your history." },
			409,
		);
	// A done job that hasn't been collected yet can't be hidden: someone must clear the plate.
	if (job.status === "cancelled" && job.grams_used !== null && !job.collected_at)
		return c.json({ error: "Clear the plate first — the printer is still waiting." }, 409);
	const res = await c.env.DB.prepare(
		`UPDATE jobs SET deleted_by_owner = 1, updated_at = ? WHERE id = ? AND deleted_by_owner = 0`,
	)
		.bind(now(), job.id)
		.run();
	if (!res.meta.changes) return c.json({ error: "Already removed." }, 409);
	await eventStmt(c.env.DB, "deleted_by_owner", "Removed from the student's history.", {
		jobId: job.id,
	}).run();
	return c.json({ ok: true });
});

// ---------------------------------------------------------------- technician decisions

export async function approveJob(
	c: { env: Env },
	ctx: ReturnType<typeof ctxOf>,
	jobId: string,
	techId: string,
	techName: string,
	/** Optional comment to the student. */
	comment = "",
) {
	const t = now();
	const res = await c.env.DB.prepare(
		`UPDATE jobs SET status = 'queued', approved_by = ?, approve_note = ?, updated_at = ? WHERE id = ? AND status = 'pending_approval'`,
	)
		.bind(techId, comment || null, t, jobId)
		.run();
	if (!res.meta.changes) return false;
	await eventStmt(
		c.env.DB,
		"approved",
		`Approved by ${techName}${comment ? `: ${comment}` : "."}`,
		{ jobId },
	).run();
	ctx.bg(notifyStudent(c.env, jobId, "approved", ctx.appUrl));
	await tick(ctx);
	// Straight onto a Technician prints printer: the "Please start" alert rewrites the approval
	// message itself, so leave it alone here.
	const now_ = await c.env.DB.prepare(
		`SELECT j.status, p.mode FROM jobs j LEFT JOIN printers p ON p.id = j.printer_id WHERE j.id = ?`,
	)
		.bind(jobId)
		.first<{ status: string; mode: string | null }>();
	const startAlertOn = (await getSettings(c.env.DB)).techAlerts.manualStart;
	if (!(startAlertOn && now_?.status === "assigned" && now_.mode === "tech_manual"))
		ctx.bg(closeApprovalMessages(c.env, jobId, `Approved by ${techName}`, ctx.appUrl));
	return true;
}

export async function rejectJob(
	c: { env: Env },
	ctx: ReturnType<typeof ctxOf>,
	jobId: string,
	techName: string,
	reason: string,
) {
	const t = now();
	const res = await c.env.DB.prepare(
		`UPDATE jobs SET status = 'rejected', reject_reason = ?, rejected_by = ?, updated_at = ? WHERE id = ? AND status = 'pending_approval'`,
	)
		.bind(reason || null, techName, t, jobId)
		.run();
	if (!res.meta.changes) return false;
	await eventStmt(c.env.DB, "rejected", `Rejected by ${techName}${reason ? `: ${reason}` : "."}`, {
		jobId,
	}).run();
	ctx.bg(notifyStudent(c.env, jobId, "rejected", ctx.appUrl));
	ctx.bg(
		closeApprovalMessages(
			c.env,
			jobId,
			`Rejected by ${techName}${reason ? `: ${reason}` : ""}`,
			ctx.appUrl,
		),
	);
	return true;
}

jobs.post("/:id/approve", requireTech, async (c) => {
	const u = c.get("user")!;
	const { comment } = await c.req.json<{ comment?: string }>().catch(() => ({ comment: "" }));
	const note = (comment || "").trim().slice(0, 500);
	const ok = await approveJob(c, ctxOf(c), c.req.param("id"), u.id, u.name, note);
	return ok ? c.json({ ok }) : c.json({ error: "This job isn't waiting for approval." }, 409);
});

jobs.post("/:id/reject", requireTech, async (c) => {
	const u = c.get("user")!;
	// `comment` from the Approvals page; `reason` from older clients.
	const { reason, comment } = await c.req
		.json<{ reason?: string; comment?: string }>()
		.catch(() => ({ reason: "", comment: "" }));
	const why = (comment || reason || "").trim().slice(0, 500);
	const ok = await rejectJob(c, ctxOf(c), c.req.param("id"), u.name, why);
	return ok ? c.json({ ok }) : c.json({ error: "This job isn't waiting for approval." }, 409);
});

/** Technician: move a queued job up, down, or to the top. "top" is reversible with "undo_top". */
jobs.post("/:id/priority", requireTech, async (c) => {
	const { action } = await c.req.json<{ action: PriorityAction }>();
	const err = await movePriority(ctxOf(c), c.req.param("id")!, action);
	return err ? c.json({ error: err }, 409) : c.json({ ok: true });
});

export type PriorityAction = "top" | "up" | "down" | "normal" | "undo_top";

/** Move a queued print; returns an error message, or null when done. */
export async function movePriority(
	ctx: ReturnType<typeof ctxOf>,
	id: string,
	action: PriorityAction,
): Promise<string | null> {
	const db = ctx.env.DB;
	const { results } = await db
		.prepare(
			`SELECT id, priority, queue_pos, previous_priority, previous_queue_pos FROM jobs WHERE status = 'queued' ORDER BY priority DESC, queue_pos ASC`,
		)
		.all<{
			id: string;
			priority: number;
			queue_pos: number;
			previous_priority: number | null;
			previous_queue_pos: number | null;
		}>();
	const i = results.findIndex((r) => r.id === id);
	if (i < 0) return "Only queued jobs can be moved.";
	const me = results[i]!;
	if (action === "top") {
		const top = results[0]!;
		// Repeated Top on an already-boosted job is a no-op: the conditional UPDATE keeps the
		// original pre-boost spot intact even if two technicians (or double-taps) race.
		await db
			.prepare(
				`UPDATE jobs SET priority = ?, queue_pos = ?, previous_priority = ?, previous_queue_pos = ?
				 WHERE id = ? AND status = 'queued' AND previous_priority IS NULL`,
			)
			.bind(top.priority + 1, me.queue_pos, me.priority, me.queue_pos, id)
			.run();
	} else if (action === "undo_top") {
		// Only reverses a boost; a job that was never boosted keeps its current spot.
		if (me.previous_priority === null) return "This job hasn't been moved to the top.";
		// Restores the job's own pre-Top priority/position, whatever other jobs were boosted
		// since; the guard stops a concurrent second Undo from doing anything.
		await db
			.prepare(
				`UPDATE jobs SET priority = previous_priority, queue_pos = previous_queue_pos,
				   previous_priority = NULL, previous_queue_pos = NULL
				 WHERE id = ? AND previous_priority IS NOT NULL`,
			)
			.bind(id)
			.run();
	} else if (action === "normal") {
		await db
			.prepare(
				`UPDATE jobs SET priority = 0, previous_priority = NULL, previous_queue_pos = NULL WHERE id = ?`,
			)
			.bind(id)
			.run();
	} else {
		const other = results[action === "up" ? i - 1 : i + 1];
		if (other) {
			// Swap places (priority and position) with the neighbour.
			await db.batch([
				db
					.prepare(`UPDATE jobs SET priority = ?, queue_pos = ? WHERE id = ?`)
					.bind(other.priority, other.queue_pos, me.id),
				db
					.prepare(`UPDATE jobs SET priority = ?, queue_pos = ? WHERE id = ?`)
					.bind(me.priority, me.queue_pos, other.id),
			]);
		}
	}
	await tick(ctx);
	return null;
}

// ---------------------------------------------------------------- printing actions

async function loadForAction(c: Context<AppEnv>) {
	const user = c.get("user")!;
	const job = await getJob(c.env.DB, c.req.param("id")!);
	if (!job) return { user, job: null, isOwner: false, isTech: false };
	return { user, job, isOwner: job.user_id === user.id, isTech: user.role === "technician" };
}

/** Technician: email the student again that their print is waiting to be collected. */
jobs.post("/:id/remind", requireTech, async (c) => {
	const job = await getJob(c.env.DB, c.req.param("id"));
	if (!job) return c.json({ error: "Not found." }, 404);
	if (job.status !== "done" && job.status !== "held")
		return c.json({ error: "Only finished prints that haven't been collected yet." }, 409);
	await notifyStudent(c.env, job.id, job.status, c.get("appUrl"));
	await eventStmt(c.env.DB, "reminded", `Collection reminder emailed by ${c.get("user")!.name}.`, {
		jobId: job.id,
	}).run();
	// Demo accounts are never emailed.
	const emailSent = emailConfigured(c.env) && !job.owner_email.endsWith("@demo.local");
	return c.json({ ok: true, emailSent });
});

/** Manual modes: the technician (tech_manual) or the owner (student_self) has started the print. */
jobs.post("/:id/started", async (c) => {
	const { user, job, isOwner, isTech } = await loadForAction(c);
	if (!job) return c.json({ error: "Not found." }, 404);
	const allowed = isTech || (isOwner && job.printer_mode === "student_self");
	if (!allowed || job.printer_mode === "auto" || job.printer_mode === "simulated")
		return c.json({ error: "You can't start this print." }, 403);
	const ok = await startPrinting(ctxOf(c), job.id, `marked by ${user.name}`);
	return ok ? c.json({ ok }) : c.json({ error: "This print isn't waiting to start." }, 409);
});

/** Manual modes: print finished. */
jobs.post("/:id/done", async (c) => {
	const { job, isOwner, isTech } = await loadForAction(c);
	if (!job) return c.json({ error: "Not found." }, 404);
	if (
		!(isTech || (isOwner && job.printer_mode === "student_self")) ||
		job.printer_mode === "auto" ||
		job.printer_mode === "simulated"
	)
		return c.json({ error: "Only the printer reports this." }, 403);
	const ok = await finishJob(ctxOf(c), job.id, "done", 1);
	await tick(ctxOf(c));
	return ok ? c.json({ ok }) : c.json({ error: "This print isn't printing." }, 409);
});

/** Print failed (manual modes), or technician stops one (any mode). */
jobs.post("/:id/failed", async (c) => {
	const { user, job, isOwner, isTech } = await loadForAction(c);
	if (!job) return c.json({ error: "Not found." }, 404);
	const { progress, reason } = await c.req
		.json<{ progress?: number; reason?: string }>()
		.catch(() => ({ progress: undefined, reason: undefined }));
	const r = await markFailed(ctxOf(c), job, { ...user, isOwner, isTech }, progress, reason);
	return r.ok ? c.json({ ok: true }) : c.json({ error: r.error }, r.code);
});

export type Actor = { id: string; name: string; isOwner: boolean; isTech: boolean };
type Outcome = { ok: true } | { ok: false; error: string; code: 403 | 409 };

/**
 * Failed (manual printers), or a technician stops a running print (automatic and simulated).
 * Shared by the web app and the Telegram bot.
 */
export async function markFailed(
	ctx: ReturnType<typeof ctxOf>,
	job: JobJoinRow,
	by: Actor,
	progress?: number,
	reason?: string,
): Promise<Outcome> {
	const manual = job.printer_mode === "tech_manual" || job.printer_mode === "student_self";
	if (!(by.isTech || (by.isOwner && job.printer_mode === "student_self")))
		return { ok: false, error: "Not allowed.", code: 403 };
	const why = (reason || "").trim().slice(0, 200) || undefined;
	// Counted as finished when the estimate ran out, but it actually failed.
	if (manual && job.status === "done") {
		const ok = await failAfterFinish(ctx, job.id, typeof progress === "number" ? progress : 1, why);
		return ok ? { ok } : { ok: false, error: "This print can't be marked failed now.", code: 409 };
	}
	if (!manual) {
		if (job.status !== "printing")
			return { ok: false, error: "This print isn't printing.", code: 409 };
		await requestStop(ctx, job.id, why || "Stopped by technician");
		if (!by.isOwner) ctx.bg(notifyStudent(ctx.env, job.id, "removed", ctx.appUrl));
		return { ok: true };
	}
	const p = typeof progress === "number" ? progress : job.progress;
	const ok = await finishJob(ctx, job.id, "failed", p, why);
	return ok ? { ok } : { ok: false, error: "This print isn't printing.", code: 409 };
}

/** Owner or technician has collected the print / cleared the plate. Nobody else can. */
jobs.post("/:id/collect", async (c) => {
	const { user, job, isOwner, isTech } = await loadForAction(c);
	if (!job) return c.json({ error: "Not found." }, 404);
	if (!isOwner && !isTech)
		return c.json({ error: "Only the owner or a lab technician can collect this print." }, 403);
	// Waiting at the lab: the student found it (wherever the technician left it) and has it now.
	if (job.status === "held" && isOwner) {
		const ok = await handOver(ctxOf(c), job.id, user.id, user.name, true);
		return ok ? c.json({ ok }) : c.json({ error: "Nothing to collect." }, 409);
	}
	const { handedOver } = await c.req
		.json<{ handedOver?: boolean }>()
		.catch(() => ({ handedOver: false }));
	const ok = await clearBed(ctxOf(c), job.id, user.id, isTech && !!handedOver);
	return ok ? c.json({ ok }) : c.json({ error: "Nothing to collect." }, 409);
});

/** Technician: the student picked up a print that was waiting at the lab. */
jobs.post("/:id/handover", requireTech, async (c) => {
	const user = c.get("user")!;
	const ok = await handOver(ctxOf(c), c.req.param("id"), user.id, user.name);
	return ok ? c.json({ ok }) : c.json({ error: "This print isn't waiting at the lab." }, 409);
});

jobs.post("/:id/requeue", async (c) => {
	const { job, isOwner, isTech } = await loadForAction(c);
	if (!job || (!isOwner && !isTech)) return c.json({ error: "Not found." }, 404);
	const ctx = ctxOf(c);
	const r = await requeue(ctx, job.id);
	if (r === "ok" && !isOwner) ctx.bg(notifyStudent(c.env, job.id, "requeued", ctx.appUrl));
	if (r === "plate")
		return c.json({ error: "Clear the failed print off the plate first, then try again." }, 409);
	if (r === "limit")
		return c.json(
			{
				error: `The per-student limit is ${await getSettings(c.env.DB).then((s) => s.maxQueuedPerUser)} waiting prints; wait for one to start before printing this again.`,
			},
			429,
		);
	return r === "ok"
		? c.json({ ok: true })
		: c.json(
				{ error: "Only approved prints that failed or were cancelled can be re-queued." },
				409,
			);
});

/** Owner withdraws a job that hasn't started, or declines a self-print slot. */
jobs.post("/:id/cancel", async (c) => {
	const { user, job, isOwner, isTech } = await loadForAction(c);
	if (!job || (!isOwner && !isTech)) return c.json({ error: "Not found." }, 404);
	const { reason } = await c.req.json<{ reason?: string }>().catch(() => ({ reason: "" }));
	const r = await cancelJob(ctxOf(c), job, { ...user, isOwner, isTech }, reason);
	return r.ok ? c.json({ ok: true }) : c.json({ error: r.error }, r.code);
});

/** Withdraw (owner, before it starts) or cancel at any stage (technician). Emails the student. */
export async function cancelJob(
	ctx: ReturnType<typeof ctxOf>,
	job: JobJoinRow,
	by: Actor,
	reason?: string,
): Promise<Outcome> {
	const techReason = reason?.trim().slice(0, 300) || TECH_REMOVED;
	// Running, finished or waiting at the lab: only a technician can call those off.
	if (job.status === "printing" || job.status === "done" || job.status === "held") {
		if (!by.isTech)
			return {
				ok: false,
				error:
					job.status === "printing"
						? "Ask a lab technician to stop a print that's running."
						: "This print can't be cancelled now.",
				code: 403,
			};
		const ok =
			job.status === "printing"
				? (await requestStop(ctx, job.id, techReason), true)
				: await discardFinished(ctx, job.id, techReason);
		if (!ok) return { ok: false, error: "This print can't be cancelled now.", code: 409 };
		if (!by.isOwner) ctx.bg(notifyStudent(ctx.env, job.id, "removed", ctx.appUrl));
		return { ok: true };
	}
	const ok = await finishJob(
		ctx,
		job.id,
		"cancelled",
		0,
		by.isOwner ? "Withdrawn by owner" : techReason,
	);
	if (!ok) return { ok: false, error: "This print can't be cancelled now.", code: 409 };
	if (job.status === "pending_approval")
		ctx.bg(
			closeApprovalMessages(
				ctx.env,
				job.id,
				by.isOwner ? "Withdrawn by the student" : "Removed",
				ctx.appUrl,
			),
		);
	// A technician removed someone else's print: tell the student.
	if (!by.isOwner) ctx.bg(notifyStudent(ctx.env, job.id, "removed", ctx.appUrl));
	return { ok: true };
}

/** Student self-print: give the offered slot back and wait for the next one. */
jobs.post("/:id/decline-slot", async (c) => {
	const { job, isOwner } = await loadForAction(c);
	if (!job || !isOwner || job.status !== "slot_offered")
		return c.json({ error: "No slot to decline." }, 409);
	const t = now();
	await c.env.DB.batch([
		c.env.DB.prepare(
			`UPDATE jobs SET status = 'queued', printer_id = NULL, spool_id = NULL, slot_expires_at = NULL, queue_pos = ?1, updated_at = ?1
			 WHERE id = ?2 AND status = 'slot_offered'`,
		).bind(t, job.id),
		c.env.DB.prepare(
			`UPDATE printers SET status = 'idle', current_job_id = NULL WHERE id = ? AND current_job_id = ?`,
		).bind(job.printer_id, job.id),
		eventStmt(c.env.DB, "slot_declined", "Slot declined; moved to the back of the queue.", {
			jobId: job.id,
		}),
	]);
	await tick(ctxOf(c));
	return c.json({ ok: true });
});
