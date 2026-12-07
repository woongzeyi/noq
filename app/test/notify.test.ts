// Unit tests for notifications: student emails (AgentMail, or Resend with our own domain) and technician
// Telegram messages, both carrying the plate preview (docs/DESIGN.md sections 8 and 9).

import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	emailConfigured,
	notifyApprovalRequest,
	notifyStudent,
	notifyTechnicians,
	sendEmail,
} from "../src/worker/notify.ts";
import {
	PNG,
	A1_WHITE,
	client,
	fastForward,
	getJob,
	login,
	loginByEmail,
	resetDemo,
	submitJob,
} from "./helpers.ts";
import { SELF } from "cloudflare:test";
import { outbound, responders } from "./setup.ts";

const msg = {
	to: "alice@student.monash.edu",
	subject: "Hello",
	heading: "Hi Alice",
	lines: ["Line one", "<b>escaped</b>"],
};
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
/** The test Worker's env with some settings changed. */
const withEnv = (changes: Record<string, string | undefined>) =>
	({ ...env, ...changes }) as unknown as Env;

describe("sendEmail", () => {
	it("sends through AgentMail from the EMAIL_FROM inbox, with the preview embedded inline", async () => {
		expect(
			await sendEmail(env, {
				...msg,
				button: { label: "Open", url: "https://app.test/x" },
				preview: PNG,
			}),
		).toBe(true);
		expect(outbound).toHaveLength(1);
		const { url, body } = outbound[0]! as { url: string; body: any };
		expect(url).toBe("https://api.agentmail.to/v0/inboxes/noq%40agentmail.to/messages/send");
		expect(body).toMatchObject({ to: ["alice@student.monash.edu"], subject: "Hello" });
		expect(body.html).toContain('src="cid:plate-preview"');
		expect(body.html).toContain("&lt;b&gt;escaped&lt;/b&gt;");
		expect(body.text).toContain("Open: https://app.test/x");
		expect(body.attachments).toEqual([
			{
				content: b64(PNG),
				filename: "plate-preview.png",
				content_type: "image/png",
				content_id: "plate-preview",
				content_disposition: "inline",
			},
		]);
	});

	it("marks staging's emails with [STAGING] in the subject", async () => {
		await sendEmail(withEnv({ SITE: "staging" }), msg);
		expect((outbound[0]!.body as any).subject).toBe("[STAGING] Hello");
	});

	it("leaves out the image and attachment when there is no preview", async () => {
		await sendEmail(env, msg);
		const body = outbound[0]!.body as any;
		expect(body.attachments).toBeUndefined();
		expect(body.html).not.toContain("cid:plate-preview");
	});

	it("uses Resend instead when a Resend key is set", async () => {
		expect(
			await sendEmail(withEnv({ RESEND_API_KEY: "re_test", EMAIL_FROM: "noreply@example.org" }), {
				...msg,
				preview: PNG,
			}),
		).toBe(true);
		const { url, body } = outbound[0]! as { url: string; body: any };
		expect(url).toBe("https://api.resend.com/emails");
		expect(body.from).toBe("NoQ <noreply@example.org>");
		expect(body.attachments[0]).toMatchObject({
			content_id: "plate-preview",
			filename: "plate-preview.png",
		});
	});

	it("never emails demo accounts", async () => {
		expect(await sendEmail(env, { ...msg, to: "student@demo.local" })).toBe(false);
		expect(outbound).toHaveLength(0);
	});

	it("only logs when email isn't set up", async () => {
		const off = withEnv({ AGENTMAIL_API_KEY: undefined });
		expect(emailConfigured(off)).toBe(false);
		expect(emailConfigured(withEnv({ EMAIL_FROM: "" }))).toBe(false);
		expect(emailConfigured(env)).toBe(true);
		expect(await sendEmail(off, msg)).toBe(false);
		expect(outbound).toHaveLength(0);
	});

	it("reports failure when the provider refuses or can't be reached", async () => {
		responders.set("api.agentmail.to", () => new Response("{}", { status: 403 }));
		expect(await sendEmail(env, msg)).toBe(false);
		responders.set("api.agentmail.to", () => {
			throw new TypeError("network down");
		});
		expect(await sendEmail(env, msg)).toBe(false);
	});
});

describe("student and technician notifications", () => {
	beforeEach(async () => {
		await resetDemo(await login("technician"));
	});

	it("sends every email and Telegram message along a whole print, from upload to pickup", async () => {
		const settle = () => new Promise((r) => setTimeout(r, 80));
		await login("technician"); // makes sure the demo technician exists
		await env.DB.prepare(
			`UPDATE users SET telegram_chat_id = '777' WHERE email = 'technician@demo.local'`,
		).run();
		const alice = await loginByEmail("alice@student.monash.edu", outbound);
		outbound.length = 0;
		const mails = () =>
			outbound.filter((o) => o.url.includes("agentmail")).map((o) => (o.body as any).subject);
		const telegram = (method: string) =>
			outbound
				.filter((o) => o.url.includes("api.telegram.org") && o.url.endsWith(`/${method}`))
				.map((o) => o.body as any);
		const tap = (data: string) =>
			SELF.fetch("https://app.test/api/telegram/webhook", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-telegram-bot-api-secret-token": "webhook-secret",
				},
				body: JSON.stringify({
					callback_query: {
						id: "q",
						data,
						message: { chat: { id: 777 }, message_id: 9 },
						from: { id: 1 },
					},
				}),
			});

		// Upload and submit: the technician gets the approval request on Telegram.
		const job = await submitJob(alice, A1_WHITE(), { title: "Bracket" });
		await settle();
		const request = telegram("sendPhoto").find((m) => /New print to approve/.test(m.caption));
		expect(request?.chat_id).toBe("777");
		expect(JSON.parse(request.reply_markup).inline_keyboard[0][0].callback_data).toBe(
			`approve:${job.id}`,
		);

		// Approve from Telegram: the student is emailed, then printing starts (simulated printer).
		await tap(`approve:${job.id}`);
		await settle();
		expect(telegram("answerCallbackQuery").at(-1).text).toBe("Approved ✅");
		expect(mails()).toEqual(["Approved: Bracket", "Printing: Bracket"]);

		// It finishes: student email, and a Telegram alert with the two pickup buttons.
		await fastForward(job.id);
		await getJob(alice, job.id);
		await settle();
		expect(mails().at(-1)).toBe("Ready to collect: Bracket");
		const ready = telegram("sendPhoto").find((m) => /Ready to collect/.test(m.caption));
		expect(
			JSON.parse(ready.reply_markup).inline_keyboard[0].map((b: any) => b.callback_data),
		).toEqual([`collect:${job.id}`, `hold:${job.id}`]);

		// Taken off the plate from Telegram: the student is emailed to pick it up.
		await tap(`hold:${job.id}`);
		await settle();
		expect((await getJob(alice, job.id)).status).toBe("held");
		expect(mails().at(-1)).toBe("Pick up at the 3D Printer Hub: Bracket");

		// Handed over from Telegram.
		await tap(`collect:${job.id}`);
		expect((await getJob(alice, job.id)).status).toBe("collected");
		expect(telegram("answerCallbackQuery").at(-1).text).toBe("Handed to the student 🤝");
		await settle();
		expect(mails().at(-1)).toBe("Collected: Bracket");
		// Every email went to the student, each with the plate picture.
		for (const o of outbound.filter((o) => o.url.includes("agentmail"))) {
			expect((o.body as any).to).toEqual(["alice@student.monash.edu"]);
			expect((o.body as any).attachments?.[0]?.content_id).toBe("plate-preview");
		}
	});

	it("sends a Collected receipt however the print is collected", async () => {
		const tech = await login("technician");
		const kim = await loginByEmail("kim@student.monash.edu", outbound);
		const settle = () => new Promise((r) => setTimeout(r, 80));
		const collectedMails = () =>
			outbound
				.filter((o) => o.url.includes("agentmail"))
				.map((o) => o.body as any)
				.filter((m) => /^Collected: /.test(m.subject));
		const finished = async (title: string) => {
			const j = await submitJob(kim, A1_WHITE(), { title, approveWith: tech });
			await fastForward(j.id);
			await getJob(kim, j.id);
			return j;
		};
		// The student collects it themselves.
		const a = await finished("Self");
		outbound.length = 0;
		await kim.post(`/jobs/${a.id}/collect`);
		await settle();
		expect(collectedMails().map((m) => m.text)).toEqual([
			expect.stringContaining('You marked "Self" as collected.'),
		]);
		// A technician hands it straight over.
		const b = await finished("Direct");
		outbound.length = 0;
		await tech.post(`/jobs/${b.id}/collect`, { handedOver: true });
		await settle();
		expect(collectedMails().map((m) => m.text)).toEqual([
			expect.stringContaining('handed "Direct" to you'),
		]);
		// Waiting at the lab, then the student picks it up themselves.
		const c = await finished("Found it");
		await tech.post(`/jobs/${c.id}/collect`);
		outbound.length = 0;
		await kim.post(`/jobs/${c.id}/collect`);
		await settle();
		expect(collectedMails()).toHaveLength(1);
	});

	it("emails the student when a technician removes their print from the queue, with the reason", async () => {
		const alice = await loginByEmail("alice@student.monash.edu", outbound);
		const tech = await login("technician");
		const job = await submitJob(alice, A1_WHITE({ color: "#00AE42" }), { approveWith: tech });
		expect(job.status).toBe("queued");
		outbound.length = 0;
		expect(
			(await tech.post(`/jobs/${job.id}/cancel`, { reason: "No green filament this week" })).status,
		).toBe(200);
		expect((await alice.get(`/jobs/${job.id}`)).data.job.status).toBe("cancelled");
		await new Promise((r) => setTimeout(r, 50));
		const mail = outbound
			.map((o) => o.body as any)
			.find((m) => /^Removed from the queue/.test(m.subject));
		expect(mail.to).toEqual(["alice@student.monash.edu"]);
		expect(mail.text).toContain("Reason: No green filament this week");

		// Withdrawing your own print sends nothing.
		const own = await submitJob(alice, A1_WHITE({ color: "#00AE42" }), { approveWith: tech });
		outbound.length = 0;
		expect((await alice.post(`/jobs/${own.id}/cancel`)).status).toBe(200);
		await new Promise((r) => setTimeout(r, 50));
		expect(outbound.filter((o) => /agentmail/.test(o.url))).toHaveLength(0);
	});

	it("passes the technician's comment on Approve or Reject to the student", async () => {
		const alice = await loginByEmail("alice@student.monash.edu", outbound);
		const tech = await login("technician");
		const mail = async (subject: RegExp) => {
			await new Promise((r) => setTimeout(r, 50));
			return outbound.map((o) => o.body as any).find((m) => subject.test(m?.subject ?? ""));
		};

		const ok = await submitJob(alice, A1_WHITE());
		outbound.length = 0;
		expect(
			(await tech.post(`/jobs/${ok.id}/approve`, { comment: "  Please add a brim.  " })).status,
		).toBe(200);
		expect(await getJob(alice, ok.id)).toMatchObject({
			approveNote: "Please add a brim.",
			rejectReason: null,
		});
		expect((await mail(/^Approved: /)).text).toContain(
			"From the lab technician: Please add a brim.",
		);

		// Without a comment, nothing extra is stored or sent.
		const plain = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		expect(plain.approveNote).toBeNull();

		const no = await submitJob(alice, A1_WHITE());
		outbound.length = 0;
		expect((await tech.post(`/jobs/${no.id}/reject`, { comment: "Needs supports." })).status).toBe(
			200,
		);
		expect(await getJob(alice, no.id)).toMatchObject({
			status: "rejected",
			rejectReason: "Needs supports.",
			approveNote: null,
		});
		expect((await mail(/^Not approved: /)).text).toContain("Reason: Needs supports.");
	});

	it("lets a technician email the student again about a print waiting to be collected", async () => {
		const alice = await loginByEmail("alice@student.monash.edu", outbound);
		const tech = await login("technician");
		const job = await submitJob(alice, A1_WHITE(), { approveWith: tech });
		expect((await tech.post(`/jobs/${job.id}/remind`)).status).toBe(409); // still printing
		await fastForward(job.id);
		expect((await getJob(alice, job.id)).status).toBe("done");

		expect((await alice.post(`/jobs/${job.id}/remind`)).status).toBe(403);
		outbound.length = 0;
		const r = await tech.post(`/jobs/${job.id}/remind`);
		expect(r.status).toBe(200);
		expect(r.data.emailSent).toBe(true);
		const sent = outbound
			.map((o) => o.body as any)
			.filter((m) => /^Ready to collect: /.test(m?.subject ?? ""));
		expect(sent).toHaveLength(1);
		expect(sent[0].to).toEqual(["alice@student.monash.edu"]);

		// Demo accounts are never emailed, and the technician is told so.
		const demo = await login("student");
		const demoJob = await submitJob(demo, A1_WHITE(), { approveWith: tech });
		await fastForward(demoJob.id);
		await getJob(demo, demoJob.id);
		expect((await tech.post(`/jobs/${demoJob.id}/remind`)).data.emailSent).toBe(false);
	});

	it("emails a real student about each step, with the plate preview", async () => {
		const alice = await loginByEmail("alice@student.monash.edu", outbound);
		const job = await submitJob(alice, A1_WHITE());
		outbound.length = 0;
		for (const kind of [
			"approved",
			"rejected",
			"printing",
			"slot_offered",
			"done",
			"failed",
			"slot_expired",
			"removed",
			"held",
			"requeued",
			"collected",
		] as const) {
			await notifyStudent(env, job.id, kind, "https://app.test");
		}
		const mails = outbound.map((o) => o.body as any);
		expect(mails.map((m) => m.subject)).toEqual([
			"Approved: Test print",
			"Not approved: Test print",
			"Printing: Test print",
			"Your turn: Test print",
			"Ready to collect: Test print",
			"Print failed: Test print",
			"Slot missed: Test print",
			"Removed from the queue: Test print",
			"Pick up at the 3D Printer Hub: Test print",
			"Printing again: Test print",
			"Collected: Test print",
		]);
		for (const m of mails) {
			expect(m.to).toEqual(["alice@student.monash.edu"]);
			expect(m.attachments?.[0]?.content_id).toBe("plate-preview");
			expect(m.text).toContain(`https://app.test/jobs/${job.id}`);
		}
		// Once it has started, "removed" reads as a cancellation.
		await env.DB.prepare(`UPDATE jobs SET started_at = ?, progress = 0.4 WHERE id = ?`)
			.bind(Date.now(), job.id)
			.run();
		outbound.length = 0;
		await notifyStudent(env, job.id, "removed", "https://app.test");
		expect((outbound[0].body as any).subject).toBe("Cancelled by the 3D Printer Hub: Test print");
		expect((outbound[0].body as any).text).toContain("while it was printing");
	});

	it("sends technicians a Telegram photo with Approve and Reject buttons, and remembers the message", async () => {
		await env.DB.prepare(
			`UPDATE users SET telegram_chat_id = '777' WHERE email = 'technician@demo.local'`,
		).run();
		const student = await login("student");
		const job = await submitJob(student, A1_WHITE({ seconds: 7 * 3600 }), { title: "Big & bold" });
		outbound.length = 0;
		await notifyApprovalRequest(env, job.id, "https://app.test");

		const photos = outbound.filter((o) => o.url.endsWith("/sendPhoto"));
		expect(photos).toHaveLength(1);
		const form = photos[0]!.body as Record<string, unknown>;
		expect(form.chat_id).toBe("777");
		expect(form.caption).toContain("<b>Big &amp; bold</b>");
		expect(form.caption).toContain("⚠️ Long print");
		expect(form.photo).toBeInstanceOf(File);
		const keyboard = JSON.parse(form.reply_markup as string).inline_keyboard;
		expect(keyboard[0]).toEqual([
			{ text: "✅ Approve", callback_data: `approve:${job.id}` },
			{ text: "❌ Reject", callback_data: `reject:${job.id}` },
		]);
		const row = await env.DB.prepare(`SELECT telegram_messages FROM jobs WHERE id = ?`)
			.bind(job.id)
			.first<{ telegram_messages: string }>();
		expect(JSON.parse(row!.telegram_messages)).toEqual([{ chatId: "777", messageId: 4242 }]);
	});

	it("puts a bold [STAGING] line on top of staging's Telegram messages", async () => {
		await env.DB.prepare(
			`UPDATE users SET telegram_chat_id = '777' WHERE email = 'technician@demo.local'`,
		).run();
		const job = await submitJob(await login("student"), A1_WHITE());
		outbound.length = 0;
		await notifyApprovalRequest(withEnv({ SITE: "staging" }), job.id, "https://app.test");
		const form = outbound.find((o) => o.url.endsWith("/sendPhoto"))!.body as Record<
			string,
			unknown
		>;
		expect(form.caption).toMatch(/^<b>\[STAGING\]<\/b>\n<b>New print to approve<\/b>/);
	});

	it("doesn't message technicians who haven't linked Telegram", async () => {
		await env.DB.prepare(`UPDATE users SET telegram_chat_id = NULL`).run();
		const job = await submitJob(await login("student"), A1_WHITE());
		outbound.length = 0;
		await notifyApprovalRequest(env, job.id, "https://app.test");
		expect(
			outbound.filter((o) => o.url.includes("api.telegram.org/bot") && o.url.includes("send")),
		).toHaveLength(0);
	});

	afterEach(async () => {
		await env.DB.prepare(`DELETE FROM users WHERE id = 'usr_labtech'`).run();
	});

	/** A technician with a real-looking address (demo addresses are never emailed), and no Telegram. */
	const labTech = async (emailAlerts: boolean) => {
		await env.DB.prepare(`UPDATE users SET telegram_chat_id = NULL`).run();
		await env.DB.prepare(`DELETE FROM users WHERE email = 'lab.tech@monash.edu'`).run();
		await env.DB.prepare(
			`INSERT INTO users (id, email, name, role, created_at, name_set, email_alerts)
			 VALUES ('usr_labtech', 'lab.tech@monash.edu', 'Lab Tech', 'technician', ?, 1, ?)`,
		)
			.bind(Date.now(), emailAlerts ? 1 : 0)
			.run();
	};

	it("lets a technician switch email alerts on and off, but not a student", async () => {
		const tech = await login("technician");
		expect((await tech.patch("/me", { emailAlerts: true })).status).toBe(200);
		expect((await tech.get("/me")).data.user.emailAlerts).toBe(true);
		expect((await tech.patch("/me", { emailAlerts: false })).status).toBe(200);
		expect((await tech.get("/me")).data.user.emailAlerts).toBe(false);
		expect((await (await login("student")).patch("/me", { emailAlerts: true })).status).toBe(403);
	});

	it("emails technicians who chose email, with a link to approve in the web app", async () => {
		await labTech(true);
		const job = await submitJob(await login("student"), A1_WHITE(), { title: "Gear box" });
		outbound.length = 0;
		await notifyApprovalRequest(env, job.id, "https://app.test");

		expect(outbound.filter((o) => o.url.includes("api.telegram.org"))).toHaveLength(0);
		const mails = outbound.filter((o) => o.url.includes("agentmail"));
		expect(mails).toHaveLength(1);
		const body = mails[0]!.body as any;
		expect(body.to).toEqual(["lab.tech@monash.edu"]);
		expect(body.subject).toBe("New print to approve: Gear box");
		expect(body.text).toContain("Approve or reject: https://app.test/tech/approvals");
		expect(body.attachments?.[0]?.content_id).toBe("plate-preview");
	});

	it("emails technician alerts only when that alert is switched on", async () => {
		await labTech(true);
		const tech = await login("technician");
		const job = await submitJob(await login("student"), A1_WHITE(), { title: "Gear box" });
		outbound.length = 0;
		await notifyTechnicians(
			env,
			"failed",
			"A print failed",
			job.id,
			"Spaghetti",
			"https://app.test",
		);
		const mail = outbound.find((o) => o.url.includes("agentmail"))!.body as any;
		expect(mail.subject).toBe("A print failed: Gear box");
		expect(mail.text).toContain("Spaghetti");
		expect(mail.text).toContain(`https://app.test/jobs/${job.id}`);

		expect((await tech.put("/settings", { techAlerts: { failed: false } })).status).toBe(200);
		outbound.length = 0;
		await notifyTechnicians(env, "failed", "A print failed", job.id, "Again", "https://app.test");
		expect(outbound.filter((o) => o.url.includes("agentmail"))).toHaveLength(0);
	});

	it("emails every step Telegram shows, from approval to collection, and lets status emails be switched off", async () => {
		const settle = () => new Promise((r) => setTimeout(r, 80));
		await labTech(true);
		const tech = await login("technician");
		const alice = await loginByEmail("alice@student.monash.edu", outbound);
		const techMail = () =>
			outbound
				.filter(
					(o) => o.url.includes("agentmail") && (o.body as any).to[0] === "lab.tech@monash.edu",
				)
				.map((o) => (o.body as any).subject);

		const job = await submitJob(alice, A1_WHITE(), { title: "Bracket" });
		await settle();
		expect((await tech.post(`/jobs/${job.id}/approve`)).status).toBe(200);
		await settle();
		await fastForward(job.id);
		await getJob(alice, job.id);
		await settle();
		expect((await alice.post(`/jobs/${job.id}/collect`)).status).toBe(200);
		await settle();
		expect(techMail()).toEqual([
			"New print to approve: Bracket",
			"Approved by Demo Technician: Bracket",
			// Started by the scheduler on a simulated printer: Telegram isn't told either.
			"Ready to collect: Bracket",
			"Collected ✅: Bracket",
		]);

		// Rejected, and withdrawn before approval: one email each.
		const two = await submitJob(alice, A1_WHITE(), { title: "Two" });
		const three = await submitJob(alice, A1_WHITE(), { title: "Three" });
		await settle();
		outbound.length = 0;
		await tech.post(`/jobs/${two.id}/reject`, { reason: "Too big" });
		await alice.post(`/jobs/${three.id}/cancel`);
		await settle();
		expect(techMail().toSorted((a, b) => a.localeCompare(b))).toEqual([
			"Rejected by Demo Technician: Too big: Two",
			"Withdrawn by the student: Three",
		]);

		// Switched off: status emails stop, alerts still come.
		await tech.put("/settings", { techAlerts: { statusUpdates: false } });
		const four = await submitJob(alice, A1_WHITE(), { title: "Four" });
		await settle();
		outbound.length = 0;
		await tech.post(`/jobs/${four.id}/approve`);
		await settle();
		await fastForward(four.id);
		await getJob(alice, four.id);
		await settle();
		expect(techMail()).toEqual(["Ready to collect: Four"]);
	});

	it("doesn't email technicians who didn't choose email", async () => {
		await labTech(false);
		const job = await submitJob(await login("student"), A1_WHITE());
		outbound.length = 0;
		await notifyApprovalRequest(env, job.id, "https://app.test");
		expect(outbound.filter((o) => o.url.includes("agentmail"))).toHaveLength(0);
	});

	it("shows the sign-in link on screen only when the email couldn't be sent, in demo mode", async () => {
		const anon = client();
		expect((await anon.post("/auth/request", { email: "bob@student.monash.edu" })).data).toEqual({
			ok: true,
		});
		responders.set("api.agentmail.to", () => new Response("{}", { status: 500 }));
		const failed = await anon.post("/auth/request", { email: "bob@student.monash.edu" });
		expect(failed.data.devLink).toMatch(/\/api\/auth\/verify\?token=/);
	});
});
