// Points each site's Telegram bot at that site by itself, so nobody has to press "Connect bot" after a deploy.
// It runs on requests and on the live site's cron, and only calls Telegram when the site's address, bot token
// or webhook secret has changed since the last time (remembered in the meta table).

import { telegram, telegramConfigured } from "./notify.ts";

/** Tells Telegram to deliver this bot's updates to `url`. */
export async function setTelegramWebhook(env: Env, url: string): Promise<boolean> {
	return !!(await telegram(env, "setWebhook", {
		url,
		secret_token: env.TELEGRAM_WEBHOOK_SECRET,
		allowed_updates: ["message", "callback_query"],
	}));
}

/** What the webhook was last set up with: the URL and a hash of the token and secret, never the secrets themselves. */
async function fingerprint(env: Env, url: string): Promise<string> {
	const bytes = new TextEncoder().encode(
		`${env.TELEGRAM_BOT_TOKEN}\n${env.TELEGRAM_WEBHOOK_SECRET}`,
	);
	const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
	return `${url} ${[...hash.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

// Per isolate: skips the database read once this isolate has seen the webhook in place,
// and waits a minute between attempts when Telegram refuses.
let done = "";
let lastFailure = 0;

export function webhookUrl(env: Env): string | null {
	return env.PUBLIC_URL ? `${env.PUBLIC_URL}/api/telegram/webhook` : null;
}

export async function rememberWebhook(env: Env, url: string): Promise<void> {
	const want = await fingerprint(env, url);
	await env.DB.prepare(
		`INSERT INTO meta (key, value) VALUES ('telegram_webhook', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
	)
		.bind(want)
		.run();
	done = want;
}

export async function ensureTelegramWebhook(env: Env): Promise<void> {
	const url = webhookUrl(env);
	if (!url || !telegramConfigured(env) || !env.TELEGRAM_WEBHOOK_SECRET) return;
	const want = await fingerprint(env, url);
	if (done === want || Date.now() - lastFailure < 60_000) return;
	const row = await env.DB.prepare(`SELECT value FROM meta WHERE key = 'telegram_webhook'`).first<{
		value: string;
	}>();
	if (row?.value === want) {
		done = want;
		return;
	}
	if (!(await setTelegramWebhook(env, url))) {
		lastFailure = Date.now();
		return;
	}
	await rememberWebhook(env, url);
}

/** For tests: forget what this isolate has already done. */
export function resetWebhookCache(): void {
	done = "";
	lastFailure = 0;
}
