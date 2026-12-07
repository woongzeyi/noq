// Telegram bot for lab technicians: link an account, approve/reject from the chat.

import { Hono } from "hono";
import { DEMO_USERS, emailAllowed, isDemo, requireTech, toUser, type AppEnv } from "../auth.ts";
import { getJob, now, randomToken, type PrinterRow, type UserRow } from "../db.ts";
import {
	esc,
	notifyStudent,
	renderJobMessage,
	telegram,
	telegramConfigured,
	tgText,
	type TgButton,
} from "../notify.ts";
import { rememberWebhook, setTelegramWebhook, webhookUrl } from "../telegram-webhook.ts";
import { ctxOf } from "./ctx.ts";
import { clearBed, finishJob, handOver, requeue, startPrinting } from "../scheduler.ts";
import { clearPlate } from "./admin.ts";
import { approveJob, cancelJob, markFailed, movePriority, rejectJob, type Actor } from "./jobs.ts";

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
	message?: {
		chat: { id: number };
		text?: string;
		from?: { first_name?: string };
		reply_to_message?: { message_id: number };
	};
	callback_query?: {
		id: string;
		data?: string;
		message?: { chat: { id: number }; message_id: number };
		from: { id: number };
	};
};

const HELP = [
	"Messages about each print come with buttons for everything you can do in the web app:",
	"approve or reject (with a reason), start, finish, failed, stop, cancel, plate cleared, print again,",
	"handed to student and took it off the plate.",
	"",
	"/queue: the prints waiting to start, to prioritise or remove",
	"/help: this message",
].join("\n");

/** A technician whose chat this is, under the same access rules as the web app; null otherwise. */
async function techForChat(env: Env, chatId: string): Promise<UserRow | null> {
	const tech = await env.DB.prepare(
		`SELECT * FROM users WHERE telegram_chat_id = ? AND role = 'technician'`,
	)
		.bind(chatId)
		.first<UserRow>();
	// A linked chat only acts if its account's email is still on an allowed Monash domain (and the
	// role survived re-validation). The demo technician (@demo.local) counts too, but only in demo mode.
	const allowed =
		tech &&
		(emailAllowed(env, tech.email) || (isDemo(env) && tech.email === DEMO_USERS.technician.email));
	return allowed ? tech : null;
}

const say = (env: Env, chatId: string, text: string, extra: Record<string, unknown> = {}) =>
	telegram(env, "sendMessage", {
		chat_id: chatId,
		text: tgText(env, text),
		parse_mode: "HTML",
		...extra,
	}) as Promise<{ message_id: number } | null>;

/** The queue as one message: tap a print to prioritise it (or undo), ✖ to remove it. */
async function queueMessage(env: Env): Promise<{ text: string; buttons: TgButton[][] }> {
	const { results } = await env.DB.prepare(
		`SELECT j.id, j.title, j.previous_priority, u.name AS owner FROM jobs j JOIN users u ON u.id = j.user_id
		 WHERE j.status = 'queued' ORDER BY j.priority DESC, j.queue_pos ASC LIMIT 20`,
	).all<{ id: string; title: string; previous_priority: number | null; owner: string }>();
	if (!results.length) return { text: "<b>Queue</b>\n\nThe queue is empty.", buttons: [] };
	return {
		text:
			"<b>Queue</b>\n\n" +
			results
				.map(
					(j, n) =>
						`${n + 1}. ${esc(j.title)} (${esc(j.owner)})${j.previous_priority !== null ? " ⭐" : ""}`,
				)
				.join("\n") +
			"\n\n⭐ moves a print to the top (tap again to undo). ✖ removes it and emails the student.",
		buttons: results.map((j, n) => [
			{
				text: `${j.previous_priority !== null ? "☆ Undo" : "⭐"} ${n + 1}. ${j.title}`.slice(0, 60),
				callback_data: `${j.previous_priority !== null ? "untop" : "top"}:${j.id}:q`,
			},
			{ text: "✖", callback_data: `cancelask:${j.id}:q` },
		]),
	};
}

/** Remembers which print a "reply with a reason" prompt is about. */
const replyKey = (chatId: string, messageId: number) => `tg_reply:${chatId}:${messageId}`;

tg.post("/webhook", async (c) => {
	if (
		!c.env.TELEGRAM_WEBHOOK_SECRET ||
		c.req.header("x-telegram-bot-api-secret-token") !== c.env.TELEGRAM_WEBHOOK_SECRET
	)
		return c.text("forbidden", 403);
	const u = await c.req.json<Update>();
	const env = c.env;

	if (u.message?.text) {
		const chatId = String(u.message.chat.id);
		const text = u.message.text.trim();
		const m = /^\/start\s+(\S+)/.exec(text);
		if (m) {
			const row = await env.DB.prepare(
				`DELETE FROM telegram_link_codes WHERE code = ? AND expires_at > ? RETURNING user_id`,
			)
				.bind(m[1], now())
				.first<{ user_id: string }>();
			if (row) {
				await env.DB.prepare(`UPDATE users SET telegram_chat_id = ? WHERE id = ?`)
					.bind(chatId, row.user_id)
					.run();
				const user = await env.DB.prepare(`SELECT * FROM users WHERE id = ?`)
					.bind(row.user_id)
					.first<UserRow>();
				await say(
					env,
					chatId,
					`Linked to ${esc(toUser(user!).name)}. New print requests will arrive here with Approve and Reject buttons.\n\n${esc(HELP)}`,
				);
			} else {
				await say(
					env,
					chatId,
					"That link has expired. Get a new one from the web app (Settings → Telegram).",
				);
			}
			return c.json({ ok: true });
		}
		const tech = await techForChat(env, chatId);
		if (!tech) {
			await say(
				env,
				chatId,
				"Hi! Link this chat from the web app: Settings → Telegram → Link Telegram.",
			);
			return c.json({ ok: true });
		}
		// A reply to "why?": reject or cancel with that reason.
		const replyTo = u.message.reply_to_message?.message_id;
		if (replyTo) {
			const key = replyKey(chatId, replyTo);
			const pending = await env.DB.prepare(`DELETE FROM meta WHERE key = ? RETURNING value`)
				.bind(key)
				.first<{ value: string }>();
			if (pending) {
				const { action, jobId } = JSON.parse(pending.value) as { action: string; jobId: string };
				const ctx = ctxOf(c);
				let reply = "Already decided.";
				if (action === "reject") {
					const ok = await rejectJob(c, ctx, jobId, tech.name, text.slice(0, 300));
					reply = ok ? "Rejected ❌ The student gets your reason by email." : reply;
				} else if (action === "cancel") {
					const job = await getJob(env.DB, jobId);
					const r = job
						? await cancelJob(ctx, job, actorOf(tech, job.user_id), text)
						: { ok: false as const, error: "Not found." };
					reply = r.ok ? "Cancelled ✖ The student gets your reason by email." : r.error;
				}
				await say(env, chatId, esc(reply));
				return c.json({ ok: true });
			}
		}
		if (/^\/queue\b/.test(text)) {
			const q = await queueMessage(env);
			await say(env, chatId, q.text, { reply_markup: { inline_keyboard: q.buttons } });
		} else {
			await say(env, chatId, esc(HELP));
		}
		return c.json({ ok: true });
	}

	const cq = u.callback_query;
	if (cq?.data && cq.message) {
		const chatId = String(cq.message.chat.id);
		const messageId = cq.message.message_id;
		const tech = await techForChat(env, chatId);
		if (!tech) {
			await telegram(env, "answerCallbackQuery", {
				callback_query_id: cq.id,
				text: "This chat isn't linked to a technician account.",
			});
			return c.json({ ok: true });
		}
		const [action, jobId = "", arg] = cq.data.split(":");
		const fromQueue = arg === "q";
		const ctx = ctxOf(c);
		const job = jobId ? await getJob(env.DB, jobId) : null;
		const by = job ? actorOf(tech, job.user_id) : null;
		const setButtons = (rows: TgButton[][]) =>
			telegram(env, "editMessageReplyMarkup", {
				chat_id: chatId,
				message_id: messageId,
				reply_markup: { inline_keyboard: rows },
			});
		/** Show the tapped message's current state: the queue list, or the print's live message. */
		const showCurrent = async () => {
			if (fromQueue) {
				const q = await queueMessage(env);
				await telegram(env, "editMessageText", {
					chat_id: chatId,
					message_id: messageId,
					text: tgText(env, q.text),
					parse_mode: "HTML",
					reply_markup: { inline_keyboard: q.buttons },
				});
			} else {
				const fresh = await getJob(env.DB, jobId);
				if (fresh) await renderJobMessage(env, fresh, [{ chatId, messageId }], c.get("appUrl"));
			}
		};
		const askWhy = async (kind: "reject" | "cancel", prompt: string) => {
			const msg = await say(env, chatId, prompt, {
				reply_markup: { force_reply: true, input_field_placeholder: "Reason for the student" },
			});
			if (msg)
				await env.DB.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)`)
					.bind(replyKey(chatId, msg.message_id), JSON.stringify({ action: kind, jobId }))
					.run();
		};

		let answer = "Already done.";
		let refresh = true; // redraw the tapped message afterwards
		if (!job || !by) {
			answer = "That print no longer exists.";
			refresh = false;
		} else if (action === "approve") {
			refresh = false; // the approval message is rewritten by the approval itself
			if (await approveJob(c, ctx, jobId, tech.id, tech.name)) answer = "Approved ✅";
			else answer = "Already decided.";
		} else if (action === "reject") {
			refresh = false;
			answer = (await rejectJob(c, ctx, jobId, tech.name, "")) ? "Rejected ❌" : "Already decided.";
		} else if (action === "rejectwhy") {
			refresh = false;
			if (job.status !== "pending_approval") answer = "Already decided.";
			else {
				await askWhy(
					"reject",
					`Why not approve <b>${esc(job.title)}</b>? Reply to this message with the reason for ${esc(job.owner_name)}.`,
				);
				answer = "Reply with the reason.";
			}
		} else if (action === "collect") {
			// From "Ready to collect" (handed over straight away) or from a held print.
			const ok =
				(await clearBed(ctx, jobId, tech.id, true)) ||
				(await handOver(ctx, jobId, tech.id, tech.name));
			if (ok) answer = "Handed to the student 🤝";
		} else if (action === "hold") {
			if (await clearBed(ctx, jobId, tech.id))
				answer = "Printer freed. The student is emailed to pick it up at the lab.";
		} else if (action === "started") {
			const manual = job.printer_mode === "tech_manual" || job.printer_mode === "student_self";
			if (manual && (await startPrinting(ctx, jobId, `marked by ${tech.name}`)))
				answer = "Marked as printing ▶️";
			else answer = "It isn't waiting to start any more.";
		} else if (action === "finished") {
			const manual = job.printer_mode === "tech_manual" || job.printer_mode === "student_self";
			if (manual && job.status === "printing" && (await finishJob(ctx, jobId, "done", 1)))
				answer = "Marked as finished ✅";
		} else if (action === "failask") {
			refresh = false;
			answer = "Roughly how far did it get?";
			await setButtons([
				[25, 50, 75, 100].map((n) => ({ text: `${n}%`, callback_data: `failpct:${jobId}:${n}` })),
				[{ text: "↩ Back", callback_data: `back:${jobId}` }],
			]);
		} else if (action === "failpct") {
			const r = await markFailed(ctx, job, by, Number(arg) / 100);
			answer = r.ok ? "Marked as failed ❌ The student is emailed." : r.error;
		} else if (action === "cancelask") {
			refresh = false;
			answer = job.status === "printing" ? "Stop and cancel this print?" : "Cancel this print?";
			await setButtons([
				[{ text: "✖ Yes, cancel it", callback_data: `cancelyes:${jobId}${fromQueue ? ":q" : ""}` }],
				[
					{
						text: "✍️ Cancel with a reason…",
						callback_data: `cancelwhy:${jobId}${fromQueue ? ":q" : ""}`,
					},
				],
				[{ text: "↩ Back", callback_data: `back:${jobId}${fromQueue ? ":q" : ""}` }],
			]);
		} else if (action === "cancelyes") {
			const r = await cancelJob(ctx, job, by, "");
			answer = r.ok ? "Cancelled ✖ The student is emailed." : r.error;
		} else if (action === "cancelwhy") {
			await askWhy(
				"cancel",
				`Why cancel <b>${esc(job.title)}</b>? Reply to this message with the reason for ${esc(job.owner_name)}.`,
			);
			answer = "Reply with the reason.";
		} else if (action === "back") {
			answer = " ";
		} else if (action === "clear") {
			const p = await env.DB.prepare(`SELECT * FROM printers WHERE current_job_id = ?`)
				.bind(jobId)
				.first<PrinterRow>();
			if (p && p.status === "awaiting_clear") {
				await clearPlate(ctx, p, tech.id);
				answer = `Plate cleared on ${p.name} 🧹`;
			}
		} else if (action === "again") {
			const r = await requeue(ctx, jobId);
			if (r === "ok") {
				if (!by.isOwner) ctx.bg(notifyStudent(env, jobId, "requeued", ctx.appUrl));
				answer = "Sent to print again 🔁";
			} else
				answer =
					r === "plate"
						? "Clear the plate first."
						: r === "limit"
							? "The student already has the most prints waiting."
							: "It can't be printed again.";
		} else if (action === "top" || action === "untop") {
			const err = await movePriority(ctx, jobId, action === "top" ? "top" : "undo_top");
			answer = err ?? (action === "top" ? "Moved to the top ⭐" : "Back to its old place");
		} else {
			answer = "That button is from an older version. Use the web app.";
			refresh = false;
		}
		if (refresh) await showCurrent();
		await telegram(env, "answerCallbackQuery", { callback_query_id: cq.id, text: answer });
	}
	return c.json({ ok: true });
});

const actorOf = (tech: UserRow, ownerId: string): Actor => ({
	id: tech.id,
	name: tech.name,
	isOwner: tech.id === ownerId,
	isTech: true,
});
