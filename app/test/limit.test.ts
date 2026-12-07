// Integration tests for the per-student waiting limit (maxQueuedPerUser) and the per-student
// printer limit (maxPrintingPerUser): the approval path, simultaneous submits, retries,
// withdrawal freeing a waiting slot, and technicians' exemption.

import { SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
	A1_WHITE,
	type Client,
	expireSlot,
	fastForward,
	getJob,
	login,
	onlyPrinters,
	printerByName,
	printers,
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

const waiting = (c: Client) =>
	c
		.get("/jobs")
		.then((r) =>
			r.data.jobs.filter((j: { status: string }) =>
				["pending_approval", "queued", "assigned", "slot_offered"].includes(j.status),
			),
		);

describe("waiting limit across all the paths that add waiting jobs", () => {
	for (const action of ["decline", "expire"] as const) {
		it(`keeps two waiting jobs when a full queue gets a slot back (${action})`, async () => {
			await onlyPrinters(tech, ["A1 #1"], "student_self");
			const offered = await submitJob(alice, A1_WHITE(), { approveWith: tech });
			expect(offered.status).toBe("slot_offered");
			await submitJob(alice, A1_WHITE(), { approveWith: tech });
			expect((await alice.upload(A1_WHITE())).status).toBe(429);
			expect((await waiting(alice)).length).toBe(2);

			if (action === "decline") {
				expect((await alice.post(`/jobs/${offered.id}/decline-slot`)).status).toBe(200);
			} else {
				await expireSlot(offered.id);
			}
			expect((await getJob(alice, offered.id)).status).toBe("queued");
			expect((await waiting(alice)).length).toBe(2);
		});
	}

	it.each(["command", "telemetry"] as const)(
		"keeps a failed start in the same waiting queue (%s)",
		async (report) => {
			const {
				data: { token },
			} = await tech.post("/bridges", { name: "Mock bridge" });
			const bridge = (path: string, body: unknown) =>
				SELF.fetch(`https://app.test/api/bridge${path}`, {
					method: "POST",
					headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
					body: JSON.stringify(body),
				});
			expect((await bridge("/poll", { printers: [] })).status).toBe(200);
			await onlyPrinters(tech, ["A1 #1"], "auto");
			const printer = await printerByName(tech, "A1 #1");
			await bridge("/poll", { printers: [printer.id] });
			const assigned = await submitJob(alice, A1_WHITE(), { approveWith: tech });
			expect(assigned.status).toBe("assigned");
			await bridge("/status", { printerId: printer.id, jobId: assigned.id, state: "PREPARE" });
			expect((await getJob(alice, assigned.id)).status).toBe("assigned");
			await submitJob(alice, A1_WHITE(), { approveWith: tech });
			expect((await waiting(alice)).length).toBe(2);
			expect((await alice.upload(A1_WHITE())).status).toBe(429);
			await bridge("/status", { printerId: printer.id, jobId: assigned.id, state: "PAUSE" });
			expect((await getJob(alice, assigned.id)).status).toBe("assigned");
			const { commands } = (await (await bridge("/poll", { printers: [printer.id] })).json()) as {
				commands: { id: string; jobId: string }[];
			};
			const start = commands.find((command) => command.jobId === assigned.id)!;
			if (report === "command") {
				expect(
					(await bridge(`/commands/${start.id}/result`, { ok: false, error: "Mock failure" }))
						.status,
				).toBe(200);
			} else {
				expect((await bridge(`/commands/${start.id}/result`, { ok: true })).status).toBe(200);
				expect(
					(
						await bridge("/status", {
							printerId: printer.id,
							jobId: assigned.id,
							state: "FAILED",
							error: "Mock preparation failure",
						})
					).status,
				).toBe(200);
			}
			expect((await getJob(alice, assigned.id)).status).toBe("queued");
			expect((await waiting(alice)).length).toBe(2);
			expect((await alice.upload(A1_WHITE())).status).toBe(429);
			expect(await printerByName(tech, "A1 #1")).toMatchObject({
				status: "offline",
				currentJobId: null,
			});
		},
	);

	it("blocks a third submission with one queued and one pending approval", async () => {
		await setAllPrinters(tech, { offline: true });
		const draft = await alice.upload(A1_WHITE());
		expect(draft.status).toBe(200);
		expect((await submitJob(alice, A1_WHITE(), { approveWith: tech })).status).toBe("queued");
		expect((await submitJob(alice, A1_WHITE())).status).toBe("pending_approval");
		expect((await alice.post(`/jobs/${draft.data.job.id}/submit`)).status).toBe(429);
		expect((await waiting(alice)).map((job: { status: string }) => job.status).sort()).toEqual([
			"pending_approval",
			"queued",
		]);
	});

	it("blocks simultaneous submits past the limit (atomic UPDATE, no TOCTOU)", async () => {
		await setAllPrinters(tech, { offline: true });
		// Uploads succeed even past the limit (drafts aren't waiting), but concurrent
		// submits must all race through the same atomic count check.
		const uploads = await Promise.all([0, 1, 2, 3].map(() => alice.upload(A1_WHITE())));
		const ok = uploads.filter((u) => u.status === 200);
		expect(ok.length).toBe(4);
		const submits = await Promise.all(ok.map((u) => alice.post(`/jobs/${u.data.job.id}/submit`)));
		expect(submits.filter((s) => s.status === 200).length).toBe(2);
		expect(submits.filter((s) => s.status === 429).length).toBe(2);
		expect((await waiting(alice)).length).toBe(2);
	});

	it("approvals preserve waiting count and withdrawing frees a slot", async () => {
		await setAllPrinters(tech, { offline: true });
		const a = await submitJob(alice, A1_WHITE());
		const b = await submitJob(alice, A1_WHITE());
		const approvals = await Promise.all([a, b].map((job) => tech.post(`/jobs/${job.id}/approve`)));
		expect(approvals.map((r) => r.status)).toEqual([200, 200]);
		expect((await waiting(alice)).length).toBe(2);
		expect((await alice.upload(A1_WHITE())).status).toBe(429);
		expect((await alice.post(`/jobs/${b.id}/cancel`)).status).toBe(200);
		expect((await submitJob(alice, A1_WHITE())).status).toBe("pending_approval");
	});

	it("a retry can't push a student over the limit, but works once a spot frees", async () => {
		const failed = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		await tech.post(`/jobs/${failed.id}/failed`, { reason: "Warped" });
		await alice.post(`/jobs/${failed.id}/collect`);
		await setAllPrinters(tech, { offline: true });
		await submitJob(alice, A1_WHITE(), { approveWith: tech });
		await submitJob(alice, A1_WHITE(), { approveWith: tech });
		// Both slots are waiting: the retry is refused.
		const blocked = await alice.post(`/jobs/${failed.id}/requeue`);
		expect(blocked.status).toBe(429);
		expect((await getJob(alice, failed.id)).status).toBe("cancelled");
		// Withdrawing one frees a slot; the retry now goes through (no second approval needed,
		// retryNeedsApproval is off, so it re-enters the queue directly).
		const queued = (await waiting(alice)).find((j: { status: string }) => j.status === "queued");
		await alice.post(`/jobs/${queued.id}/cancel`);
		expect((await alice.post(`/jobs/${failed.id}/requeue`)).status).toBe(200);
		expect(await getJob(alice, failed.id)).toMatchObject({ status: "queued" });
	});

	it("technicians are exempt from the waiting limit everywhere", async () => {
		await setAllPrinters(tech, { offline: true });
		for (let i = 0; i < 4; i++) {
			const r = await submitJob(tech, A1_WHITE(), { approveWith: tech });
			expect(r.status).toBe("queued");
		}
		expect((await waiting(tech)).length).toBe(4);
	});
});

describe("per-student printer limit (maxPrintingPerUser)", () => {
	it("allows a second printer to run after the first print finishes", async () => {
		await onlyPrinters(tech, ["A1 #1", "A1 #2"]);
		const first = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		const second = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		expect(second.status).toBe("queued");
		await fastForward(first.id);
		expect((await getJob(alice, first.id)).status).toBe("done");
		const running = await getJob(alice, second.id);
		expect(running.status).toBe("printing");
		expect(running.printerId).not.toBe(first.printerId);
	});

	it("a held print frees the student's printer slot after the bed is cleared", async () => {
		await onlyPrinters(tech, ["A1 #1", "A1 #2"]);
		const a = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		await fastForward(a.id);
		await getJob(alice, a.id);
		const printer = await printerByName(tech, a.printerName!);
		await tech.post(`/printers/${printer.id}/clear-bed`);
		expect(await getJob(alice, a.id)).toMatchObject({ status: "held" });
		expect((await submitJob(alice, A1_WHITE(), { approveWith: tech })).status).toBe("printing");
	});

	it("enforces one printer slot when two jobs are approved concurrently", async () => {
		await onlyPrinters(tech, ["A1 #1", "A1 #2"]);
		const first = await submitJob(alice, A1_WHITE());
		const second = await submitJob(alice, A1_WHITE());
		const results = await Promise.all(
			[first, second].map((job) => tech.post(`/jobs/${job.id}/approve`)),
		);
		expect(results.map((result) => result.status)).toEqual([200, 200]);
		expect((await printers(tech)).filter((printer) => printer.status === "printing")).toHaveLength(
			1,
		);
		expect(await waiting(alice)).toHaveLength(1);
	});

	it("releases a reserved waiting slot when a technician starts the job", async () => {
		await onlyPrinters(tech, ["A1 #1", "A1 #2"], "tech_manual");
		const first = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		const second = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		expect(first.status).toBe("assigned");
		expect(second.status).toBe("queued");
		expect((await alice.upload(A1_WHITE())).status).toBe(429);
		expect((await tech.post(`/jobs/${first.id}/started`)).status).toBe(200);
		expect((await getJob(alice, first.id)).status).toBe("printing");
		expect((await getJob(alice, second.id)).status).toBe("queued");
		expect((await submitJob(alice, A1_WHITE())).status).toBe("pending_approval");
	});

	it("a printer awaiting collection never receives a second job", async () => {
		await onlyPrinters(tech, ["A1 #1"]);
		const a = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		await fastForward(a.id);
		await getJob(alice, a.id);
		const p = await printerByName(tech, "A1 #1");
		expect(p.status).toBe("awaiting_clear");
		// bob's job must not be dispatched onto the awaiting printer.
		const b = await submitJob(bob, A1_WHITE(), { approveWith: tech });
		expect(b.status).toBe("queued");
		expect((await printerByName(tech, "A1 #1")).currentJobId).toBe(a.id);
		expect((await tech.post(`/jobs/${a.id}/collect`)).status).toBe(200);
		expect((await getJob(bob, b.id)).status).toBe("printing");
	});
});
