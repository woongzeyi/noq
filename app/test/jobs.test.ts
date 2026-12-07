// Integration tests for the job lifecycle through the API (docs/PROJECT.md 5.1, 5.5 to 5.7):
// upload, submit, approve or reject, print, collect, filament, limits, failures and re-queue, ordering.

import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
	A1_WHITE,
	MINI_BLACK,
	type Client,
	client,
	fastForward,
	getJob,
	login,
	make3mf,
	onlyPrinters,
	printerByName,
	resetDemo,
	setAllPrinters,
	submitJob,
} from "./helpers.ts";

let tech: Client, alice: Client, bob: Client;

beforeEach(async () => {
	tech = await login("technician");
	await resetDemo(tech, { maxQueuedPerUser: 2, maxPrintingPerUser: 1 });
	alice = await login("student");
	bob = await login("student2");
});

describe("upload", () => {
	it("shows students the pre-print check written for them, and technicians theirs", async () => {
		// The upload answers at once with the rule check; ILMU's version follows in the background.
		const up = await alice.upload(A1_WHITE());
		expect(up.data.job.ai).toMatchObject({ source: "rules", pending: true });
		let later = up.data.job.ai;
		for (let i = 0; i < 50 && later.pending; i++) {
			await new Promise((r) => setTimeout(r, 20));
			later = (await alice.get(`/jobs/${up.data.job.id}`)).data.job.ai;
		}
		expect(later).toEqual({
			source: "ilmu",
			summary: "Your print looks good.",
			warnings: ["Tip for you."],
		});
		const job = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		expect((await alice.get(`/jobs/${job.id}`)).data.job.ai.summary).toBe("Your print looks good.");
		const techView = (await tech.get(`/jobs/${job.id}`)).data.job.ai;
		expect(techView).toEqual({
			source: "ilmu",
			summary: "Looks fine to print.",
			warnings: ["Model warning."],
		});
		// Students see other people's jobs on printers, but never the technician's notes.
		const printing = (await alice.get("/printers")).data.printers.find(
			(p: { currentJobId: string | null }) => p.currentJobId === job.id,
		);
		expect(printing.currentJob.ai.summary).toBe("Your print looks good.");
	});

	it("parses the file, stores the preview and runs the pre-print check; drafts stay private", async () => {
		const up = await alice.upload(
			A1_WHITE({ seconds: 4500, grams: 18.4, object: "Phone stand" }),
			"phone.gcode.3mf",
		);
		expect(up.status).toBe(200);
		expect(up.data.job).toMatchObject({
			status: "draft",
			title: "Phone stand",
			estSeconds: 4500,
			estGrams: 18.4,
			material: "PLA",
			printerModel: "A1",
			hasPreview: true,
			ai: { source: "rules", pending: true },
		});
		const id = up.data.job.id;
		const preview = await alice.raw(`/api/jobs/${id}/preview`);
		expect(preview.status).toBe(200);
		expect(preview.headers.get("content-type")).toBe("image/png");
		expect((await alice.get("/jobs")).data.jobs).toEqual([]);
	});

	it("turns away files that aren't sliced .3mf files", async () => {
		expect((await alice.upload(make3mf({ sliced: false }))).status).toBe(422);
		expect((await alice.upload(new TextEncoder().encode("not a zip"))).status).toBe(400);
		expect((await alice.upload(A1_WHITE(), "model.stl")).status).toBe(400);
	});

	it("needs a signed-in user who has confirmed their name", async () => {
		expect((await client().upload(A1_WHITE())).status).toBe(401);
		const fresh = client();
		await fresh.post("/auth/demo", { as: "student" });
		await env.DB.prepare(`UPDATE users SET name_set = 0 WHERE email = 'student@demo.local'`).run();
		expect((await fresh.upload(A1_WHITE())).status).toBe(403);
	});
});

describe("approval", () => {
	it("goes to the technician, who approves it; it starts on a free matching printer", async () => {
		const job = await submitJob(alice, A1_WHITE(), { title: "My stand" });
		expect(job.status).toBe("pending_approval");
		expect((await alice.post(`/jobs/${job.id}/submit`)).status).toBe(409);
		const pending = (await tech.get("/jobs?scope=all&status=pending_approval")).data.jobs;
		expect(pending.map((j: { id: string }) => j.id)).toEqual([job.id]);

		expect((await alice.post(`/jobs/${job.id}/approve`)).status).toBe(403);
		expect((await tech.post(`/jobs/${job.id}/approve`)).status).toBe(200);
		expect((await tech.post(`/jobs/${job.id}/approve`)).status).toBe(409);
		const after = await getJob(alice, job.id);
		expect(after.status).toBe("printing");
		expect(after.printerName).toMatch(/^A1 #/);
	});

	it("can be rejected with a reason, which the student sees with the technician's name", async () => {
		const job = await submitJob(alice, A1_WHITE());
		expect((await tech.post(`/jobs/${job.id}/reject`, { reason: "Too big" })).status).toBe(200);
		expect(await getJob(alice, job.id)).toMatchObject({
			status: "rejected",
			rejectReason: "Too big",
			rejectedBy: "Demo Technician",
		});
	});

	it("keeps other students out of a job, its preview and its file", async () => {
		const job = await submitJob(alice, A1_WHITE());
		expect((await bob.get(`/jobs/${job.id}`)).status).toBe(404);
		expect((await bob.raw(`/api/jobs/${job.id}/preview`)).status).toBe(404);
		expect((await bob.raw(`/api/jobs/${job.id}/file`)).status).toBe(404);
		expect((await bob.post(`/jobs/${job.id}/cancel`)).status).toBe(404);
		expect((await tech.raw(`/api/jobs/${job.id}/file`)).status).toBe(200);
	});
});

describe("printing, collection and filament", () => {
	it("lets a technician cancel a print at any stage", async () => {
		// Printing (simulated): the student can't stop it, the technician can.
		const running = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		await fastForward(running.id, 0.5);
		expect((await getJob(alice, running.id)).status).toBe("printing");
		expect((await alice.post(`/jobs/${running.id}/cancel`)).status).toBe(403);
		expect((await tech.post(`/jobs/${running.id}/cancel`, { reason: "Spaghetti" })).status).toBe(
			200,
		);
		const stopped = await getJob(alice, running.id);
		expect(stopped).toMatchObject({ status: "cancelled", failureReason: "Spaghetti" });
		expect(stopped.gramsUsed).toBeGreaterThan(0);
		// The part is still on the plate, so the printer waits for it to be cleared.
		const p = await printerByName(tech, stopped.printerName!);
		expect(p.status).toBe("awaiting_clear");
		await tech.post(`/printers/${p.id}/clear-bed`);

		// Finished, then called off: the student can't, the technician can.
		const done = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		await fastForward(done.id);
		expect((await getJob(alice, done.id)).status).toBe("done");
		expect((await alice.post(`/jobs/${done.id}/cancel`)).status).toBe(403);
		expect((await tech.post(`/jobs/${done.id}/cancel`)).status).toBe(200);
		expect((await getJob(alice, done.id)).status).toBe("cancelled");
		expect((await printerByName(tech, done.printerName!)).status).toBe("awaiting_clear");
		await tech.post(`/printers/${(await printerByName(tech, done.printerName!)).id}/clear-bed`);

		// Waiting at the lab.
		const held = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		await fastForward(held.id);
		await getJob(alice, held.id);
		await tech.post(`/jobs/${held.id}/collect`);
		expect((await getJob(alice, held.id)).status).toBe("held");
		expect((await tech.post(`/jobs/${held.id}/cancel`)).status).toBe(200);
		expect((await getJob(alice, held.id)).status).toBe("cancelled");
		expect((await tech.post(`/jobs/${held.id}/cancel`)).status).toBe(409);
	});

	it("holds a print a technician takes off the plate, emails the student, and hands it over later", async () => {
		const job = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		await fastForward(job.id);
		expect((await getJob(alice, job.id)).status).toBe("done");
		expect((await bob.post(`/jobs/${job.id}/collect`)).status).not.toBe(200);

		expect((await tech.post(`/jobs/${job.id}/collect`)).status).toBe(200);
		const held = await getJob(alice, job.id);
		expect(held.status).toBe("held");
		expect(held.collectedAt).toBeNull();
		expect((await printerByName(tech, job.printerName!)).status).toBe("idle");
		// Only a technician can hand it over; another student can't collect it.
		expect((await alice.post(`/jobs/${job.id}/handover`)).status).toBe(403);
		expect((await bob.post(`/jobs/${job.id}/collect`)).status).not.toBe(200);
		expect((await tech.post(`/jobs/${job.id}/handover`)).status).toBe(200);
		expect((await getJob(alice, job.id)).status).toBe("collected");
		expect((await tech.post(`/jobs/${job.id}/handover`)).status).toBe(409);
	});

	it("lets the student mark a print waiting at the lab as collected, if they found it themselves", async () => {
		const job = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		await fastForward(job.id);
		await getJob(alice, job.id);
		await tech.post(`/jobs/${job.id}/collect`);
		expect((await getJob(alice, job.id)).status).toBe("held");
		expect((await alice.post(`/jobs/${job.id}/collect`)).status).toBe(200);
		expect((await getJob(alice, job.id)).status).toBe("collected");
		const events = (await alice.get(`/jobs/${job.id}`)).data.events.map(
			(e: { message: string }) => e.message,
		);
		expect(events.at(-1)).toBe("Picked up by the student.");
		expect((await tech.post(`/jobs/${job.id}/handover`)).status).toBe(409);
	});

	it("collects at once when the technician hands the print straight to the student", async () => {
		const job = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		await fastForward(job.id);
		await getJob(alice, job.id);
		expect((await tech.post(`/jobs/${job.id}/collect`, { handedOver: true })).status).toBe(200);
		expect((await getJob(alice, job.id)).status).toBe("collected");
	});

	it("deducts the estimated grams when a print finishes, then waits for the plate to be cleared", async () => {
		const job = await submitJob(alice, A1_WHITE({ grams: 25 }), { approveWith: tech });
		const before = (await printerByName(tech, job.printerName!)).spool!.remainingGrams;

		await fastForward(job.id);
		const done = await getJob(alice, job.id);
		expect(done).toMatchObject({ status: "done", gramsUsed: 25, progress: 1 });
		const printer = await printerByName(tech, job.printerName!);
		expect(printer.spool!.remainingGrams).toBeCloseTo(before - 25);
		expect(printer).toMatchObject({ status: "awaiting_clear", bedClear: false });

		expect((await bob.post(`/jobs/${job.id}/collect`)).status).toBe(403);
		expect((await alice.post(`/jobs/${job.id}/collect`)).status).toBe(200);
		expect((await getJob(alice, job.id)).status).toBe("collected");
		expect(await printerByName(tech, job.printerName!)).toMatchObject({
			status: "idle",
			bedClear: true,
		});
		expect((await alice.post(`/jobs/${job.id}/collect`)).status).toBe(409);
	});

	it("records each print in the usage history and the CSV export", async () => {
		const job = await submitJob(alice, A1_WHITE({ grams: 12 }), {
			approveWith: tech,
			title: "Bracket",
		});
		await fastForward(job.id);
		await getJob(alice, job.id);
		const stats = (await tech.get("/stats")).data.stats;
		expect(stats.recent[0]).toMatchObject({
			title: "Bracket",
			ownerName: "Demo Student",
			grams: 12,
			outcome: "done",
		});
		expect(
			stats.perUser30d.find((u: { name: string }) => u.name === "Demo Student").grams,
		).toBeGreaterThanOrEqual(12);
		const csv = await (await tech.raw("/api/usage.csv")).text();
		expect(csv.split("\n")[0]).toBe(
			"date,student,email,print,printer,material,colour,grams,print_minutes,outcome",
		);
		expect(csv).toContain('"Bracket"');
		expect((await alice.raw("/api/usage.csv")).status).toBe(403);
	});

	it("lets the technician clear the plate from the printer card", async () => {
		const job = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		await fastForward(job.id);
		await getJob(alice, job.id);
		const printer = await printerByName(tech, job.printerName!);
		expect((await tech.post(`/printers/${printer.id}/clear-bed`)).status).toBe(200);
		// The printer is free, but the print waits at the lab until it's handed to the student.
		expect((await getJob(alice, job.id)).status).toBe("held");
		expect((await printerByName(tech, job.printerName!)).status).toBe("idle");
		expect((await tech.post(`/jobs/${job.id}/handover`)).status).toBe(200);
		expect((await getJob(alice, job.id)).status).toBe("collected");
	});

	it("warns technicians on Telegram when a spool drops below its warning level", async () => {
		await env.DB.prepare(
			`UPDATE users SET telegram_chat_id = '777' WHERE email = 'technician@demo.local'`,
		).run();
		await onlyPrinters(tech, ["A1 mini #1"]); // black PLA, 230 g left, warning at 100 g
		const job = await submitJob(alice, MINI_BLACK({ grams: 150 }), { approveWith: tech });
		const { outbound } = await import("./setup.ts");
		outbound.length = 0;
		await fastForward(job.id);
		await getJob(alice, job.id);
		await expect
			.poll(() => outbound.map((o) => (o.body as { text?: string } | null)?.text ?? ""))
			.toContainEqual(expect.stringContaining("Low filament: Black PLA has 80 g left"));
		await env.DB.prepare(`UPDATE users SET telegram_chat_id = NULL`).run();
	});
});

describe("limits and queue order", () => {
	it("limits how many prints a student can have waiting", async () => {
		await submitJob(alice, A1_WHITE());
		await submitJob(alice, A1_WHITE());
		// The third is refused at upload, before the file is stored.
		const third = await alice.upload(A1_WHITE());
		expect(third.status).toBe(429);
		expect(third.data.error).toMatch(/limit is 2/);
	});

	it("doesn't count unsubmitted uploads towards the limit of waiting prints", async () => {
		// The limit is 2 waiting prints. Uploads that were never submitted don't use it up.
		for (let i = 0; i < 3; i++) expect((await alice.upload(A1_WHITE())).status).toBe(200);
		await submitJob(alice, A1_WHITE());
		await submitJob(alice, A1_WHITE());
		// Two waiting: a further upload is refused up front, since it couldn't be submitted.
		const refused = await alice.upload(A1_WHITE());
		expect(refused.status).toBe(429);
		expect(refused.data.error).toMatch(/^You already have 2 prints waiting\./);
	});

	it("caps uploads at 20 an hour per student", async () => {
		const first = (await alice.upload(A1_WHITE())).data.job.id;
		// 19 more uploads in the last hour, copied from the first.
		await env.DB.prepare(
			`INSERT INTO jobs (id, user_id, title, filename, file_key, preview_key, size_bytes, plate_index, est_seconds,
			   est_grams, material, color_hex, printer_model, filaments, ai, status, created_at, updated_at)
			 SELECT 'old_' || n.value, user_id, title, filename, file_key, preview_key, size_bytes, plate_index, est_seconds,
			   est_grams, material, color_hex, printer_model, filaments, ai, status, created_at, updated_at
			 FROM jobs, json_each('[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19]') AS n WHERE jobs.id = ?`,
		)
			.bind(first)
			.run();
		const capped = await alice.upload(A1_WHITE());
		expect(capped.status).toBe(429);
		expect(capped.data.error).toMatch(/uploaded 20 files in the last hour/);
		await env.DB.prepare(
			`UPDATE jobs SET created_at = created_at - 3600000 WHERE id LIKE 'old_%'`,
		).run();
		expect((await alice.upload(A1_WHITE())).status).toBe(200);
	});

	it("won't let a retry push a student over the limit", async () => {
		const failed = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		await tech.post(`/jobs/${failed.id}/failed`, { reason: "Warped" });
		await alice.post(`/jobs/${failed.id}/collect`);
		await setAllPrinters(tech, { offline: true });
		await submitJob(alice, A1_WHITE(), { approveWith: tech });
		await submitJob(alice, A1_WHITE(), { approveWith: tech });
		const retry = await alice.post(`/jobs/${failed.id}/requeue`);
		expect(retry.status).toBe(429);
		expect((await getJob(alice, failed.id)).status).toBe("cancelled");
	});

	it("limits how many prints a student can have on printers at once", async () => {
		const a = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		const b = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		expect(a.status).toBe("printing");
		expect(b).toMatchObject({ status: "queued", queuePosition: 1 });
		// Another student isn't held back by Alice's limit.
		expect((await submitJob(bob, A1_WHITE(), { approveWith: tech })).status).toBe("printing");
		await fastForward(a.id);
		await getJob(alice, a.id);
		await alice.post(`/jobs/${a.id}/collect`);
		expect((await getJob(alice, b.id)).status).toBe("printing");
	});

	it("serves the queue first come, first served, and lets the technician reorder it", async () => {
		await setAllPrinters(tech, { offline: true });
		const first = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		const second = await submitJob(bob, A1_WHITE(), { approveWith: tech });
		const order = async () =>
			(await tech.get("/jobs?scope=all&status=queued")).data.jobs.map((j: { id: string }) => j.id);
		expect(await order()).toEqual([first.id, second.id]);

		await tech.post(`/jobs/${second.id}/priority`, { action: "top" });
		expect(await order()).toEqual([second.id, first.id]);
		await tech.post(`/jobs/${second.id}/priority`, { action: "down" });
		expect(await order()).toEqual([first.id, second.id]);
		await tech.post(`/jobs/${second.id}/priority`, { action: "up" });
		expect(await order()).toEqual([second.id, first.id]);
		expect((await alice.post(`/jobs/${first.id}/priority`, { action: "top" })).status).toBe(403);

		// Top can be undone, back to the job's own spot.
		await tech.post(`/jobs/${first.id}/priority`, { action: "top" });
		expect(await order()).toEqual([first.id, second.id]);
		expect((await getJob(tech, first.id)).wasBoosted).toBe(true);
		expect((await tech.post(`/jobs/${first.id}/priority`, { action: "undo_top" })).status).toBe(
			200,
		);
		expect(await order()).toEqual([second.id, first.id]);
		expect((await getJob(tech, first.id)).wasBoosted).toBe(false);
		expect((await tech.post(`/jobs/${first.id}/priority`, { action: "undo_top" })).status).toBe(
			409,
		);

		// The job at the front gets the first free printer.
		await onlyPrinters(tech, ["A1 #1"]);
		expect((await getJob(tech, second.id)).status).toBe("printing");
		expect((await getJob(tech, first.id)).status).toBe("queued");
	});

	it("lets a student withdraw a print that hasn't started, but not one that's printing", async () => {
		const waiting = await submitJob(alice, A1_WHITE());
		expect((await alice.post(`/jobs/${waiting.id}/cancel`)).status).toBe(200);
		expect((await getJob(alice, waiting.id)).status).toBe("cancelled");

		const printing = await submitJob(bob, A1_WHITE(), { approveWith: tech });
		expect((await bob.post(`/jobs/${printing.id}/cancel`)).status).toBe(403);
	});
});

describe("failures and re-queue", () => {
	it("charges filament for the part that printed when the technician stops a print", async () => {
		const job = await submitJob(alice, A1_WHITE({ grams: 40 }), { approveWith: tech });
		await fastForward(job.id, 0.5);
		await getJob(alice, job.id); // tick: progress about 50%
		expect((await tech.post(`/jobs/${job.id}/failed`, { reason: "Spaghetti" })).status).toBe(200);
		const stopped = await getJob(alice, job.id);
		expect(stopped.status).toBe("cancelled");
		expect(stopped.failureReason).toBe("Spaghetti");
		expect(stopped.gramsUsed).toBeGreaterThan(15);
		expect(stopped.gramsUsed).toBeLessThan(25);
	});

	it("re-queues a failed print without a second approval, once the plate is cleared", async () => {
		const job = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		await tech.post(`/jobs/${job.id}/failed`, { reason: "Warped" });
		const blocked = await alice.post(`/jobs/${job.id}/requeue`);
		expect(blocked.status).toBe(409);
		expect(blocked.data.error).toMatch(/Clear the failed print off the plate/);
		expect((await alice.post(`/jobs/${job.id}/collect`)).status).toBe(200);
		expect((await alice.post(`/jobs/${job.id}/requeue`)).status).toBe(200);
		const again = await getJob(alice, job.id);
		expect(again.status).toBe("printing");
		expect(again.attempts).toBe(2);
	});

	it("sends a retry back for approval when the lab asks for that", async () => {
		await tech.put("/settings", { retryNeedsApproval: true });
		await env.DB.prepare(
			`UPDATE users SET telegram_chat_id = '777' WHERE email = 'technician@demo.local'`,
		).run();
		const job = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		await tech.post(`/jobs/${job.id}/failed`, { reason: "Warped" });
		await alice.post(`/jobs/${job.id}/collect`);
		const { outbound } = await import("./setup.ts");
		outbound.length = 0;
		expect((await alice.post(`/jobs/${job.id}/requeue`)).status).toBe(200);
		expect((await getJob(alice, job.id)).status).toBe("pending_approval");
		expect(outbound.some((o) => o.url.endsWith("/sendPhoto"))).toBe(true);
		expect((await tech.post(`/jobs/${job.id}/approve`)).status).toBe(200);
		expect((await getJob(alice, job.id)).status).toBe("printing");
	});

	it("doesn't tell technicians about alert types they switched off", async () => {
		await env.DB.prepare(
			`UPDATE users SET telegram_chat_id = '777' WHERE email = 'technician@demo.local'`,
		).run();
		const { outbound } = await import("./setup.ts");
		// New messages only: an existing message about the print may still be edited to match.
		const readyAlerts = () =>
			outbound.filter(
				(o) =>
					/\/send(Photo|Message)$/.test(o.url) &&
					/Ready to collect/.test(String((o.body as any)?.caption ?? (o.body as any)?.text)),
			);
		const first = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		outbound.length = 0;
		await fastForward(first.id);
		expect((await getJob(alice, first.id)).status).toBe("done");
		await new Promise((r) => setTimeout(r, 50));
		expect(readyAlerts()).toHaveLength(1);

		await tech.put("/settings", { techAlerts: { done: false } });
		const second = await submitJob(bob, A1_WHITE(), { approveWith: tech });
		outbound.length = 0;
		await fastForward(second.id);
		expect((await getJob(bob, second.id)).status).toBe("done");
		await new Promise((r) => setTimeout(r, 50));
		expect(readyAlerts()).toHaveLength(0);
	});

	it("doesn't re-queue a print that was never approved", async () => {
		const job = await submitJob(alice, A1_WHITE());
		await alice.post(`/jobs/${job.id}/cancel`);
		expect((await alice.post(`/jobs/${job.id}/requeue`)).status).toBe(409);
	});
});
