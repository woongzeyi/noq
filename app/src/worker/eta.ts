// Estimated start and ready times: plays the queue forward on the slicer's estimates, the same
// way the scheduler hands out printers (first in line takes the first suitable printer to free up).
// Estimates only: they move when the queue is reordered, a print fails or a plate waits to be cleared.

import type { Settings } from "../shared/types.ts";
import { getSettings, now, type JobRow, type PrinterRow, type SpoolRow } from "./db.ts";
import { spoolFits } from "./scheduler.ts";

const MYT_OFFSET_MS = 8 * 3600_000; // Malaysia is UTC+8, no daylight saving
const DAY_MS = 86400_000;

export interface JobEta {
	startAt: number;
	readyAt: number;
}

export interface PrinterEta {
	/** When the print on it now should end. Null when the printer is offline. */
	freeAt: number | null;
	/** When the queued prints planned for it should all be done; null when none are planned. */
	bookedUntil: number | null;
	plannedJobs: number;
}

export interface Plan {
	jobs: Map<string, JobEta>;
	printers: Map<string, PrinterEta>;
}

export interface PlanInput {
	t: number;
	settings: Settings;
	printers: PrinterRow[];
	/** Spools loaded on printers. */
	spools: SpoolRow[];
	/** Jobs on a printer: assigned, slot_offered or printing. */
	active: JobRow[];
	/** Queued jobs in scheduling order. */
	queued: JobRow[];
}

/** Wall-clock milliseconds a job needs: simulated printers run at the demo speed. */
function durationMs(job: JobRow, printer: PrinterRow, settings: Settings): number {
	const speed = printer.mode === "simulated" ? Math.max(1, settings.simSpeed) : 1;
	return (Math.max(0, job.est_seconds) * 1000) / speed;
}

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
export function planQueue({ t, settings, printers, spools, active, queued }: PlanInput): Plan {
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
		let at = t; // idle, or finished and waiting for the plate to be cleared
		if (job) {
			const left =
				durationMs(job, p, settings) * (1 - (job.status === "printing" ? job.progress : 0));
			const startAt = job.status === "printing" ? (job.started_at ?? t) : t;
			at = t + left;
			jobs.set(job.id, { startAt, readyAt: at });
			addEnd(job.user_id, at);
		}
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
				return fitOpeningHours(clock, durationMs(job, p, settings), settings.openingHours) !== null;
			});
			if (!suitable.length) continue; // on hold: no printer can take it, so no estimate
			waiting.push(job);
			if (onPrinters(job.user_id, clock) >= limit) continue; // the next print end wakes it
			const startsAt = (p: PrinterRow) =>
				fitOpeningHours(
					Math.max(clock, free.get(p.id)!),
					durationMs(job, p, settings),
					settings.openingHours,
				)!;
			const freeNow = suitable.filter((p) => startsAt(p) === clock);
			if (!freeNow.length) {
				next = Math.min(next, ...suitable.map(startsAt));
				continue;
			}
			const p = freeNow.toSorted((a, b) => a.name.localeCompare(b.name))[0]!;
			const readyAt = clock + durationMs(job, p, settings);
			jobs.set(job.id, { startAt: clock, readyAt });
			addEnd(job.user_id, readyAt);
			free.set(p.id, readyAt);
			grams.set(p.id, (grams.get(p.id) ?? 0) - job.est_grams);
			const prev = planned.get(p.id);
			planned.set(p.id, { count: (prev?.count ?? 0) + 1, until: readyAt });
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
	return { jobs, printers: out };
}

/** Loads the lab's current state and plans it. */
export async function estimateTimes(db: D1Database): Promise<Plan> {
	const [settings, printers, spools, active, queued] = await Promise.all([
		getSettings(db),
		db.prepare(`SELECT * FROM printers ORDER BY name`).all<PrinterRow>(),
		db
			.prepare(`SELECT * FROM spools WHERE archived = 0 AND printer_id IS NOT NULL`)
			.all<SpoolRow>(),
		db
			.prepare(`SELECT * FROM jobs WHERE status IN ('assigned','slot_offered','printing')`)
			.all<JobRow>(),
		db
			.prepare(`SELECT * FROM jobs WHERE status = 'queued' ORDER BY priority DESC, queue_pos ASC`)
			.all<JobRow>(),
	]);
	return planQueue({
		t: now(),
		settings,
		printers: printers.results,
		spools: spools.results,
		active: active.results,
		queued: queued.results,
	});
}
