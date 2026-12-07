// Estimated start and ready times: plays the queue forward on the slicer's estimates, the same
// way the scheduler hands out printers (first in line takes the first suitable printer to free up).
// After each print, the printer waits for someone to clear the plate: the lab's typical wait, from
// its own history. Estimates only: they move when the queue is reordered or a print fails.

import type { Settings } from "../shared/types.ts";
import { getSettings, now, type JobRow, type PrinterRow, type SpoolRow } from "./db.ts";
import { bridgeLive, spoolFits } from "./scheduler.ts";

const MYT_OFFSET_MS = 8 * 3600_000; // Malaysia is UTC+8, no daylight saving
const DAY_MS = 86400_000;
/** Plate-clearing wait to assume until the lab has enough history of its own. */
export const DEFAULT_CLEAR_MS = 15 * 60_000;
const CLEAR_MIN_SAMPLES = 3;
const CLEAR_SAMPLES = 50; // the most recent clearings used
const CLEAR_WINDOW_MS = 30 * DAY_MS;

export interface JobEta {
	startAt: number;
	readyAt: number;
}

export interface PrinterEta {
	/**
	 * When it can take its next print: the print on it ends and the plate is cleared. Null when it can't
	 * take work: offline, or an automatic printer whose bridge laptop isn't reporting in.
	 */
	freeAt: number | null;
	/** When it's free again after the queued prints planned for it; null when none are planned. */
	bookedUntil: number | null;
	plannedJobs: number;
}

export interface Plan {
	jobs: Map<string, JobEta>;
	printers: Map<string, PrinterEta>;
	/** The plate-clearing wait assumed after each print. */
	clearMs: number;
}

export interface PlanInput {
	t: number;
	settings: Settings;
	printers: PrinterRow[];
	/** Spools loaded on printers. */
	spools: SpoolRow[];
	/** The job each printer has (its current_job_id): on the way, printing, or finished on the plate. */
	active: JobRow[];
	/** Queued jobs in scheduling order. */
	queued: JobRow[];
	/** How long a finished print typically sits before the plate is cleared. */
	clearMs: number;
}

/** The middle of the lab's recent waits between a print finishing and its plate being cleared. */
export function typicalClearMs(gaps: number[]): number {
	const g = gaps.filter((x) => x >= 0).toSorted((a, b) => a - b);
	if (g.length < CLEAR_MIN_SAMPLES) return DEFAULT_CLEAR_MS;
	const mid = Math.floor(g.length / 2);
	return g.length % 2 ? g[mid]! : (g[mid - 1]! + g[mid]!) / 2;
}

/**
 * Wall-clock milliseconds a job needs: simulated printers run at the demo speed. Only for when it
 * ends: the opening-hours check uses the slicer's own time, as the scheduler does.
 */
function durationMs(job: JobRow, printer: PrinterRow, settings: Settings): number {
	const speed = printer.mode === "simulated" ? Math.max(1, settings.simSpeed) : 1;
	return (Math.max(0, job.est_seconds) * 1000) / speed;
}

/** The slicer's time, unscaled: what the scheduler checks against closing time. */
const slicerMs = (job: JobRow) => Math.max(0, job.est_seconds) * 1000;

const toMin = (hhmm: string) => {
	const [h, m] = hhmm.split(":").map(Number);
	return (h ?? 0) * 60 + (m ?? 0);
};

/**
 * The earliest time from `at` when a print of `ms` fits inside opening hours (it must finish before
 * closing, as in the scheduler). Null if it can never fit.
 */
export function fitOpeningHours(
	at: number,
	ms: number,
	oh: Settings["openingHours"],
): number | null {
	if (!oh.enabled) return at;
	const openMs = toMin(oh.open) * 60_000;
	const closeMs = toMin(oh.close) * 60_000;
	if (ms > closeMs - openMs) return null;
	const local = at + MYT_OFFSET_MS;
	const dayStart = Math.floor(local / DAY_MS) * DAY_MS;
	for (let day = dayStart; day <= dayStart + DAY_MS; day += DAY_MS) {
		const start = Math.max(local, day + openMs);
		if (start + ms <= day + closeMs) return start - MYT_OFFSET_MS;
	}
	return null; // unreachable: tomorrow's opening always fits once ms <= open hours
}

/** Plays the queue forward. Pure, so it can be tested without a database. */
export function planQueue({
	t,
	settings,
	printers,
	spools,
	active,
	queued,
	clearMs,
}: PlanInput): Plan {
	const jobs = new Map<string, JobEta>();
	const free = new Map<string, number>(); // printer id -> when it can take the next print
	const grams = new Map(spools.map((s) => [s.printer_id!, s.remaining_g]));
	// When each student's prints on printers end: a student may only have maxPrintingPerUser at once.
	const limit = Math.max(1, settings.maxPrintingPerUser);
	const userEnds = new Map<string, number[]>();
	const addEnd = (userId: string, at: number) =>
		userEnds.set(userId, [...(userEnds.get(userId) ?? []), at]);
	const onPrinters = (userId: string, at: number) =>
		(userEnds.get(userId) ?? []).filter((e) => e > at).length;

	for (const p of printers) {
		if (p.status === "offline") continue;
		const job = active.find((j) => j.id === p.current_job_id);
		let at = t; // idle with a clear plate
		if (job && ["assigned", "slot_offered", "printing"].includes(job.status)) {
			const left =
				durationMs(job, p, settings) * (1 - (job.status === "printing" ? job.progress : 0));
			const startAt = job.status === "printing" ? (job.started_at ?? t) : t;
			const readyAt = t + left;
			jobs.set(job.id, { startAt, readyAt });
			addEnd(job.user_id, readyAt);
			at = readyAt + clearMs;
		} else if (job || p.status === "awaiting_clear" || !p.bed_clear) {
			// Finished (or failed) and still on the plate. Overdue: assume someone clears it any moment.
			at = Math.max(t, (job?.finished_at ?? t) + clearMs);
		}
		// The scheduler won't send work to an automatic printer it can't reach. Its current print still
		// gets an estimate above, but nothing new is planned for it until the bridge is back.
		if (!bridgeLive(p, t)) continue;
		free.set(p.id, at);
	}
	const freeAt = new Map(free);
	const planned = new Map<string, { count: number; until: number }>();

	// Step through time like the scheduler's ticks: at each moment, go down the queue in order and start
	// every print that has a free suitable printer, fits opening hours, and whose student is under their
	// limit. Prints that can't start yet keep their place, and later ones may use a printer meanwhile.
	// shortcut: picks among free printers by name, where the scheduler picks the one used least this
	// week; the times are the same, only the printer named can differ.
	let pending = [...queued];
	let clock = t;
	for (let guard = 0; pending.length && guard < 10_000; guard++) {
		const waiting: JobRow[] = [];
		let next = Infinity; // the next moment something could change
		for (const job of pending) {
			const suitable = printers.filter((p) => {
				const spool = spools.find((s) => s.printer_id === p.id);
				if (!free.has(p.id) || !spool) return false;
				if (job.printer_model && p.model !== job.printer_model) return false;
				if (!spoolFits(settings, { ...spool, remaining_g: grams.get(p.id) ?? 0 }, job))
					return false;
				return fitOpeningHours(clock, slicerMs(job), settings.openingHours) !== null;
			});
			if (!suitable.length) continue; // on hold: no printer can take it, so no estimate
			waiting.push(job);
			if (onPrinters(job.user_id, clock) >= limit) continue; // the next print end wakes it
			const startsAt = (p: PrinterRow) =>
				fitOpeningHours(Math.max(clock, free.get(p.id)!), slicerMs(job), settings.openingHours)!;
			const freeNow = suitable.filter((p) => startsAt(p) === clock);
			if (!freeNow.length) {
				next = Math.min(next, ...suitable.map(startsAt));
				continue;
			}
			const p = freeNow.toSorted((a, b) => a.name.localeCompare(b.name))[0]!;
			const readyAt = clock + durationMs(job, p, settings);
			jobs.set(job.id, { startAt: clock, readyAt });
			addEnd(job.user_id, readyAt); // the student's limit counts prints, not plates waiting to be cleared
			free.set(p.id, readyAt + clearMs);
			grams.set(p.id, (grams.get(p.id) ?? 0) - job.est_grams);
			const prev = planned.get(p.id);
			planned.set(p.id, { count: (prev?.count ?? 0) + 1, until: readyAt + clearMs });
			waiting.pop();
		}
		for (const ends of userEnds.values())
			for (const e of ends) if (e > clock) next = Math.min(next, e);
		for (const at of free.values()) if (at > clock) next = Math.min(next, at);
		pending = waiting;
		if (next === Infinity) break;
		clock = next;
	}

	const out = new Map<string, PrinterEta>();
	for (const p of printers) {
		const plan = planned.get(p.id);
		out.set(p.id, {
			freeAt: freeAt.get(p.id) ?? null,
			bookedUntil: plan?.until ?? null,
			plannedJobs: plan?.count ?? 0,
		});
	}
	return { jobs, printers: out, clearMs };
}

/** Loads the lab's current state and plans it. */
export async function estimateTimes(db: D1Database): Promise<Plan> {
	const t = now();
	const [settings, printers, spools, active, queued, gaps] = await Promise.all([
		getSettings(db),
		db.prepare(`SELECT * FROM printers ORDER BY name`).all<PrinterRow>(),
		db
			.prepare(`SELECT * FROM spools WHERE archived = 0 AND printer_id IS NOT NULL`)
			.all<SpoolRow>(),
		db.prepare(`SELECT j.* FROM jobs j JOIN printers p ON p.current_job_id = j.id`).all<JobRow>(),
		db
			.prepare(`SELECT * FROM jobs WHERE status = 'queued' ORDER BY priority DESC, queue_pos ASC`)
			.all<JobRow>(),
		// The plate is cleared when a print is collected or a technician takes it off ("held"). Only prints
		// that finished normally count: a cancelled or failed one is cleared as it stops, which says nothing
		// about how long finished prints wait. A held print's later hand-over isn't a clearing: first event only.
		db
			.prepare(
				`SELECT MIN(e.created_at) - j.finished_at AS gap FROM events e JOIN jobs j ON j.id = e.job_id
				 WHERE e.type IN ('collected','held') AND j.status IN ('collected','held')
				   AND j.finished_at IS NOT NULL AND e.created_at > ?
				 GROUP BY j.id ORDER BY MIN(e.created_at) DESC LIMIT ${CLEAR_SAMPLES}`,
			)
			.bind(t - CLEAR_WINDOW_MS)
			.all<{ gap: number }>(),
	]);
	return planQueue({
		t,
		settings,
		printers: printers.results,
		spools: spools.results,
		active: active.results,
		queued: queued.results,
		clearMs: typicalClearMs(gaps.results.map((r) => r.gap)),
	});
}
