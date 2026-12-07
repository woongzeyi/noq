// Unit tests for the estimated start/ready times (src/worker/eta.ts). No database needed.

import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, type JobRow, type PrinterRow, type SpoolRow } from "../src/worker/db.ts";
import { fitOpeningHours, planQueue } from "../src/worker/eta.ts";

const T = Date.UTC(2026, 11, 7, 2, 0); // 10:00 in Malaysia
const MIN = 60_000;
const settings = { ...DEFAULT_SETTINGS, simSpeed: 1 };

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
		const plan = planQueue({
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
		const plan = planQueue({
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
		const plan = planQueue({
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
		const plan = planQueue({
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
		const plan = planQueue({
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
		const plan = planQueue({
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
