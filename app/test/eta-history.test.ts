// The plate-clearing wait the estimates learn from the lab's history (src/worker/eta.ts, estimateTimes).

import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
	A1_WHITE,
	type Client,
	fastForward,
	getJob,
	login,
	resetDemo,
	submitJob,
} from "./helpers.ts";

let tech: Client, alice: Client;

beforeEach(async () => {
	tech = await login("technician");
	await resetDemo(tech, { maxQueuedPerUser: 10, maxPrintingPerUser: 5 });
	alice = await login("student");
});

const clearMinutes = async () => (await tech.get("/printers")).data.plateClearMinutes as number;

describe("learning how long plates wait to be cleared", () => {
	it("ignores cancelled prints, which are cleared the moment they stop", async () => {
		for (let i = 0; i < 3; i++) {
			const job = await submitJob(alice, A1_WHITE(), { approveWith: tech });
			expect(job.status).toBe("printing");
			expect((await tech.post(`/jobs/${job.id}/cancel`, { reason: "Test" })).status).toBe(200);
			expect((await tech.post(`/printers/${job.printerId}/clear-bed`)).status).toBe(200);
		}
		expect(await clearMinutes()).toBe(15); // still the default: no real clearings yet
	});

	it("uses how long finished prints waited before being collected", async () => {
		for (let i = 0; i < 3; i++) {
			const job = await submitJob(alice, A1_WHITE(), { approveWith: tech });
			await fastForward(job.id);
			expect((await getJob(alice, job.id)).status).toBe("done");
			// It finished 6 minutes ago and is collected now.
			await env.DB.prepare(`UPDATE jobs SET finished_at = finished_at - 360000 WHERE id = ?`)
				.bind(job.id)
				.run();
			expect((await alice.post(`/jobs/${job.id}/collect`)).status).toBe(200);
		}
		expect(await clearMinutes()).toBe(6);
	});
});
