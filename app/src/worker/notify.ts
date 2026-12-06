// Notifications: Telegram for technicians, email for students.
// Both include the plate preview (docs/PROJECT.md section 5.9).

import type { TechAlert } from "../shared/types.ts";
import { fmtDuration, getJob, getSettings, safeJson, technicians, type JobJoinRow } from "./db.ts";

export const esc = (s: string) =>
	s.replace(
		/[&<>"']/g,
		(c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
	);

/** Staging shares its keys and inboxes with real people, so its emails and bot messages say where they're from. */
export const isStaging = (env: Env) => env.SITE === "staging";

async function previewBytes(env: Env, job: JobJoinRow): Promise<Uint8Array | null> {
	if (!job.preview_key) return null;
	const obj = await env.FILES.get(job.preview_key);
	return obj ? new Uint8Array(await obj.arrayBuffer()) : null;
}

// ---------------------------------------------------------------- email

export interface EmailMessageInput {
	to: string;
	subject: string;
	heading: string;
	lines: string[];
	button?: { label: string; url: string };
	preview?: Uint8Array | null;
}

/**
 * Emails need EMAIL_FROM plus one provider's API key (a secret):
 * - AGENTMAIL_API_KEY: AgentMail. EMAIL_FROM is the AgentMail inbox it sends from, e.g. name@agentmail.to.
 * - RESEND_API_KEY: Resend. EMAIL_FROM is an address on a domain verified with Resend. Used if both are set.
 */
export function emailConfigured(env: Env): boolean {
	return !!(env.EMAIL_FROM && (env.RESEND_API_KEY || env.AGENTMAIL_API_KEY));
}

function base64(bytes: Uint8Array): string {
	let s = "";
	for (let i = 0; i < bytes.length; i += 0x8000)
		s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(s);
}

export async function sendEmail(env: Env, msg: EmailMessageInput): Promise<boolean> {
	if (isStaging(env)) msg = { ...msg, subject: `[STAGING] ${msg.subject}` };
	const html = `<!doctype html><html><body style="margin:0;background:#f4f4f5;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#18181b">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px">
<table role="presentation" width="480" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;padding:24px">
<tr><td style="font-size:13px;color:#71717a;padding-bottom:8px">Makerspace 3D printing</td></tr>
<tr><td style="font-size:20px;font-weight:600;padding-bottom:12px">${esc(msg.heading)}</td></tr>
${msg.preview ? `<tr><td style="padding-bottom:16px"><img src="cid:plate-preview" alt="Preview of your print on the plate" width="432" style="width:100%;max-width:432px;border-radius:8px;background:#e4e4e7;display:block"></td></tr>` : ""}
${msg.lines.map((l) => `<tr><td style="font-size:15px;line-height:1.5;padding-bottom:8px">${esc(l)}</td></tr>`).join("")}
${msg.button ? `<tr><td style="padding-top:12px"><a href="${esc(msg.button.url)}" style="display:inline-block;background:#18181b;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-size:15px">${esc(msg.button.label)}</a></td></tr>` : ""}
</table></td></tr></table></body></html>`;
	const text = [
		msg.heading,
		"",
		...msg.lines,
		msg.button ? `\n${msg.button.label}: ${msg.button.url}` : "",
	].join("\n");

	if (!emailConfigured(env)) {
		console.log(`[email not configured] to=${msg.to} subject=${msg.subject}\n${text}`);
		return false;
	}
	// Demo accounts (@demo.local) have no mailbox: sending would only bounce, use up the daily allowance
	// and hurt the sender's reputation.
	if (/\.local$/i.test(msg.to)) {
		console.log(`[email skipped: demo address] to=${msg.to} subject=${msg.subject}`);
		return false;
	}
	const preview = msg.preview
		? {
				content: base64(msg.preview),
				filename: "plate-preview.png",
				content_type: "image/png",
				content_id: "plate-preview",
			}
		: null;
	// Both embed the preview as an inline attachment (cid:plate-preview), so it shows even when remote images are blocked.
	const request = env.RESEND_API_KEY
		? {
				url: "https://api.resend.com/emails",
				key: env.RESEND_API_KEY,
				body: {
					from: `Makerspace Printing <${env.EMAIL_FROM}>`,
					to: [msg.to],
					subject: msg.subject,
					html,
					text,
					attachments: preview ? [preview] : undefined,
				},
			}
		: {
				url: `https://api.agentmail.to/v0/inboxes/${encodeURIComponent(env.EMAIL_FROM)}/messages/send`,
				key: env.AGENTMAIL_API_KEY,
				body: {
					to: [msg.to],
					subject: msg.subject,
					html,
					text,
					attachments: preview ? [{ ...preview, content_disposition: "inline" }] : undefined,
				},
			};
	try {
		const res = await fetch(request.url, {
			method: "POST",
			headers: { authorization: `Bearer ${request.key}`, "content-type": "application/json" },
			signal: AbortSignal.timeout(10_000),
			body: JSON.stringify(request.body),
		});
		if (!res.ok) {
			console.error("email send failed", res.status, (await res.text()).slice(0, 300));
			return false;
		}
		return true;
	} catch (e) {
		console.error("email send failed", e instanceof Error ? e.message : e);
		return false;
	}
}

// ---------------------------------------------------------------- telegram

export function telegramConfigured(env: Env): boolean {
	return !!env.TELEGRAM_BOT_TOKEN;
}

export async function telegram(
	env: Env,
	method: string,
	body: Record<string, unknown> | FormData,
): Promise<any> {
	if (!telegramConfigured(env)) return null;
	const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
		method: "POST",
		...(body instanceof FormData
			? { body }
			: { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
	});
	const data = (await res.json().catch(() => null)) as {
		ok: boolean;
		result?: unknown;
		description?: string;
	} | null;
	if (!data?.ok) console.error(`telegram ${method} failed`, data?.description);
	return data?.result ?? null;
}

/** Telegram HTML with a bold [STAGING] line on top when it comes from the staging site. */
export function tgText(env: Env, html: string): string {
	return isStaging(env) ? `<b>[STAGING]</b>\n${html}` : html;
}

/** Sends a photo (or plain text if there's no preview) with optional inline buttons. */
async function sendPhotoMessage(
	env: Env,
	chatId: string,
	caption: string,
	photo: Uint8Array | null,
	buttons?: { text: string; callback_data?: string; url?: string }[][],
): Promise<{ message_id: number } | null> {
	const replyMarkup = buttons ? JSON.stringify({ inline_keyboard: buttons }) : undefined;
	caption = tgText(env, caption);
	if (photo) {
		const form = new FormData();
		form.set("chat_id", chatId);
		form.set("caption", caption.slice(0, 1024));
		form.set("parse_mode", "HTML");
		form.set("photo", new Blob([photo], { type: "image/png" }), "plate.png");
		if (replyMarkup) form.set("reply_markup", replyMarkup);
		return telegram(env, "sendPhoto", form);
	}
	return telegram(env, "sendMessage", {
		chat_id: chatId,
		text: caption,
		parse_mode: "HTML",
		...(replyMarkup ? { reply_markup: JSON.parse(replyMarkup) } : {}),
	});
}

function jobCaption(job: JobJoinRow, headline: string): string {
	const ai = safeJson<{ summary: string; warnings: string[] } | null>(job.ai, null);
	const lines = [
		`<b>${esc(headline)}</b>`,
		``,
		`<b>${esc(job.title)}</b> by ${esc(job.owner_name)}`,
		`${fmtDuration(job.est_seconds)} · ${job.est_grams.toFixed(1)} g ${esc(job.material)} · sliced for ${esc(job.printer_model || "unknown printer")}`,
	];
	if (job.note) lines.push(`Note: ${esc(job.note)}`);
	if (ai?.warnings.length) lines.push(``, `⚠️ ${ai.warnings.map(esc).join("\n⚠️ ")}`);
	else if (ai?.summary) lines.push(``, `✅ ${esc(ai.summary)}`);
	return lines.join("\n");
}

/** Approval request to every technician with Telegram linked. */
export async function notifyApprovalRequest(
	env: Env,
	jobId: string,
	appUrl: string,
): Promise<void> {
	const job = await getJob(env.DB, jobId);
	if (!job || !telegramConfigured(env)) return;
	const photo = await previewBytes(env, job);
	const sent: { chatId: string; messageId: number }[] = [];
	for (const t of await technicians(env.DB)) {
		if (!t.telegram_chat_id) continue;
		const msg = await sendPhotoMessage(
			env,
			t.telegram_chat_id,
			jobCaption(job, "New print to approve"),
			photo,
			[
				[
					{ text: "✅ Approve", callback_data: `approve:${job.id}` },
					{ text: "❌ Reject", callback_data: `reject:${job.id}` },
				],
				[{ text: "Open in web app", url: `${appUrl}/tech/approvals` }],
			],
		);
		if (msg) sent.push({ chatId: t.telegram_chat_id, messageId: msg.message_id });
	}
	await env.DB.prepare(`UPDATE jobs SET telegram_messages = ? WHERE id = ?`)
		.bind(JSON.stringify(sent), job.id)
		.run();
}

/** Replaces the buttons on earlier approval messages once someone has decided. */
export async function closeApprovalMessages(
	env: Env,
	jobId: string,
	outcome: string,
): Promise<void> {
	const job = await getJob(env.DB, jobId);
	if (!job || !telegramConfigured(env)) return;
	const sent = safeJson<{ chatId: string; messageId: number }[]>(job.telegram_messages, []);
	const caption = tgText(env, `${jobCaption(job, "Print request")}\n\n<b>${esc(outcome)}</b>`);
	await Promise.all(sent.map((m) => editMessage(env, m.chatId, m.messageId, caption, [])));
}

/** Rewrite a message the bot sent (photo caption, or text when there was no preview) and its buttons. */
async function editMessage(
	env: Env,
	chatId: string,
	messageId: number,
	caption: string,
	buttons: TgButton[][],
): Promise<void> {
	const reply_markup = { inline_keyboard: buttons };
	const r = await telegram(env, "editMessageCaption", {
		chat_id: chatId,
		message_id: messageId,
		caption: caption.slice(0, 1024),
		parse_mode: "HTML",
		reply_markup,
	});
	// Text-only messages (no preview) need editMessageText instead.
	if (!r)
		await telegram(env, "editMessageText", {
			chat_id: chatId,
			message_id: messageId,
			text: caption,
			parse_mode: "HTML",
			reply_markup,
		});
}

/** How recently an approval counts as "this is the same moment", so its message is reused. */
const SAME_MOMENT_MS = 2 * 60_000;

/**
 * A print approved and sent straight to a Technician prints printer: turn each technician's approval
 * message into "Please start this print" instead of sending another. Returns the chats it edited.
 */
async function reuseApprovalMessages(
	env: Env,
	job: NonNullable<Awaited<ReturnType<typeof getJob>>>,
	headline: string,
	extra: string | undefined,
	buttons: TgButton[][] | undefined,
): Promise<Set<string>> {
	const done = new Set<string>();
	const sent = safeJson<{ chatId: string; messageId: number }[]>(job.telegram_messages, []);
	if (!sent.length) return done;
	const approved = await env.DB.prepare(
		`SELECT message, created_at FROM events WHERE job_id = ? AND type = 'approved' ORDER BY created_at DESC LIMIT 1`,
	)
		.bind(job.id)
		.first<{ message: string; created_at: number }>();
	if (!approved || Date.now() - approved.created_at > SAME_MOMENT_MS) return done;
	const caption = tgText(
		env,
		jobCaption(job, headline) +
			`\n\n<i>${esc(approved.message)}</i>` +
			(extra ? `\n${esc(extra)}` : ""),
	);
	for (const m of sent) {
		await editMessage(env, m.chatId, m.messageId, caption, buttons ?? []);
		done.add(m.chatId);
	}
	return done;
}

/** Any other technician alert (failure, manual print to start, low filament), if that kind is switched on. */
export async function notifyTechnicians(
	env: Env,
	kind: TechAlert,
	headline: string,
	jobId?: string,
	extra?: string,
	buttons?: TgButton[][],
): Promise<void> {
	if (!telegramConfigured(env)) return;
	if (!(await getSettings(env.DB)).techAlerts[kind]) {
		// No new message, but keep the one already in the chat true (and its buttons).
		if (jobId) await refreshJobMessages(env, jobId);
		return;
	}
	const job = jobId ? await getJob(env.DB, jobId) : null;
	const edited =
		job && kind === "manualStart"
			? await reuseApprovalMessages(env, job, headline, extra, buttons)
			: new Set<string>();
	const photo = job ? await previewBytes(env, job) : null;
	const caption =
		(job ? jobCaption(job, headline) : `<b>${esc(headline)}</b>`) +
		(extra ? `\n\n${esc(extra)}` : "");
	// The print's earlier message loses its buttons: from now on the new one is the live one.
	const earlier = job ? safeJson<SentMessage[]>(job.telegram_messages, []) : [];
	const kept = earlier.filter((m) => edited.has(m.chatId));
	for (const m of earlier)
		if (!edited.has(m.chatId))
			await telegram(env, "editMessageReplyMarkup", {
				chat_id: m.chatId,
				message_id: m.messageId,
				reply_markup: { inline_keyboard: [] },
			});
	const sent: SentMessage[] = [...kept];
	for (const t of await technicians(env.DB)) {
		if (!t.telegram_chat_id || edited.has(t.telegram_chat_id)) continue;
		const msg = await sendPhotoMessage(env, t.telegram_chat_id, caption, photo, buttons);
		if (msg) sent.push({ chatId: t.telegram_chat_id, messageId: msg.message_id });
	}
	if (job)
		await env.DB.prepare(`UPDATE jobs SET telegram_messages = ? WHERE id = ?`)
			.bind(JSON.stringify(sent), job.id)
			.run();
}

type SentMessage = { chatId: string; messageId: number };

/** What the technicians' message about a print says, and which buttons it has, at each status. */
function liveMessage(
	job: JobJoinRow,
	appUrl: string,
): { headline: string; buttons: TgButton[][] } | null {
	const on = job.printer_name ?? "the printer";
	const manual = job.printer_mode === "tech_manual" || job.printer_mode === "student_self";
	const noLinks = (rows: TgButton[][]) =>
		appUrl ? rows : rows.filter((r) => r.every((b) => !b.url));
	switch (job.status) {
		case "pending_approval":
			return null; // handled by the approval message itself
		case "queued":
			return { headline: "Back in the queue", buttons: [] };
		case "assigned":
			return job.printer_mode === "tech_manual"
				? {
						headline: `Please start this print on ${on}`,
						buttons: noLinks(manualStartButtons(job.id, appUrl)),
					}
				: { headline: `Sending to ${on}`, buttons: [] };
		case "slot_offered":
			return { headline: `${job.owner_name}'s turn on ${on}`, buttons: [] };
		case "printing":
			return {
				headline: `Printing on ${on}`,
				buttons: manual ? noLinks(manualRunningButtons(job.id, appUrl)) : [],
			};
		case "done":
			return { headline: `Ready to collect: ${job.title}`, buttons: collectButtons(job.id) };
		case "held":
			return {
				headline: "Waiting at the lab",
				buttons: [[{ text: "🤝 Handed to student", callback_data: `collect:${job.id}` }]],
			};
		case "collected":
			return { headline: "Collected ✅", buttons: [] };
		case "failed":
			return { headline: "Failed", buttons: [] };
		case "cancelled":
			return { headline: "Cancelled", buttons: [] };
		default:
			return null;
	}
}

/**
 * The print changed somewhere else (the web app, the student, the scheduler): rewrite the
 * technicians' latest Telegram message about it to say so, with the buttons that still make sense.
 * Edits don't ping anyone; new alerts (ready to collect, failed) still come as new messages.
 */
export async function refreshJobMessages(env: Env, jobId: string, appUrl = ""): Promise<void> {
	if (!telegramConfigured(env)) return;
	const job = await getJob(env.DB, jobId);
	if (!job) return;
	const sent = safeJson<SentMessage[]>(job.telegram_messages, []);
	const live = liveMessage(job, appUrl || env.PUBLIC_URL || "");
	if (!sent.length || !live) return;
	const last = await env.DB.prepare(
		`SELECT message FROM events WHERE job_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
	)
		.bind(jobId)
		.first<{ message: string }>();
	const caption = tgText(
		env,
		jobCaption(job, live.headline) + (last ? `\n\n<i>${esc(last.message)}</i>` : ""),
	);
	await Promise.all(
		sent.map((m) => editMessage(env, m.chatId, m.messageId, caption, live.buttons)),
	);
}

export type TgButton = { text: string; callback_data?: string; url?: string };

/** Technician prints: start it from Telegram, or open the print to download the file. */
export const manualStartButtons = (jobId: string, appUrl: string): TgButton[][] => [
	[{ text: "▶️ I've started it", callback_data: `started:${jobId}` }],
	[{ text: "Open in web app (download file)", url: `${appUrl}/jobs/${jobId}` }],
];

/** A manual print that's running: finish it here; a failure needs a reason and how far it got, so that's on the web. */
export const manualRunningButtons = (jobId: string, appUrl: string): TgButton[][] => [
	[{ text: "✅ Finished", callback_data: `finished:${jobId}` }],
	[{ text: "It failed… (open web app)", url: `${appUrl}/jobs/${jobId}` }],
];

/** Buttons on a "Ready to collect" alert: the same two choices as on the job page. */
export const collectButtons = (jobId: string) => [
	[
		{ text: "🤝 Handed to student", callback_data: `collect:${jobId}` },
		{ text: "📥 Took it off the plate", callback_data: `hold:${jobId}` },
	],
];

// ---------------------------------------------------------------- student emails

/** The recorded reason when a technician removes a print without giving one. */
export const TECH_REMOVED = "Removed by the lab technician";

export type StudentNotice =
	| "approved"
	| "rejected"
	| "printing"
	| "slot_offered"
	| "done"
	| "failed"
	| "slot_expired"
	| "removed"
	| "held";

export async function notifyStudent(
	env: Env,
	jobId: string,
	kind: StudentNotice,
	appUrl: string,
): Promise<void> {
	const job = await getJob(env.DB, jobId);
	if (!job) return;
	const preview = await previewBytes(env, job);
	const where = job.printer_name ? ` on ${job.printer_name}` : "";
	const link = { label: "View your print", url: `${appUrl}/jobs/${job.id}` };
	const copy: Record<StudentNotice, { subject: string; heading: string; lines: string[] }> = {
		approved: {
			subject: `Approved: ${job.title}`,
			heading: "Your print was approved",
			lines: [`"${job.title}" is in the queue. We'll email you when it starts.`],
		},
		rejected: {
			subject: `Not approved: ${job.title}`,
			heading: "Your print wasn't approved",
			lines: [
				`"${job.title}" was not approved by the lab technician.`,
				job.reject_reason ? `Reason: ${job.reject_reason}` : "",
			].filter(Boolean),
		},
		printing: {
			subject: `Printing: ${job.title}`,
			heading: "Your print has started",
			lines: [
				`"${job.title}" is printing${where}. Estimated time: ${fmtDuration(job.est_seconds)}.`,
			],
		},
		slot_offered: {
			subject: `Your turn: ${job.title}`,
			heading: "It's your turn to print",
			lines: [
				`Go to the lab and start "${job.title}"${where}.`,
				job.slot_expires_at
					? `Start it before ${new Date(job.slot_expires_at).toLocaleTimeString("en-MY", { timeZone: "Asia/Kuala_Lumpur", hour: "2-digit", minute: "2-digit" })}, then tap "I've started it" in the app. If you don't, the slot goes to the next person.`
					: "",
				"Collect your print as soon as it finishes.",
			].filter(Boolean),
		},
		done: {
			subject: `Ready to collect: ${job.title}`,
			heading: "Your print is ready to collect",
			lines: [
				`"${job.title}" finished${where}.`,
				"Please collect it soon. The next person's print can't start until the plate is cleared. Tap \"Collected\" in the app when you have it.",
			],
		},
		failed: {
			subject: `Print failed: ${job.title}`,
			heading: "Your print failed",
			lines: [
				`"${job.title}" stopped${where}${job.failure_reason ? `: ${job.failure_reason}` : "."}`,
				"You can put it back in the queue from the app with one tap.",
			],
		},
		held: {
			subject: `Pick up at the lab: ${job.title}`,
			heading: "Your print is waiting at the lab",
			lines: [
				`"${job.title}" finished${where}, and the lab technician has taken it off the printer to keep it safe.`,
				'Go to the lab and ask the technician for it. If you find it yourself, tap "Collected" in the app.',
			],
		},
		removed: {
			subject: job.started_at
				? `Cancelled by the lab: ${job.title}`
				: `Removed from the queue: ${job.title}`,
			heading: job.started_at
				? "The lab technician cancelled your print"
				: "Your print was taken out of the queue",
			lines: [
				!job.started_at
					? `The lab technician removed "${job.title}" from the queue, so it won't be printed.`
					: (job.progress ?? 0) < 1
						? `The lab technician stopped "${job.title}" while it was printing${where}.`
						: `The lab technician cancelled "${job.title}" after it finished, so it won't be kept for you to collect.`,
				job.failure_reason && job.failure_reason !== TECH_REMOVED
					? `Reason: ${job.failure_reason}`
					: "",
				"Ask at the lab if you're not sure why. You can upload it again from the app.",
			].filter(Boolean),
		},
		slot_expired: {
			subject: `Slot missed: ${job.title}`,
			heading: "Your print slot expired",
			lines: [
				`You didn't start "${job.title}" in time, so it's back in the queue. We'll offer you the next free printer.`,
			],
		},
	};
	const c = copy[kind];
	await sendEmail(env, { to: job.owner_email, ...c, button: link, preview });
}
