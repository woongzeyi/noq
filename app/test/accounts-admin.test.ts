// Integration tests for accounts (magic link, demo logins, roles), the technician's settings, printers
// and spools, and the Telegram bot webhook (docs/DESIGN.md sections 7 and 8).

import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
	A1_WHITE,
	type Client,
	client,
	fastForward,
	getJob,
	login,
	loginByEmail,
	onlyPrinters,
	printerByName,
	resetDemo,
	spools,
	submitJob,
} from "./helpers.ts";
import { ensureTelegramWebhook, resetWebhookCache } from "../src/worker/telegram-webhook.ts";
import { outbound } from "./setup.ts";

let tech: Client;

beforeEach(async () => {
	tech = await login("technician");
	await resetDemo(tech);
});

describe("accounts", () => {
	it("signs a new user in with an emailed link that works once", async () => {
		const anon = client();
		await anon.post("/auth/request", { email: "Carol@Student.Monash.edu " });
		const mail = outbound.find((o) => (o.body as any)?.subject === "Your sign-in link")!;
		expect((mail.body as any).to).toEqual(["carol@student.monash.edu"]);
		const link = new URL(
			/https?:\/\/\S+\/api\/auth\/verify\?token=[\w%-]+/.exec((mail.body as any).text)![0],
		);

		const first = await anon.raw(link.pathname + link.search);
		expect(first.status).toBe(302);
		expect(first.headers.get("location")).toBe("/");
		const me = (await anon.get("/me")).data.user;
		expect(me).toMatchObject({
			email: "carol@student.monash.edu",
			role: "student",
			nameSet: false,
			name: "Carol",
		});

		const again = await client().raw(link.pathname + link.search);
		expect(again.headers.get("location")).toBe("/login?error=expired");
	});

	it("rejects a link that has expired", async () => {
		const anon = client();
		await anon.post("/auth/request", { email: "dave@student.monash.edu" });
		await env.DB.prepare(
			`UPDATE login_tokens SET expires_at = 1 WHERE email = 'dave@student.monash.edu'`,
		).run();
		const mail = outbound.find((o) => (o.body as any)?.to?.[0] === "dave@student.monash.edu")!;
		const link = new URL(
			/https?:\/\/\S+\/api\/auth\/verify\?token=[\w%-]+/.exec((mail.body as any).text)![0],
		);
		expect((await anon.raw(link.pathname + link.search)).headers.get("location")).toBe(
			"/login?error=expired",
		);
	});

	it("refuses an email address that isn't one", async () => {
		expect((await client().post("/auth/request", { email: "not-an-email" })).status).toBe(400);
	});

	it("only lets Monash addresses sign in", async () => {
		const outside = await client().post("/auth/request", { email: "someone@gmail.com" });
		expect(outside.status).toBe(400);
		expect(outside.data.error).toMatch(/@student\.monash\.edu or @monash\.edu/);
		expect(
			(await client().post("/auth/request", { email: "x@sub.student.monash.edu" })).status,
		).toBe(400);
		expect((await client().post("/auth/request", { email: "lecturer@monash.edu" })).status).toBe(
			200,
		);
		expect(outbound.some((o) => (o.body as any)?.to?.[0] === "someone@gmail.com")).toBe(false);
	});

	it("shuts out an old session for an address outside Monash", async () => {
		const c = await loginByEmail("grace@student.monash.edu", outbound);
		await env.DB.prepare(
			`UPDATE users SET email = 'grace@gmail.com' WHERE email = 'grace@student.monash.edu'`,
		).run();
		expect((await c.get("/me")).data.user).toBeNull();
	});

	it("asks for a name on first sign-in and blocks job actions until it's confirmed", async () => {
		const erin = client();
		await erin.post("/auth/request", { email: "erin@student.monash.edu" });
		const mail = outbound.find((o) => (o.body as any)?.to?.[0] === "erin@student.monash.edu")!;
		const link = new URL(
			/https?:\/\/\S+\/api\/auth\/verify\?token=[\w%-]+/.exec((mail.body as any).text)![0],
		);
		await erin.raw(link.pathname + link.search);
		expect((await erin.get("/jobs")).status).toBe(403);
		expect((await erin.patch("/me", { name: "  " })).status).toBe(400);
		expect((await erin.patch("/me", { name: "Erin Tan" })).status).toBe(200);
		expect((await erin.get("/me")).data.user).toMatchObject({ name: "Erin Tan", nameSet: true });
		expect((await erin.get("/jobs")).status).toBe(200);
	});

	it("signs out", async () => {
		const c = await login("student");
		expect((await c.post("/auth/logout")).status).toBe(200);
		expect((await c.get("/me")).data.user).toBeNull();
	});

	it("keeps technician pages and actions to technicians", async () => {
		const student = await login("student");
		for (const [method, path] of [
			["GET", "/settings"],
			["GET", "/spools"],
			["GET", "/stats"],
			["GET", "/bridges"],
			["POST", "/printers"],
			["POST", "/demo/reset"],
			["POST", "/telegram/link"],
		] as const) {
			const r = method === "GET" ? await student.get(path) : await student.post(path, {});
			expect(r.status, `${method} ${path}`).toBe(403);
		}
		// Students can still see printer availability.
		expect((await student.get("/printers")).status).toBe(200);
	});
});

describe("technician settings, printers and spools", () => {
	it("switches every printer at once; a busy printer switches after its print", async () => {
		const student = await login("student");
		const busy = await submitJob(student, A1_WHITE(), { approveWith: tech });
		expect(busy.status).toBe("printing");
		const r = await tech.post("/printers/mode", { mode: "tech_manual" });
		expect(r.data).toEqual({ ok: true, waiting: 1 });
		const list: {
			name: string;
			mode: string;
			pendingMode: string | null;
			currentJobId: string | null;
		}[] = (await tech.get("/printers")).data.printers;
		for (const p of list) {
			if (p.currentJobId === busy.id)
				expect(p).toMatchObject({ mode: "simulated", pendingMode: "tech_manual" });
			else expect(p).toMatchObject({ mode: "tech_manual", pendingMode: null });
		}
		const busyPrinter = list.find((p) => p.currentJobId === busy.id)!;
		await tech.post(`/jobs/${busy.id}/failed`, { reason: "Stopped for the test" });
		expect(await printerByName(tech, busyPrinter.name)).toMatchObject({
			mode: "tech_manual",
			pendingMode: null,
		});
	});

	it("greys out Automatic until a bridge laptop has connected", async () => {
		await env.DB.prepare(`DELETE FROM bridges`).run();
		expect((await tech.get("/printers")).data.automaticReady).toBe(false);
		const p = await printerByName(tech, "A1 #1");
		expect((await tech.patch(`/printers/${p.id}`, { mode: "auto" })).status).toBe(409);
		expect((await tech.post("/printers/mode", { mode: "auto" })).status).toBe(409);
		expect((await tech.post("/printers", { name: "New", model: "A1", mode: "auto" })).status).toBe(
			409,
		);

		const { token } = (await tech.post("/bridges", { name: "Lab laptop" })).data;
		expect((await tech.get("/printers")).data.automaticReady).toBe(false); // added, never connected
		await SELF.fetch("https://app.test/api/bridge/poll", {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ printers: [] }),
		});
		expect((await tech.get("/printers")).data.automaticReady).toBe(true);
		expect((await tech.patch(`/printers/${p.id}`, { mode: "auto" })).status).toBe(200);
	});

	it("saves the new toggles and keeps alert types it wasn't sent", async () => {
		const r = await tech.put("/settings", {
			aiCheck: false,
			retryNeedsApproval: true,
			techAlerts: { done: false, bogus: true },
		});
		expect(r.data.settings).toMatchObject({
			aiCheck: false,
			retryNeedsApproval: true,
			techAlerts: { manualStart: true, done: false, failed: true, lowFilament: true },
		});
		expect(r.data.settings.techAlerts).not.toHaveProperty("bogus");
	});

	it("saves settings within sensible limits", async () => {
		const r = await tech.put("/settings", {
			maxQueuedPerUser: 99,
			maxPrintingPerUser: 0,
			slotWindowMinutes: 1,
			simSpeed: 5000,
		});
		expect(r.data.settings).toMatchObject({
			maxQueuedPerUser: 20,
			maxPrintingPerUser: 1,
			slotWindowMinutes: 5,
			simSpeed: 600,
		});
		expect(
			(
				await tech.put("/settings", {
					openingHours: { enabled: true, open: "8am", close: "18:00" },
				})
			).status,
		).toBe(400);
		expect((await tech.get("/settings")).data.settings.maxQueuedPerUser).toBe(20);
	});

	it("adds, renames, takes offline and removes printers", async () => {
		const created = await tech.post("/printers", {
			name: "A1 #3",
			model: "A1",
			mode: "tech_manual",
		});
		expect(created.status).toBe(200);
		const id = created.data.id;
		expect(await printerByName(tech, "A1 #3")).toMatchObject({
			mode: "tech_manual",
			status: "idle",
		});
		expect((await tech.patch(`/printers/${id}`, { name: "A1 three", offline: true })).status).toBe(
			200,
		);
		expect(await printerByName(tech, "A1 three")).toMatchObject({ status: "offline" });
		expect((await tech.patch(`/printers/${id}`, { mode: "warp_drive" })).status).toBe(400);
		expect((await tech.del(`/printers/${id}`)).status).toBe(200);
		expect((await tech.post("/printers", { name: "", model: "A1" })).status).toBe(400);
	});

	it("won't remove a printer that has a job on it", async () => {
		const job = await submitJob(await login("student"), A1_WHITE(), { approveWith: tech });
		const p = await printerByName(tech, job.printerName!);
		expect((await tech.del(`/printers/${p.id}`)).status).toBe(409);
		expect((await tech.post(`/printers/${p.id}/spool`, { spoolId: null })).status).toBe(409);
	});

	it("adds spools, corrects their weight, swaps them and archives them", async () => {
		const add = await tech.post("/spools", {
			material: "petg",
			colorHex: "#00FF00",
			colorName: "Green",
			grams: 1000,
		});
		expect(add.status).toBe(200);
		const green = (await spools(tech)).find((s) => s.id === add.data.id)!;
		expect(green).toMatchObject({ material: "PETG", remainingGrams: 1000, printerId: null });

		await tech.patch(`/spools/${green.id}`, { remainingGrams: 870, lowThresholdGrams: 150 });
		expect((await spools(tech)).find((s) => s.id === green.id)).toMatchObject({
			remainingGrams: 870,
			lowThresholdGrams: 150,
		});

		const mini = await printerByName(tech, "A1 mini #1");
		await tech.post(`/printers/${mini.id}/spool`, { spoolId: green.id });
		expect((await printerByName(tech, "A1 mini #1")).spool!.id).toBe(green.id);
		expect((await spools(tech)).filter((s) => s.printerId === mini.id)).toHaveLength(1);

		await tech.patch(`/spools/${green.id}`, { archived: true });
		expect((await spools(tech)).some((s) => s.id === green.id)).toBe(false);
		expect((await printerByName(tech, "A1 mini #1")).spool).toBeNull();
		expect(
			(await tech.post("/spools", { material: "PLA", colorName: "Blue", grams: 0 })).status,
		).toBe(400);
	});

	it("won't archive a spool that's printing", async () => {
		const job = await submitJob(await login("student"), A1_WHITE(), { approveWith: tech });
		const p = await printerByName(tech, job.printerName!);
		expect((await tech.patch(`/spools/${p.spool!.id}`, { archived: true })).status).toBe(409);
	});

	it("resets the demo to its seeded printers and spools", async () => {
		await submitJob(await login("student"), A1_WHITE(), { approveWith: tech });
		await resetDemo(tech);
		expect((await tech.get("/jobs?scope=all")).data.jobs).toEqual([]);
		expect(
			(await tech.get("/printers")).data.printers.map((p: { name: string }) => p.name),
		).toEqual(["A1 #1", "A1 #2", "A1 mini #1"]);
	});
});

describe("Telegram bot", () => {
	const webhook = (update: unknown, secret = "webhook-secret") =>
		SELF.fetch("https://app.test/api/telegram/webhook", {
			method: "POST",
			headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": secret },
			body: JSON.stringify(update),
		});
	const sent = (method: string) =>
		outbound.filter((o) => o.url.endsWith(`/${method}`)).map((o) => o.body as any);

	beforeEach(async () => {
		await env.DB.prepare(`UPDATE users SET telegram_chat_id = NULL`).run();
	});

	it("lets a technician start and finish a technician-prints job from Telegram", async () => {
		await env.DB.prepare(
			`UPDATE users SET telegram_chat_id = '777' WHERE email = 'technician@demo.local'`,
		).run();
		await onlyPrinters(tech, ["A1 #1"], "tech_manual");
		const student = await login("student");
		const tap = (data: string) =>
			webhook({
				callback_query: {
					id: "q",
					data,
					message: { chat: { id: 777 }, message_id: 56 },
					from: { id: 9 },
				},
			});
		outbound.length = 0;
		const job = await submitJob(student, A1_WHITE());
		await new Promise((r) => setTimeout(r, 50));
		expect(sent("sendPhoto").some((m) => /New print to approve/.test(m.caption))).toBe(true);

		// Approving it turns the same message into "Please start": no second message.
		await tap(`approve:${job.id}`);
		expect((await getJob(student, job.id)).status).toBe("assigned");
		await new Promise((r) => setTimeout(r, 80));
		expect(sent("sendPhoto").filter((m) => /Please start/.test(m.caption))).toHaveLength(0);
		const edits = sent("editMessageCaption");
		expect(edits.some((m) => /Print request/.test(m.caption))).toBe(false);
		const alert = edits.find((m) => /Please start this print on A1 #1/.test(m.caption));
		expect(alert.caption).toMatch(/Approved by/);
		const keyboard = alert.reply_markup.inline_keyboard;
		expect(keyboard[0]).toEqual([
			{ text: "▶️ I've started it", callback_data: `started:${job.id}` },
		]);
		expect(keyboard[1][0].url).toBe(`https://app.test/jobs/${job.id}`);

		await tap(`started:${job.id}`);
		expect((await getJob(student, job.id)).status).toBe("printing");
		const running = sent("editMessageCaption")
			.filter((m) => m.message_id === 56)
			.at(-1);
		expect(running.caption).toMatch(/Printing on A1 #1/);
		expect(running.reply_markup.inline_keyboard[0]).toEqual([
			{ text: "✅ Finished", callback_data: `finished:${job.id}` },
			{ text: "❌ It failed", callback_data: `failask:${job.id}` },
		]);
		await tap(`started:${job.id}`);
		expect(sent("answerCallbackQuery").at(-1).text).toBe("It isn't waiting to start any more.");

		await tap(`finished:${job.id}`);
		expect((await getJob(student, job.id)).status).toBe("done");
		await new Promise((r) => setTimeout(r, 50));
		expect(sent("sendPhoto").some((m) => /Ready to collect/.test(m.caption))).toBe(true);
	});

	it("won't start or finish an automatic or simulated print from Telegram", async () => {
		await env.DB.prepare(
			`UPDATE users SET telegram_chat_id = '777' WHERE email = 'technician@demo.local'`,
		).run();
		const job = await submitJob(await login("student"), A1_WHITE(), { approveWith: tech });
		expect(job.status).toBe("printing"); // simulated
		await webhook({
			callback_query: {
				id: "q",
				data: `finished:${job.id}`,
				message: { chat: { id: 777 }, message_id: 57 },
				from: { id: 9 },
			},
		});
		expect((await getJob(tech, job.id)).status).toBe("printing");
	});

	it("offers Handed to student and Took it off the plate on a finished print, and acts on both", async () => {
		await env.DB.prepare(
			`UPDATE users SET telegram_chat_id = '777' WHERE email = 'technician@demo.local'`,
		).run();
		const student = await login("student");
		const tap = (data: string) =>
			webhook({
				callback_query: {
					id: "q",
					data,
					message: { chat: { id: 777 }, message_id: 55 },
					from: { id: 9 },
				},
			});

		// First print: taken off the plate, then handed over later.
		const a = await submitJob(student, A1_WHITE(), { approveWith: tech });
		outbound.length = 0;
		await fastForward(a.id);
		expect((await getJob(student, a.id)).status).toBe("done");
		await new Promise((r) => setTimeout(r, 50));
		const alert = sent("sendPhoto").find((m) => /Ready to collect/.test(m.caption));
		expect(JSON.parse(alert.reply_markup).inline_keyboard[0]).toEqual([
			{ text: "🤝 Handed to student", callback_data: `collect:${a.id}` },
			{ text: "📥 Took it off the plate", callback_data: `hold:${a.id}` },
		]);
		await tap(`hold:${a.id}`);
		expect((await getJob(student, a.id)).status).toBe("held");
		const heldMsg = sent("editMessageCaption")
			.filter((m) => m.message_id === 55)
			.at(-1);
		expect(heldMsg.caption).toMatch(/Waiting at the 3D Printer Hub/);
		expect(heldMsg.reply_markup.inline_keyboard[0]).toEqual([
			{ text: "🤝 Handed to student", callback_data: `collect:${a.id}` },
		]);
		await tap(`hold:${a.id}`);
		expect(sent("answerCallbackQuery").at(-1).text).toBe("Already done.");
		await tap(`collect:${a.id}`);
		expect((await getJob(student, a.id)).status).toBe("collected");

		// Second print: handed straight over.
		const b = await submitJob(student, A1_WHITE(), { approveWith: tech });
		await fastForward(b.id);
		await getJob(student, b.id);
		await tap(`collect:${b.id}`);
		expect((await getJob(student, b.id)).status).toBe("collected");
	});

	it("updates the technician's message when the student collects the print themselves", async () => {
		await env.DB.prepare(
			`UPDATE users SET telegram_chat_id = '777' WHERE email = 'technician@demo.local'`,
		).run();
		const student = await login("student");
		const job = await submitJob(student, A1_WHITE(), { approveWith: tech });
		await fastForward(job.id);
		await getJob(student, job.id);
		await new Promise((r) => setTimeout(r, 50));
		expect(sent("sendPhoto").some((m) => /Ready to collect/.test(m.caption))).toBe(true);
		outbound.length = 0;
		expect((await student.post(`/jobs/${job.id}/collect`)).status).toBe(200);
		await new Promise((r) => setTimeout(r, 80));
		const edit = sent("editMessageCaption").at(-1);
		expect(edit.chat_id).toBe("777");
		expect(edit.caption).toMatch(/Collected ✅/);
		expect(edit.reply_markup.inline_keyboard).toEqual([]);
	});

	it("does every technician action from Telegram, and emails the student each time", async () => {
		await env.DB.prepare(
			`UPDATE users SET telegram_chat_id = '777' WHERE email = 'technician@demo.local'`,
		).run();
		const tap = (data: string, message_id = 70) =>
			webhook({
				callback_query: {
					id: "q",
					data,
					message: { chat: { id: 777 }, message_id },
					from: { id: 9 },
				},
			});
		const say = (text: string, replyTo?: number) =>
			webhook({
				message: {
					chat: { id: 777 },
					text,
					...(replyTo ? { reply_to_message: { message_id: replyTo } } : {}),
				},
			});
		const answer = () => sent("answerCallbackQuery").at(-1).text as string;
		const mails = () =>
			outbound
				.filter((o) => o.url.includes("agentmail"))
				.map((o) => (o.body as any).subject as string);
		const settle = () => new Promise((r) => setTimeout(r, 80));
		const kim = await loginByEmail("kim@student.monash.edu", outbound);

		// Reject with a reason: the bot asks, the technician replies, the student gets the reason.
		const r1 = await submitJob(kim, A1_WHITE(), { title: "Rejected one" });
		await settle();
		const approval = sent("sendPhoto").find((m) => /New print to approve/.test(m.caption));
		expect(JSON.parse(approval.reply_markup).inline_keyboard[1][0].callback_data).toBe(
			`rejectwhy:${r1.id}`,
		);
		await tap(`rejectwhy:${r1.id}`);
		expect(sent("sendMessage").at(-1).reply_markup.force_reply).toBe(true);
		await say("Too big for our printers", 4242);
		expect(await getJob(kim, r1.id)).toMatchObject({
			status: "rejected",
			rejectReason: "Too big for our printers",
		});

		// Stop a running (simulated) print, with a reason given by reply.
		outbound.length = 0;
		const r2 = await submitJob(kim, A1_WHITE(), { title: "Stopped one", approveWith: tech });
		await fastForward(r2.id, 0.5);
		expect((await getJob(kim, r2.id)).status).toBe("printing");
		await tap(`cancelask:${r2.id}`);
		expect(
			sent("editMessageReplyMarkup").at(-1).reply_markup.inline_keyboard[0][0].callback_data,
		).toBe(`cancelyes:${r2.id}`);
		await tap(`cancelwhy:${r2.id}`);
		await say("Spaghetti", 4242);
		expect(await getJob(kim, r2.id)).toMatchObject({
			status: "cancelled",
			failureReason: "Spaghetti",
		});
		await settle();
		expect(mails()).toContain("Cancelled by the 3D Printer Hub: Stopped one");

		// Plate cleared, then Print again: the student is told it's going again.
		await tap(`clear:${r2.id}`);
		expect(answer()).toMatch(/Plate cleared/);
		await tap(`again:${r2.id}`);
		expect(answer()).toBe("Sent to print again 🔁");
		await settle();
		expect(mails()).toContain("Printing again: Stopped one");
		await tap(`cancelyes:${r2.id}`);
		expect((await getJob(kim, r2.id)).status).toBe("cancelled");
		await tap(`clear:${r2.id}`);

		// Manual print that ran out its estimate, then marked failed from Telegram.
		await onlyPrinters(tech, ["A1 #1"], "tech_manual");
		const r3 = await submitJob(kim, A1_WHITE({ grams: 20 }), {
			title: "Failed one",
			approveWith: tech,
		});
		await tap(`started:${r3.id}`);
		await env.DB.prepare(`UPDATE jobs SET started_at = ? WHERE id = ?`)
			.bind(Date.now() - r3.estSeconds * 1000 - 1000, r3.id)
			.run();
		expect((await getJob(kim, r3.id)).status).toBe("done");
		await tap(`failask:${r3.id}`);
		expect(
			sent("editMessageReplyMarkup").at(-1).reply_markup.inline_keyboard[0][1].callback_data,
		).toBe(`failpct:${r3.id}:50`);
		outbound.length = 0;
		await tap(`failpct:${r3.id}:50`);
		expect(await getJob(kim, r3.id)).toMatchObject({ status: "failed", gramsUsed: 10 });
		await settle();
		expect(mails()).toContain("Print failed: Failed one");
		await tap(`clear:${r3.id}`);

		// /queue: prioritise and remove.
		await onlyPrinters(tech, [], "simulated");
		const q1 = await submitJob(kim, A1_WHITE(), { title: "First", approveWith: tech });
		const q2 = await submitJob(kim, A1_WHITE(), { title: "Second", approveWith: tech });
		expect(q2.status).toBe("queued");
		await say("/queue");
		const list = sent("sendMessage").at(-1);
		expect(list.text).toMatch(/1\. First[\s\S]*2\. Second/);
		await tap(`top:${q2.id}:q`);
		expect((await getJob(kim, q2.id)).queuePosition).toBe(1);
		expect(sent("editMessageText").at(-1).text).toMatch(/1\. Second/);
		outbound.length = 0;
		await tap(`cancelyes:${q1.id}:q`);
		expect((await getJob(kim, q1.id)).status).toBe("cancelled");
		await settle();
		expect(mails()).toContain("Removed from the queue: First");
	});

	it("ignores requests without the webhook secret", async () => {
		expect(
			(await webhook({ message: { chat: { id: 1 }, text: "/start x" } }, "wrong")).status,
		).toBe(403);
	});

	it("links a technician's chat with the code from the web app", async () => {
		const link = await tech.post("/telegram/link");
		expect(link.data.url).toMatch(/^https:\/\/t\.me\/test_bot\?start=/);
		const code = new URL(link.data.url).searchParams.get("start");
		expect((await webhook({ message: { chat: { id: 555 }, text: `/start ${code}` } })).status).toBe(
			200,
		);
		expect((await tech.get("/me")).data.user.telegramLinked).toBe(true);
		expect(sent("sendMessage").at(-1)).toMatchObject({
			chat_id: "555",
			text: expect.stringContaining("Linked to Demo Technician"),
		});

		// The code works once.
		await webhook({ message: { chat: { id: 556 }, text: `/start ${code}` } });
		expect(sent("sendMessage").at(-1).text).toMatch(/expired/);
	});

	it("approves and rejects from the buttons, and closes the earlier messages", async () => {
		await env.DB.prepare(
			`UPDATE users SET telegram_chat_id = '555' WHERE email = 'technician@demo.local'`,
		).run();
		const student = await login("student");
		const a = await submitJob(student, A1_WHITE(), { title: "Approve me" });
		const b = await submitJob(student, A1_WHITE(), { title: "Reject me" });
		await expect.poll(() => sent("sendPhoto").length).toBe(2);

		await webhook({
			callback_query: {
				id: "q1",
				data: `approve:${a.id}`,
				message: { chat: { id: 555 } },
				from: { id: 9 },
			},
		});
		await webhook({
			callback_query: {
				id: "q2",
				data: `reject:${b.id}`,
				message: { chat: { id: 555 } },
				from: { id: 9 },
			},
		});
		expect((await getJob(tech, a.id)).status).toBe("printing");
		expect(await getJob(tech, b.id)).toMatchObject({
			status: "rejected",
			rejectedBy: "Demo Technician",
		});
		expect(sent("answerCallbackQuery").map((x) => x.text)).toEqual(["Approved ✅", "Rejected ❌"]);
		await expect
			.poll(() => sent("editMessageCaption").map((x) => x.caption))
			.toEqual([
				expect.stringContaining("Approved by Demo Technician"),
				expect.stringContaining("Rejected by Demo Technician"),
			]);

		// A second tap on the same button changes nothing.
		await webhook({
			callback_query: {
				id: "q3",
				data: `reject:${a.id}`,
				message: { chat: { id: 555 } },
				from: { id: 9 },
			},
		});
		expect(sent("answerCallbackQuery").at(-1).text).toBe("Already decided.");
		expect((await getJob(tech, a.id)).status).toBe("printing");
	});

	it("ignores button taps from a chat that isn't linked to a technician", async () => {
		const job = await submitJob(await login("student"), A1_WHITE());
		await webhook({
			callback_query: {
				id: "q1",
				data: `approve:${job.id}`,
				message: { chat: { id: 999 } },
				from: { id: 9 },
			},
		});
		expect((await getJob(tech, job.id)).status).toBe("pending_approval");
		expect(sent("answerCallbackQuery").at(-1).text).toMatch(/isn't linked/);
	});

	it("points the bot's webhook at this site", async () => {
		expect((await tech.post("/telegram/setup")).data).toEqual({
			ok: true,
			url: "https://app.test/api/telegram/webhook",
		});
		expect(sent("setWebhook")[0]).toMatchObject({
			url: "https://app.test/api/telegram/webhook",
			secret_token: "webhook-secret",
		});
	});

	it("points the webhook at the site's public address by itself, once per token, secret and address", async () => {
		const site = (changes: Record<string, string> = {}) =>
			({ ...env, PUBLIC_URL: "https://site.test", ...changes }) as unknown as Env;
		await env.DB.prepare(`DELETE FROM meta WHERE key = 'telegram_webhook'`).run();
		resetWebhookCache();
		outbound.length = 0;

		await ensureTelegramWebhook(site());
		expect(sent("setWebhook")).toHaveLength(1);
		expect(sent("setWebhook")[0]).toMatchObject({
			url: "https://site.test/api/telegram/webhook",
			secret_token: "webhook-secret",
		});
		// Already in place: no second call, even from a fresh isolate.
		resetWebhookCache();
		await ensureTelegramWebhook(site());
		expect(sent("setWebhook")).toHaveLength(1);
		// A new secret means a new registration.
		await ensureTelegramWebhook(site({ TELEGRAM_WEBHOOK_SECRET: "rotated" }));
		expect(sent("setWebhook")).toHaveLength(2);
		// No public address (branch sites, local dev): nothing happens.
		await ensureTelegramWebhook({ ...env, PUBLIC_URL: "" } as unknown as Env);
		expect(sent("setWebhook")).toHaveLength(2);
		const row = await env.DB.prepare(
			`SELECT value FROM meta WHERE key = 'telegram_webhook'`,
		).first<{
			value: string;
		}>();
		expect(row!.value).not.toContain("rotated");
	});
});

it("loginByEmail helper works for real addresses", async () => {
	const c = await loginByEmail("frank@student.monash.edu", outbound);
	expect((await c.get("/me")).data.user.email).toBe("frank@student.monash.edu");
});
