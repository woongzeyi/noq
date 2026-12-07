// Unit tests for the estimated start/ready times (src/worker/eta.ts). No database needed.

import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, type JobRow, type PrinterRow, type SpoolRow } from "../src/worker/db.ts";
import {
	DEFAULT_CLEAR_MS,
	fitOpeningHours,
	planQueue,
	typicalClearMs,
	type PlanInput,
} from "../src/worker/eta.ts";

const T = Date.UTC(2026, 11, 7, 2, 0); // 10:00 in Malaysia
const MIN = 60_000;
const settings = { ...DEFAULT_SETTINGS, simSpeed: 1 };
/** Most tests leave out the plate-clearing wait to keep the arithmetic plain. */
const planNoClear = (input: Omit<PlanInput, "clearMs">) => planQueue({ ...input, clearMs: 0 });

const printer = (id: string, extra: Partial<PrinterRow> = {}) =>
	({
		id,
		name: id,
		model: "A1",
		mode: "tech_manual",
		status: "idle",
		bed_clear: 1,
		current_job_id: null,
		...extra,
	}) as PrinterRow;
const spool = (printerId: string, grams = 1000) =>
	({
		id: `s_${printerId}`,
		material: "PLA",
		color_hex: "#FFFFFF",
		remaining_g: grams,
		printer_id: printerId,
	}) as SpoolRow;
const job = (id: string, minutes: number, extra: Partial<JobRow> = {}) =>
	({
		id,
		user_id: "u",
		est_seconds: minutes * 60,
		est_grams: 10,
		material: "PLA",
		color_hex: "#FFFFFF",
		printer_model: "A1",
		status: "queued",
		progress: 0,
		started_at: null,
		...extra,
	}) as JobRow;

describe("planQueue", () => {
	it("starts the first queued print when the printing one ends", () => {
		const running = job("run", 60, { status: "printing", progress: 0.5, started_at: T - 30 * MIN });
		const plan = planNoClear({
			t: T,
			settings,
			printers: [printer("p1", { status: "printing", current_job_id: "run" })],
			spools: [spool("p1")],
			active: [running],
			queued: [job("a", 20), job("b", 10)],
		});
		expect(plan.jobs.get("run")).toEqual({ startAt: T - 30 * MIN, readyAt: T + 30 * MIN });
		expect(plan.jobs.get("a")).toEqual({ startAt: T + 30 * MIN, readyAt: T + 50 * MIN });
		expect(plan.jobs.get("b")).toEqual({ startAt: T + 50 * MIN, readyAt: T + 60 * MIN });
		expect(plan.printers.get("p1")).toEqual({
			freeAt: T + 30 * MIN,
			bookedUntil: T + 60 * MIN,
			plannedJobs: 2,
		});
	});

	it("uses whichever suitable printer frees up first, and skips offline ones", () => {
		const plan = planNoClear({
			t: T,
			settings,
			printers: [
				printer("p1", { status: "printing", current_job_id: "r1" }),
				printer("p2", { status: "printing", current_job_id: "r2" }),
				printer("p3", { status: "offline" }),
			],
			spools: [spool("p1"), spool("p2"), spool("p3")],
			active: [
				job("r1", 90, { status: "printing", user_id: "x" }),
				job("r2", 15, { status: "printing", user_id: "y" }),
			],
			queued: [job("a", 30)],
		});
		expect(plan.jobs.get("a")?.startAt).toBe(T + 15 * MIN);
		expect(plan.printers.get("p3")?.freeAt).toBeNull();
	});

	it("waits for the student's own print when they're at their printing limit", () => {
		const plan = planNoClear({
			t: T,
			settings: { ...settings, maxPrintingPerUser: 1 },
			printers: [printer("p1", { status: "printing", current_job_id: "mine" }), printer("p2")],
			spools: [spool("p1"), spool("p2")],
			active: [job("mine", 40, { status: "printing" })],
			queued: [job("a", 10), job("other", 10, { user_id: "v" })],
		});
		// p2 is free now, but the same student already has a print running until T+40.
		expect(plan.jobs.get("a")?.startAt).toBe(T + 40 * MIN);
		expect(plan.jobs.get("other")?.startAt).toBe(T); // someone else can use p1 or p2 meanwhile
	});

	it("lets a later student take a printer while the one ahead waits on their limit", () => {
		const plan = planNoClear({
			t: T,
			settings: { ...settings, maxPrintingPerUser: 1 },
			printers: [
				printer("p1", { status: "printing", current_job_id: "c" }),
				printer("p2", { status: "printing", current_job_id: "mine" }),
			],
			spools: [spool("p1"), spool("p2")],
			active: [
				job("c", 10, { status: "printing", user_id: "c" }),
				job("mine", 40, { status: "printing" }),
			],
			queued: [job("a", 10), job("b", 10, { user_id: "b" })],
		});
		expect(plan.jobs.get("b")?.startAt).toBe(T + 10 * MIN); // p1 frees at 10; "a" is still blocked
		expect(plan.jobs.get("a")?.startAt).toBe(T + 40 * MIN); // after the student's own print ends
	});

	it("gives no estimate when no printer has the right filament or enough of it", () => {
		const plan = planNoClear({
			t: T,
			settings,
			printers: [printer("p1")],
			spools: [spool("p1", 15)],
			active: [],
			queued: [job("petg", 10, { material: "PETG" }), job("a", 10), job("b", 10)],
		});
		expect(plan.jobs.has("petg")).toBe(false);
		expect(plan.jobs.get("a")?.startAt).toBe(T);
		expect(plan.jobs.has("b")).toBe(false); // 15 g spool: only one 10 g print fits
	});

	it("runs simulated printers at the demo speed", () => {
		const plan = planNoClear({
			t: T,
			settings: { ...settings, simSpeed: 60 },
			printers: [printer("p1", { mode: "simulated" })],
			spools: [spool("p1")],
			active: [],
			queued: [job("a", 60)],
		});
		expect(plan.jobs.get("a")).toEqual({ startAt: T, readyAt: T + MIN });
	});
});

describe("waiting for the plate to be cleared", () => {
	it("waits for the plate after each print before the next one starts", () => {
		const plan = planQueue({
			t: T,
			settings,
			printers: [printer("p1", { status: "printing", current_job_id: "run" })],
			spools: [spool("p1")],
			active: [job("run", 30, { status: "printing", user_id: "x" })],
			queued: [job("a", 20), job("b", 10, { user_id: "y" })],
			clearMs: 15 * MIN,
		});
		expect(plan.jobs.get("run")?.readyAt).toBe(T + 30 * MIN); // ready to collect when it finishes
		expect(plan.jobs.get("a")).toEqual({ startAt: T + 45 * MIN, readyAt: T + 65 * MIN });
		expect(plan.jobs.get("b")?.startAt).toBe(T + 80 * MIN);
		expect(plan.printers.get("p1")).toEqual({
			freeAt: T + 45 * MIN,
			bookedUntil: T + 105 * MIN, // b ends at 90, then its plate
			plannedJobs: 2,
		});
	});

	it("counts a finished print still on the plate from when it finished, or as any moment if overdue", () => {
		const plan = planQueue({
			t: T,
			settings,
			printers: [
				printer("fresh", { status: "awaiting_clear", current_job_id: "f" }),
				printer("late", { status: "awaiting_clear", current_job_id: "l" }),
			],
			spools: [],
			active: [
				job("f", 10, { status: "done", finished_at: T - 5 * MIN }),
				job("l", 10, { status: "done", finished_at: T - 60 * MIN }),
			],
			queued: [],
			clearMs: 15 * MIN,
		});
		expect(plan.printers.get("fresh")?.freeAt).toBe(T + 10 * MIN);
		expect(plan.printers.get("late")?.freeAt).toBe(T);
	});

	it("plans nothing new for an automatic printer whose bridge isn't reporting in", () => {
		const plan = planNoClear({
			t: T,
			settings,
			printers: [
				printer("p1", { mode: "auto", last_seen_at: T - 10 * MIN }),
				printer("p2", {
					mode: "auto",
					last_seen_at: T - 10 * MIN,
					status: "printing",
					current_job_id: "run",
				}),
				printer("p3", {
					mode: "auto",
					last_seen_at: T - 10_000,
					status: "printing",
					current_job_id: "r3",
				}),
			],
			spools: [spool("p1"), spool("p2"), spool("p3")],
			active: [
				job("run", 30, { status: "printing", started_at: T }),
				job("r3", 20, { status: "printing", started_at: T }),
			],
			queued: [job("a", 10, { user_id: "v" })],
		});
		// Its own print still gets an estimate, but queued prints go to the printer that's connected.
		expect(plan.jobs.get("run")).toEqual({ startAt: T, readyAt: T + 30 * MIN });
		expect(plan.jobs.get("a")).toEqual({ startAt: T + 20 * MIN, readyAt: T + 30 * MIN });
		expect(plan.printers.get("p1")?.freeAt).toBeNull();
		expect(plan.printers.get("p2")?.freeAt).toBeNull();
	});

	it("waits for the plate on a printer whose plate isn't marked clear", () => {
		const plan = planQueue({
			t: T,
			settings,
			printers: [printer("p1", { status: "awaiting_clear", bed_clear: 0 })],
			spools: [spool("p1")],
			active: [],
			queued: [job("a", 10)],
			clearMs: 5 * MIN,
		});
		expect(plan.jobs.get("a")).toEqual({ startAt: T + 5 * MIN, readyAt: T + 15 * MIN });
	});

	it("checks closing time with the slicer's time on simulated printers, as the scheduler does", () => {
		const plan = planNoClear({
			t: T, // 10:00 in Malaysia
			settings: {
				...settings,
				simSpeed: 10,
				openingHours: { enabled: true, open: "09:00", close: "17:00" },
			},
			printers: [printer("p1", { mode: "simulated" })],
			spools: [spool("p1")],
			active: [],
			queued: [job("a", 8 * 60 - 30)], // 7.5 h by the slicer: past 17:00 if started now
		});
		const nextOpen = T + 23 * 60 * MIN; // 09:00 tomorrow
		expect(plan.jobs.get("a")).toEqual({ startAt: nextOpen, readyAt: nextOpen + 45 * MIN });
	});

	it("doesn't hold a student's next print back while their last one waits to be collected", () => {
		const plan = planQueue({
			t: T,
			settings: { ...settings, maxPrintingPerUser: 1 },
			printers: [printer("p1", { status: "printing", current_job_id: "mine" }), printer("p2")],
			spools: [spool("p1"), spool("p2")],
			active: [job("mine", 30, { status: "printing" })],
			queued: [job("a", 10)],
			clearMs: 15 * MIN,
		});
		expect(plan.jobs.get("a")?.startAt).toBe(T + 30 * MIN); // on the free p2, once "mine" ends
	});
});

describe("typicalClearMs", () => {
	it("uses the default until there are a few clearings to go on", () =>
		expect(typicalClearMs([5 * MIN, 7 * MIN])).toBe(DEFAULT_CLEAR_MS));
	it("takes the middle wait, so one forgotten print doesn't skew it", () =>
		expect(typicalClearMs([5 * MIN, 300 * MIN, 8 * MIN, 6 * MIN])).toBe(7 * MIN));
});

describe("fitOpeningHours", () => {
	const oh = { enabled: true, open: "08:00", close: "18:00" };
	it("keeps a time that fits", () => expect(fitOpeningHours(T, 60 * MIN, oh)).toBe(T));
	it("moves a print that would run past closing to the next morning", () => {
		const fivePm = T + 7 * 60 * MIN; // 17:00
		expect(fitOpeningHours(fivePm, 2 * 60 * MIN, oh)).toBe(T + 22 * 60 * MIN); // 08:00 next day
	});
	it("gives up on a print longer than the opening hours", () =>
		expect(fitOpeningHours(T, 11 * 60 * MIN, oh)).toBeNull());
	it("does nothing when opening hours are off", () =>
		expect(fitOpeningHours(T, 99 * 60 * MIN, { ...oh, enabled: false })).toBe(T));
});
