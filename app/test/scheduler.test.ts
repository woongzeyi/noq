// Integration tests for the scheduler and the four printer modes (docs/DESIGN.md sections 4 to 6).

import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
	A1_WHITE,
	MINI_BLACK,
	type Client,
	expireSlot,
	getJob,
	login,
	make3mf,
	onlyPrinters,
	printerByName,
	resetDemo,
	spools,
	submitJob,
} from "./helpers.ts";

let tech: Client, alice: Client, bob: Client;

beforeEach(async () => {
	tech = await login("technician");
	await resetDemo(tech, { maxQueuedPerUser: 5, maxPrintingPerUser: 3 });
	alice = await login("student");
	bob = await login("student2");
});

describe("matching a job to a printer", () => {
	it("only uses a printer of the model the file was sliced for", async () => {
		const mini = await submitJob(alice, MINI_BLACK(), { approveWith: tech });
		expect(mini.printerName).toBe("A1 mini #1");
	});

	it("needs the right material and, by default, a close colour", async () => {
		const red = await submitJob(alice, A1_WHITE({ color: "#C12E1F" }), { approveWith: tech });
		expect(red.status).toBe("queued"); // both A1s have white loaded
		const nearWhite = await submitJob(alice, A1_WHITE({ color: "#F5F5F0" }), { approveWith: tech });
		expect(nearWhite.status).toBe("printing");
		const petg = await submitJob(alice, A1_WHITE({ material: "PETG" }), { approveWith: tech });
		expect(petg.status).toBe("queued");
	});

	it("says why a queued job is on hold, in the order the scheduler checks", async () => {
		const red = await submitJob(alice, A1_WHITE({ color: "#C12E1F" }), { approveWith: tech });
		expect(red.waitingFor).toBe("Needs a red PLA spool loaded on an A1 printer.");
		const green = await submitJob(alice, A1_WHITE({ color: "#00AE42", grams: 12 }), {
			approveWith: tech,
		});
		expect(green.waitingFor).toBe("No green PLA spool with 12 g left in stock.");
		const gone = await submitJob(alice, A1_WHITE({ model: "C11" }), { approveWith: tech });
		expect(gone.waitingFor).toMatch(
			/^The hub has no .* printer, which this file was sliced for\.$/,
		);

		// Both A1s busy: a white job just waits for one of them.
		await submitJob(bob, A1_WHITE(), { approveWith: tech });
		await submitJob(bob, A1_WHITE(), { approveWith: tech });
		const white = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		expect(white.status).toBe("queued");
		expect(white.waitingFor).toBe("Waiting for A1 #1 or A1 #2 to be free.");
		// The same reason appears in the technician's queue list.
		const list = (await tech.get("/jobs?scope=all&status=queued")).data.jobs;
		expect(list.find((j: { id: string }) => j.id === red.id).waitingFor).toBe(red.waitingFor);
	});

	it("says when a student has reached their limit of prints on printers", async () => {
		await tech.put("/settings", { maxPrintingPerUser: 1 });
		await submitJob(alice, A1_WHITE(), { approveWith: tech });
		const second = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		expect(second.status).toBe("queued");
		expect(second.waitingFor).toBe(
			"Waiting for another print by the same student to finish or release its reservation (1 at a time).",
		);
	});

	it("ignores colour when the technician chooses material-only matching", async () => {
		await tech.put("/settings", { colorMatch: "material_only" });
		expect(
			(await submitJob(alice, A1_WHITE({ color: "#C12E1F" }), { approveWith: tech })).status,
		).toBe("printing");
	});

	it("holds a job back when the loaded spool hasn't enough filament", async () => {
		const job = await submitJob(alice, MINI_BLACK({ grams: 300 }), { approveWith: tech }); // 230 g left
		expect(job.status).toBe("queued");
		const black = (await spools(tech)).find((s) => s.colorName === "Black" && s.printerId)!;
		await tech.patch(`/spools/${black.id}`, { remainingGrams: 900 });
		expect((await getJob(alice, job.id)).status).toBe("printing");
	});

	it("starts a held job once the right spool is loaded", async () => {
		const job = await submitJob(alice, A1_WHITE({ material: "PETG", color: "#8E9089" }), {
			approveWith: tech,
		});
		expect(job.status).toBe("queued");
		const grey = (await spools(tech)).find((s) => s.material === "PETG")!;
		const a1 = await printerByName(tech, "A1 #1");
		expect((await tech.post(`/printers/${a1.id}/spool`, { spoolId: grey.id })).status).toBe(200);
		expect(await getJob(alice, job.id)).toMatchObject({ status: "printing", printerName: "A1 #1" });
	});

	it("evens out use: picks the matching printer with the fewest print-hours this week", async () => {
		// Seeded history: A1 #1 has about 4.9 h this week, A1 #2 about 2.3 h.
		const first = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		expect(first.printerName).toBe("A1 #2");
		// The busier printer is still used rather than left idle.
		const second = await submitJob(bob, A1_WHITE(), { approveWith: tech });
		expect(second.printerName).toBe("A1 #1");
	});

	it("doesn't start a job that wouldn't finish before closing time", async () => {
		const myt = new Date(Date.now() + 8 * 3600_000);
		const hh = (h: number) => `${String(((h % 24) + 24) % 24).padStart(2, "0")}:00`;
		const hour = myt.getUTCHours();
		// Open now, closing in about an hour (skips the test in the last hour before midnight, Malaysia time).
		if (hour >= 22) return;
		await tech.put("/settings", {
			openingHours: { enabled: true, open: hh(hour), close: hh(hour + 2) },
		});
		const long = await submitJob(alice, A1_WHITE({ seconds: 3 * 3600 }), { approveWith: tech });
		expect(long.status).toBe("queued");
		const short = await submitJob(bob, A1_WHITE({ seconds: 600 }), { approveWith: tech });
		expect(short.status).toBe("printing");
		await tech.put("/settings", {
			openingHours: { enabled: false, open: "08:00", close: "18:00" },
		});
		expect((await getJob(alice, long.id)).status).toBe("printing");
	});

	it("doesn't use printers taken out of rotation", async () => {
		await onlyPrinters(tech, ["A1 mini #1"]);
		expect((await submitJob(alice, A1_WHITE(), { approveWith: tech })).status).toBe("queued");
	});
});

describe("technician-prints mode", () => {
	beforeEach(async () => {
		await onlyPrinters(tech, ["A1 #1"], "tech_manual");
	});

	it("waits for the technician to start it, then to finish it", async () => {
		const job = await submitJob(alice, A1_WHITE({ grams: 20 }), { approveWith: tech });
		expect(job).toMatchObject({
			status: "assigned",
			printerName: "A1 #1",
			printerMode: "tech_manual",
		});
		expect((await alice.post(`/jobs/${job.id}/started`)).status).toBe(403);
		expect((await tech.post(`/jobs/${job.id}/started`)).status).toBe(200);
		expect((await getJob(alice, job.id)).status).toBe("printing");
		expect((await alice.post(`/jobs/${job.id}/done`)).status).toBe(403);
		expect((await tech.post(`/jobs/${job.id}/done`)).status).toBe(200);
		expect(await getJob(alice, job.id)).toMatchObject({ status: "done", gramsUsed: 20 });
	});

	it("charges the share of filament the technician says printed when it fails", async () => {
		const job = await submitJob(alice, A1_WHITE({ grams: 20 }), { approveWith: tech });
		await tech.post(`/jobs/${job.id}/started`);
		expect(
			(await tech.post(`/jobs/${job.id}/failed`, { progress: 0.25, reason: "Warped" })).status,
		).toBe(200);
		expect(await getJob(alice, job.id)).toMatchObject({
			status: "failed",
			gramsUsed: 5,
			failureReason: "Warped",
		});
	});

	it("goes by the slicer's estimate and counts as finished when it's up", async () => {
		const job = await submitJob(alice, A1_WHITE({ grams: 20 }), { approveWith: tech });
		await tech.post(`/jobs/${job.id}/started`);
		const est = job.estSeconds * 1000;
		await env.DB.prepare(`UPDATE jobs SET started_at = ? WHERE id = ?`)
			.bind(Date.now() - est / 2, job.id)
			.run();
		const half = await getJob(alice, job.id);
		expect(half.status).toBe("printing");
		expect(half.progress).toBeGreaterThan(0.4);
		expect(half.progress).toBeLessThan(0.6);
		await env.DB.prepare(`UPDATE jobs SET started_at = ? WHERE id = ?`)
			.bind(Date.now() - est - 1000, job.id)
			.run();
		expect(await getJob(alice, job.id)).toMatchObject({ status: "done", gramsUsed: 20 });
		// Collected the same way as on any other printer.
		expect((await tech.post(`/jobs/${job.id}/collect`)).status).toBe(200);
		expect((await getJob(alice, job.id)).status).toBe("held");
		expect((await alice.post(`/jobs/${job.id}/collect`)).status).toBe(200);
		expect((await getJob(alice, job.id)).status).toBe("collected");
	});

	it("can still be marked failed after the estimate ran out, giving back the unused filament", async () => {
		const before = (await printerByName(tech, "A1 #1")).spool!.remainingGrams;
		const job = await submitJob(alice, A1_WHITE({ grams: 20 }), { approveWith: tech });
		await tech.post(`/jobs/${job.id}/started`);
		await env.DB.prepare(`UPDATE jobs SET started_at = ? WHERE id = ?`)
			.bind(Date.now() - job.estSeconds * 1000 - 1000, job.id)
			.run();
		expect((await getJob(alice, job.id)).status).toBe("done");
		expect((await alice.post(`/jobs/${job.id}/failed`, { progress: 0.25 })).status).toBe(403);
		expect(
			(await tech.post(`/jobs/${job.id}/failed`, { progress: 0.25, reason: "Warped" })).status,
		).toBe(200);
		expect(await getJob(alice, job.id)).toMatchObject({
			status: "failed",
			gramsUsed: 5,
			failureReason: "Warped",
		});
		expect((await printerByName(tech, "A1 #1")).spool!.remainingGrams).toBeCloseTo(before - 5, 1);
		expect((await tech.post(`/jobs/${job.id}/failed`, { progress: 0.5 })).status).toBe(409);
	});

	it("can't switch mode while a job is on the printer", async () => {
		await submitJob(alice, A1_WHITE(), { approveWith: tech });
		const a1 = await printerByName(tech, "A1 #1");
		expect((await tech.patch(`/printers/${a1.id}`, { mode: "simulated" })).status).toBe(409);
	});
});

describe("students-print mode", () => {
	beforeEach(async () => {
		await onlyPrinters(tech, ["A1 #1"], "student_self");
		await tech.put("/settings", { slotWindowMinutes: 30 });
	});

	it("offers the student a slot; they start it, finish it and collect it", async () => {
		const job = await submitJob(alice, A1_WHITE({ grams: 20 }), { approveWith: tech });
		expect(job.status).toBe("slot_offered");
		expect(job.slotExpiresAt! - Date.now()).toBeGreaterThan(29 * 60_000);
		expect((await alice.raw(`/api/jobs/${job.id}/file`)).status).toBe(200);
		expect((await bob.post(`/jobs/${job.id}/started`)).status).toBe(403);
		expect((await alice.post(`/jobs/${job.id}/started`)).status).toBe(200);
		expect((await alice.post(`/jobs/${job.id}/done`)).status).toBe(200);
		expect(await getJob(alice, job.id)).toMatchObject({ status: "done", gramsUsed: 20 });
		expect((await alice.post(`/jobs/${job.id}/collect`)).status).toBe(200);
	});

	it("finishes a student's print when the estimate is up, then either side can collect it", async () => {
		const job = await submitJob(alice, A1_WHITE({ grams: 20 }), { approveWith: tech });
		await alice.post(`/jobs/${job.id}/started`);
		await env.DB.prepare(`UPDATE jobs SET started_at = ? WHERE id = ?`)
			.bind(Date.now() - job.estSeconds * 1000 - 1000, job.id)
			.run();
		expect((await getJob(alice, job.id)).status).toBe("done");
		expect((await tech.post(`/jobs/${job.id}/collect`, { handedOver: true })).status).toBe(200);
		expect((await getJob(alice, job.id)).status).toBe("collected");
	});

	it("records the rough progress the student gives when it fails", async () => {
		const job = await submitJob(alice, A1_WHITE({ grams: 20 }), { approveWith: tech });
		await alice.post(`/jobs/${job.id}/started`);
		await alice.post(`/jobs/${job.id}/failed`, { progress: 0.5 });
		expect(await getJob(alice, job.id)).toMatchObject({ status: "failed", gramsUsed: 10 });
	});

	it("gives a missed slot to the next person and sends the latecomer to the back", async () => {
		const late = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		const next = await submitJob(bob, A1_WHITE(), { approveWith: tech });
		expect(late.status).toBe("slot_offered");
		expect(next.status).toBe("queued");

		await expireSlot(late.id);
		expect((await getJob(bob, next.id)).status).toBe("slot_offered");
		expect(await getJob(alice, late.id)).toMatchObject({ status: "queued", queuePosition: 1 });
	});

	it("lets the student give a slot back", async () => {
		const job = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		const other = await submitJob(bob, A1_WHITE(), { approveWith: tech });
		expect((await alice.post(`/jobs/${job.id}/decline-slot`)).status).toBe(200);
		expect((await getJob(bob, other.id)).status).toBe("slot_offered");
		expect((await getJob(alice, job.id)).status).toBe("queued");
		expect((await bob.post(`/jobs/${job.id}/decline-slot`)).status).toBe(409);
	});
});

describe("automatic mode (bridge)", () => {
	let token: string, printerId: string;
	const bridge = async (path: string, body: unknown, auth = token) => {
		const r = await SELF.fetch(`https://app.test/api/bridge${path}`, {
			method: "POST",
			headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		return { status: r.status, data: (await r.json()) as any };
	};

	beforeEach(async () => {
		const created = await tech.post("/bridges", { name: "Lab laptop" });
		token = created.data.token;
		expect(token).toMatch(/^bridge_/);
		// Automatic can only be chosen once a bridge laptop has connected.
		expect((await bridge("/poll", { printers: [] })).status).toBe(200);
		await onlyPrinters(tech, ["A1 #1"], "auto");
		printerId = (await printerByName(tech, "A1 #1")).id;
	});

	it("turns away a bridge with an unknown token", async () => {
		expect((await bridge("/poll", { printers: [printerId] }, "bridge_wrong")).status).toBe(401);
	});

	it("only dispatches to a printer whose bridge has checked in recently", async () => {
		const job = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		expect(job.status).toBe("queued");
		await bridge("/poll", { printers: [printerId] });
		expect((await getJob(alice, job.id)).status).toBe("assigned");
	});

	it("sends the file, follows the printer's progress and finishes the job", async () => {
		await bridge("/poll", { printers: [printerId] });
		const job = await submitJob(alice, A1_WHITE({ grams: 20 }), { approveWith: tech });
		expect(job.status).toBe("assigned");

		const { data } = await bridge("/poll", { printers: [printerId] });
		const start = data.commands.find((c: { type: string }) => c.type === "start");
		expect(start).toMatchObject({ jobId: job.id, printerId, plateIndex: 1 });
		const file = await SELF.fetch(`https://app.test/api/bridge/jobs/${job.id}/file`, {
			headers: { authorization: `Bearer ${token}` },
		});
		expect(file.status).toBe(200);
		expect((await bridge(`/commands/${start.id}/result`, { ok: true })).status).toBe(200);

		await bridge("/status", { printerId, jobId: job.id, state: "RUNNING", progress: 40 });
		expect(await getJob(alice, job.id)).toMatchObject({ status: "printing", progress: 0.4 });
		await bridge("/status", { printerId, jobId: job.id, state: "FINISH", progress: 100 });
		expect(await getJob(alice, job.id)).toMatchObject({ status: "done", gramsUsed: 20 });
	});

	it("records a failure the printer reports, charging filament for the progress made", async () => {
		await bridge("/poll", { printers: [printerId] });
		const job = await submitJob(alice, A1_WHITE({ grams: 20 }), { approveWith: tech });
		await bridge("/status", { printerId, jobId: job.id, state: "RUNNING", progress: 30 });
		await bridge("/status", {
			printerId,
			jobId: job.id,
			state: "FAILED",
			progress: 30,
			error: "Nozzle clog",
		});
		expect(await getJob(alice, job.id)).toMatchObject({
			status: "failed",
			gramsUsed: 6,
			failureReason: "Nozzle clog",
		});
	});

	it("puts the job back and takes the printer offline when the bridge can't start it", async () => {
		await bridge("/poll", { printers: [printerId] });
		const job = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		const { data } = await bridge("/poll", { printers: [printerId] });
		const start = data.commands.find((c: { type: string }) => c.type === "start");
		await bridge(`/commands/${start.id}/result`, { ok: false, error: "printer is busy (RUNNING)" });
		expect((await getJob(alice, job.id)).status).toBe("queued");
		expect((await printerByName(tech, "A1 #1")).status).toBe("offline");
	});

	it("sends a stop command when the technician stops an automatic print", async () => {
		await bridge("/poll", { printers: [printerId] });
		const job = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		await bridge("/status", { printerId, jobId: job.id, state: "RUNNING", progress: 10 });
		await tech.post(`/jobs/${job.id}/failed`, { reason: "Stopped" });
		const { data } = await bridge("/poll", { printers: [printerId] });
		expect(data.commands.map((c: { type: string }) => c.type)).toContain("stop");
		expect((await getJob(alice, job.id)).status).toBe("cancelled");
	});

	const commands = async () =>
		(await bridge("/poll", { printers: [printerId] })).data.commands as {
			id: string;
			type: string;
			jobId: string;
			title?: string;
		}[];

	it("hands each command out once, and again only if the bridge never answered", async () => {
		await bridge("/poll", { printers: [printerId] });
		const job = await submitJob(alice, A1_WHITE(), { title: "Cube", approveWith: tech });
		const first = await commands();
		expect(first).toHaveLength(1);
		expect(first[0]).toMatchObject({ type: "start", jobId: job.id, title: "Cube" });
		// The next poll (3 s later, mid-upload) gets nothing.
		expect(await commands()).toHaveLength(0);
		// Ten minutes with no answer: the laptop probably died mid-upload, so it goes out again.
		await env.DB.prepare(`UPDATE bridge_commands SET updated_at = updated_at - 11 * 60000`).run();
		expect((await commands()).map((c) => c.id)).toEqual([first[0]!.id]);
	});

	it("ignores a print someone started on the printer's own screen", async () => {
		await bridge("/poll", { printers: [printerId] });
		const job = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		await commands();
		// The printer is running something else (not our job's name), and the bridge lost track.
		await bridge("/status", {
			printerId,
			jobId: null,
			state: "RUNNING",
			progress: 50,
			subtask: "someones_keychain",
		});
		expect((await getJob(alice, job.id)).status).toBe("assigned");
		// Our own print, recognised by its name after a bridge restart.
		await bridge("/status", {
			printerId,
			jobId: null,
			state: "RUNNING",
			progress: 20,
			subtask: `${job.id}.3mf`,
		});
		expect(await getJob(alice, job.id)).toMatchObject({ status: "printing", progress: 0.2 });
	});

	it("tells the technicians once when the printer pauses, and notes when it carries on", async () => {
		const { outbound } = await import("./setup.ts");
		await env.DB.prepare(
			`UPDATE users SET telegram_chat_id = '777' WHERE email = 'technician@demo.local'`,
		).run();
		await bridge("/poll", { printers: [printerId] });
		const job = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		await bridge("/status", { printerId, jobId: job.id, state: "RUNNING", progress: 10 });
		outbound.length = 0;
		const paused = {
			printerId,
			jobId: job.id,
			state: "PAUSE",
			progress: 12,
			error: "printer error 07008011",
		};
		await bridge("/status", paused);
		await bridge("/status", paused);
		await new Promise((r) => setTimeout(r, 80));
		const alerts = outbound.filter((o) =>
			/Paused on A1 #1/.test(String((o.body as any)?.caption ?? "")),
		);
		expect(alerts).toHaveLength(1);
		await bridge("/status", { printerId, jobId: job.id, state: "RUNNING", progress: 15 });
		const events = (await alice.get(`/jobs/${job.id}`)).data.events.map(
			(e: { message: string }) => e.message,
		);
		expect(events.filter((m: string) => /^Paused on A1 #1/.test(m))).toHaveLength(1);
		expect(events.at(-1)).toBe("Printing again on A1 #1.");
	});

	it("alerts the technicians when a printer can't start a print", async () => {
		const { outbound } = await import("./setup.ts");
		await env.DB.prepare(
			`UPDATE users SET telegram_chat_id = '777' WHERE email = 'technician@demo.local'`,
		).run();
		await bridge("/poll", { printers: [printerId] });
		await submitJob(alice, A1_WHITE(), { approveWith: tech });
		const [start] = await commands();
		outbound.length = 0;
		await bridge(`/commands/${start!.id}/result`, {
			ok: false,
			error: "No SD card in the printer",
		});
		await new Promise((r) => setTimeout(r, 80));
		const alert = outbound.find((o) =>
			/start a print on A1 #1/.test(String((o.body as any)?.caption ?? "")),
		);
		expect(String((alert!.body as any).caption)).toMatch(/No SD card/);
	});

	it("tells the printer to stop when a print is cancelled after the bridge took the start", async () => {
		await bridge("/poll", { printers: [printerId] });
		const job = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		await commands(); // the bridge has the start
		expect((await tech.post(`/jobs/${job.id}/cancel`)).status).toBe(200);
		expect((await commands()).map((c) => c.type)).toEqual(["stop"]);
		// Not yet handed out: nothing to stop.
		const other = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		expect(other.status).toBe("assigned");
		expect((await tech.post(`/jobs/${other.id}/cancel`)).status).toBe(200);
		expect(await commands()).toEqual([]);
	});

	it("stops the printer if it turns out to be running a print that was cancelled", async () => {
		await bridge("/poll", { printers: [printerId] });
		const job = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		await env.DB.prepare(`UPDATE bridge_commands SET status = 'error'`).run(); // as if never sent
		await tech.post(`/jobs/${job.id}/cancel`);
		await bridge("/status", {
			printerId,
			jobId: job.id,
			state: "PREPARE",
			progress: 0,
			subtask: `${job.id}.3mf`,
		});
		await bridge("/status", {
			printerId,
			jobId: job.id,
			state: "RUNNING",
			progress: 1,
			subtask: `${job.id}.3mf`,
		});
		expect((await commands()).map((c) => c.type)).toEqual(["stop"]);
		expect((await getJob(alice, job.id)).status).toBe("cancelled");
	});

	it("warns once when an automatic printer's bridge goes quiet mid-print", async () => {
		const { outbound } = await import("./setup.ts");
		await env.DB.prepare(
			`UPDATE users SET telegram_chat_id = '777' WHERE email = 'technician@demo.local'`,
		).run();
		await bridge("/poll", { printers: [printerId] });
		const job = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		await bridge("/status", { printerId, jobId: job.id, state: "RUNNING", progress: 10 });
		await env.DB.prepare(`UPDATE printers SET last_seen_at = ? WHERE id = ?`)
			.bind(Date.now() - 6 * 60_000, printerId)
			.run();
		outbound.length = 0;
		await getJob(alice, job.id); // a request runs the scheduler
		await getJob(alice, job.id);
		await new Promise((r) => setTimeout(r, 80));
		const alerts = outbound.filter((o) =>
			/Lost touch with A1 #1/.test(String((o.body as any)?.caption ?? "")),
		);
		expect(alerts).toHaveLength(1);
	});
});

describe("simulated mode and the clock", () => {
	it("advances simulated prints when the scheduled tick runs", async () => {
		const job = await submitJob(alice, A1_WHITE({ seconds: 600 }), { approveWith: tech });
		await env.DB.prepare(`UPDATE jobs SET started_at = ? WHERE id = ?`)
			.bind(Date.now() - 20_000, job.id)
			.run();
		const worker = (await import("../src/worker/index.ts")).default;
		const { createExecutionContext, createScheduledController, waitOnExecutionContext } =
			await import("cloudflare:test");
		const ctx = createExecutionContext();
		await worker.scheduled(createScheduledController(), env, ctx);
		await waitOnExecutionContext(ctx);
		const row = await env.DB.prepare(`SELECT status FROM jobs WHERE id = ?`)
			.bind(job.id)
			.first<{ status: string }>();
		expect(row!.status).toBe("done");
	});

	it("keeps a job sliced for a printer model the lab doesn't have in the queue", async () => {
		const job = await submitJob(alice, make3mf({ model: "C12" }), { approveWith: tech });
		expect(job.status).toBe("queued");
	});
});
