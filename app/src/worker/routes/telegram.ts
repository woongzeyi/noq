// Telegram bot for lab technicians: link an account, approve/reject from the chat.

import { Hono } from "hono";
import { DEMO_USERS, emailAllowed, isDemo, requireTech, toUser, type AppEnv } from "../auth.ts";
import { now, randomToken, type UserRow } from "../db.ts";
import {
	esc,
	manualRunningButtons,
	telegram,
	telegramConfigured,
	tgText,
	type TgButton,
} from "../notify.ts";
import { rememberWebhook, setTelegramWebhook, webhookUrl } from "../telegram-webhook.ts";
import { ctxOf } from "./ctx.ts";
import { clearBed, finishJob, handOver, startPrinting } from "../scheduler.ts";
import { approveJob, rejectJob } from "./jobs.ts";

export const tg = new Hono<AppEnv>();

/** Technician asks for a link code; opens t.me/<bot>?start=<code>. */
tg.post("/link", requireTech, async (c) => {
	if (!telegramConfigured(c.env) || !c.env.TELEGRAM_BOT_USERNAME)
		return c.json({ error: "The Telegram bot isn't set up on this deployment yet." }, 503);
	const code = randomToken(12);
	await c.env.DB.prepare(
		`INSERT INTO telegram_link_codes (code, user_id, expires_at) VALUES (?, ?, ?)`,
	)
		.bind(code, c.get("user")!.id, now() + 15 * 60_000)
		.run();
	return c.json({ url: `https://t.me/${c.env.TELEGRAM_BOT_USERNAME}?start=${code}` });
});

tg.post("/unlink", requireTech, async (c) => {
	await c.env.DB.prepare(`UPDATE users SET telegram_chat_id = NULL WHERE id = ?`)
		.bind(c.get("user")!.id)
		.run();
	return c.json({ ok: true });
});

/** Points the bot's webhook at this site by hand. Sites do this themselves (telegram-webhook.ts); this is the fallback. */
tg.post("/setup", requireTech, async (c) => {
	if (!telegramConfigured(c.env) || !c.env.TELEGRAM_WEBHOOK_SECRET)
		return c.json(
			{ error: "Set the TELEGRAM_BOT_TOKEN and TELEGRAM_WEBHOOK_SECRET secrets first." },
			503,
		);
	const url = webhookUrl(c.env) ?? `${c.get("appUrl")}/api/telegram/webhook`;
	if (!(await setTelegramWebhook(c.env, url)))
		return c.json({ error: "Telegram rejected the webhook. Check the bot token." }, 502);
	await rememberWebhook(c.env, url);
	return c.json({ ok: true, url });
});

type Update = {
	message?: { chat: { id: number }; text?: string; from?: { first_name?: string } };
	callback_query?: {
		id: string;
		data?: string;
		message?: { chat: { id: number }; message_id: number };
		from: { id: number };
	};
};

tg.post("/webhook", async (c) => {
	if (
		!c.env.TELEGRAM_WEBHOOK_SECRET ||
		c.req.header("x-telegram-bot-api-secret-token") !== c.env.TELEGRAM_WEBHOOK_SECRET
	)
		return c.text("forbidden", 403);
	const u = await c.req.json<Update>();

	if (u.message?.text) {
		const chatId = String(u.message.chat.id);
		const m = /^\/start\s+(\S+)/.exec(u.message.text);
		if (m) {
			const row = await c.env.DB.prepare(
				`DELETE FROM telegram_link_codes WHERE code = ? AND expires_at > ? RETURNING user_id`,
			)
				.bind(m[1], now())
				.first<{ user_id: string }>();
			if (row) {
				await c.env.DB.prepare(`UPDATE users SET telegram_chat_id = ? WHERE id = ?`)
					.bind(chatId, row.user_id)
					.run();
				const user = await c.env.DB.prepare(`SELECT * FROM users WHERE id = ?`)
					.bind(row.user_id)
					.first<UserRow>();
				await telegram(c.env, "sendMessage", {
					chat_id: chatId,
					text: tgText(
						c.env,
						`Linked to ${esc(toUser(user!).name)}. New print requests will arrive here with Approve and Reject buttons.`,
					),
					parse_mode: "HTML",
				});
			} else {
				await telegram(c.env, "sendMessage", {
					chat_id: chatId,
					text: tgText(
						c.env,
						"That link has expired. Get a new one from the web app (Settings → Telegram).",
					),
					parse_mode: "HTML",
				});
			}
		} else {
			await telegram(c.env, "sendMessage", {
				chat_id: chatId,
				text: tgText(
					c.env,
					"Hi! Link this chat from the web app: Settings → Telegram → Link Telegram.",
				),
				parse_mode: "HTML",
			});
		}
		return c.json({ ok: true });
	}

	const cq = u.callback_query;
	if (cq?.data && cq.message) {
		const chatId = String(cq.message.chat.id);
		const tech = await c.env.DB.prepare(
			`SELECT * FROM users WHERE telegram_chat_id = ? AND role = 'technician'`,
		)
			.bind(chatId)
			.first<UserRow>();
		// Same access policy as the web app: a linked chat only approves if its account's
		// email is still on an allowed Monash domain (and the role survived re-validation).
		// The demo technician (@demo.local) counts too, but only in demo mode, as in the web app.
		const allowed =
			tech &&
			(emailAllowed(c.env, tech.email) ||
				(isDemo(c.env) && tech.email === DEMO_USERS.technician.email));
		if (!allowed) {
			await telegram(c.env, "answerCallbackQuery", {
				callback_query_id: cq.id,
				text: "This chat isn't linked to a technician account.",
			});
			return c.json({ ok: true });
		}
		const [action, jobId] = cq.data.split(":");
		const ctx = ctxOf(c);
		/** Swap the buttons on the message that was tapped (other technicians' copies answer "already done"). */
		const setButtons = (rows: TgButton[][]) =>
			telegram(c.env, "editMessageReplyMarkup", {
				chat_id: chatId,
				message_id: cq.message!.message_id,
				reply_markup: { inline_keyboard: rows },
			});
		let ok = false;
		let answer = "Already decided.";
		if (action === "approve" && jobId) {
			ok = await approveJob(c, ctx, jobId, tech.id, tech.name);
			if (ok) answer = "Approved ✅";
		} else if (action === "reject" && jobId) {
			ok = await rejectJob(c, ctx, jobId, tech.name, "");
			if (ok) answer = "Rejected ❌";
		} else if (action === "collect" && jobId) {
			// From "Ready to collect" (handed over straight away) or from a held print.
			ok =
				(await clearBed(ctx, jobId, tech.id, true)) ||
				(await handOver(ctx, jobId, tech.id, tech.name));
			answer = ok ? "Handed to the student 🤝" : "Already done.";
			if (ok) await setButtons([]);
		} else if ((action === "started" || action === "finished") && jobId) {
			// Manual printers only: auto and simulated printers report for themselves.
			const job = await c.env.DB.prepare(
				`SELECT j.status, p.mode FROM jobs j JOIN printers p ON p.id = j.printer_id WHERE j.id = ?`,
			)
				.bind(jobId)
				.first<{ status: string; mode: string }>();
			const manual = job && (job.mode === "tech_manual" || job.mode === "student_self");
			if (manual && action === "started") {
				ok = await startPrinting(ctx, jobId, `marked by ${tech.name}`);
				answer = ok ? "Marked as printing ▶️" : "It isn't waiting to start any more.";
				if (ok) await setButtons(manualRunningButtons(jobId, c.get("appUrl")));
			} else if (manual && action === "finished" && job.status === "printing") {
				ok = await finishJob(ctx, jobId, "done", 1);
				answer = ok ? "Marked as finished ✅" : "Already done.";
				if (ok) await setButtons([]);
			} else answer = "Already done.";
		} else if (action === "hold" && jobId) {
			ok = await clearBed(ctx, jobId, tech.id);
			answer = ok
				? "Printer freed. The student is emailed to pick it up at the lab."
				: "Already done.";
			if (ok)
				await setButtons([[{ text: "🤝 Handed to student", callback_data: `collect:${jobId}` }]]);
		}
		await telegram(c.env, "answerCallbackQuery", { callback_query_id: cq.id, text: answer });
	}
	return c.json({ ok: true });
});
