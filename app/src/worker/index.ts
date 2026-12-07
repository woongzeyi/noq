import { Hono } from "hono";
import {
	DEMO_USERS,
	consumeLoginToken,
	createLoginToken,
	emailAllowed,
	endSession,
	findOrCreateUser,
	isDemo,
	loadUser,
	startSession,
	toUser,
	type AppEnv,
} from "./auth.ts";
import { ensureSchema } from "./db.ts";
import { seedDemoIfEmpty } from "./demo.ts";
import { emailConfigured, sendEmail, telegramConfigured } from "./notify.ts";
import { admin } from "./routes/admin.ts";
import { bridge } from "./routes/bridge.ts";
import { jobs } from "./routes/jobs.ts";
import { tg } from "./routes/telegram.ts";
import { tick } from "./scheduler.ts";
import { ensureTelegramWebhook } from "./telegram-webhook.ts";

const app = new Hono<AppEnv>().basePath("/api");

app.onError((err, c) => {
	console.error(err);
	return c.json({ error: "Something went wrong on the server." }, 500);
});

app.use(async (c, next) => {
	await ensureSchema(c.env.DB);
	if (isDemo(c.env)) await seedDemoIfEmpty(c.env);
	const appUrl = new URL(c.req.url).origin;
	c.set("appUrl", appUrl);
	// Remember the public URL so cron-triggered notifications can link back.
	c.executionCtx.waitUntil(
		c.env.DB.prepare(
			`INSERT INTO meta (key, value) VALUES ('app_url', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
		)
			.bind(appUrl)
			.run(),
	);
	c.executionCtx.waitUntil(
		ensureTelegramWebhook(c.env).catch((e) => console.error("telegram webhook", e)),
	);
	// Only the live site has a Cron Trigger. Staging and branch sites run the scheduler from requests, at most once a minute.
	if (c.env.SITE !== "live") c.executionCtx.waitUntil(requestTick(c.env, appUrl, c.executionCtx));
	await next();
});

app.route("/bridge", bridge);
app.use(loadUser);
app.route("/telegram", tg);

app.get("/config", (c) =>
	c.json({
		demo: isDemo(c.env),
		email: emailConfigured(c.env),
		telegram: telegramConfigured(c.env) && !!c.env.TELEGRAM_BOT_USERNAME,
		ai: !!(c.env.ILMU_API_KEY && c.env.ILMU_API_BASE && c.env.ILMU_MODEL),
	}),
);

app.get("/me", (c) => {
	const u = c.get("user");
	return c.json({ user: u ? toUser(u) : null });
});

app.post("/auth/request", async (c) => {
	const { email } = await c.req.json<{ email: string }>().catch(() => ({ email: "" }));
	const clean = (email || "").trim().toLowerCase();
	if (!clean) return c.json({ error: "Email is required." }, 400);
	if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(clean))
		return c.json({ error: "Enter a valid email address." }, 400);
	if (!emailAllowed(c.env, clean))
		return c.json(
			{ error: "Sign in with your @student.monash.edu or @monash.edu email address." },
			400,
		);
	const token = await createLoginToken(c.env, clean);
	const link = `${c.get("appUrl")}/api/auth/verify?token=${encodeURIComponent(token)}`;
	const sent = await sendEmail(c.env, {
		to: clean,
		subject: "Your sign-in link",
		heading: "Sign in to makerspace printing",
		lines: ["Tap the button to sign in. The link works once and expires in 20 minutes."],
		button: { label: "Sign in", url: link },
	});
	// Without email set up, the demo deployment shows the link directly so it can still be tried.
	if (!sent && isDemo(c.env)) return c.json({ ok: true, devLink: link });
	if (!sent)
		return c.json(
			{ error: "Couldn't send the email. Ask the lab technician to check the email setup." },
			503,
		);
	return c.json({ ok: true });
});

app.get("/auth/verify", async (c) => {
	const email = await consumeLoginToken(c.env, c.req.query("token") || "");
	if (!email) return c.redirect("/login?error=expired");
	const user = await findOrCreateUser(c.env, email);
	await startSession(c, user.id);
	return c.redirect("/");
});

app.post("/auth/demo", async (c) => {
	if (!isDemo(c.env)) return c.json({ error: "Demo logins are off." }, 403);
	const { as } = await c.req.json<{ as: keyof typeof DEMO_USERS }>();
	const d = DEMO_USERS[as];
	if (!d) return c.json({ error: "Unknown demo user." }, 400);
	// Demo accounts only exist in demo mode; findOrCreateUser would otherwise create
	// a @demo.local account on a real deployment.
	if (!Object.values(DEMO_USERS).some((x) => x.email === d.email))
		return c.json({ error: "Unknown demo user." }, 400);
	const user = await findOrCreateUser(c.env, d.email, d.name);
	await startSession(c, user.id);
	return c.json({ user: toUser(user) });
});

app.post("/auth/logout", async (c) => {
	await endSession(c);
	return c.json({ ok: true });
});

app.patch("/me", async (c) => {
	const u = c.get("user");
	if (!u) return c.json({ error: "Please sign in." }, 401);
	const { name, emailAlerts } = await c.req.json<{ name?: string; emailAlerts?: boolean }>();
	if (typeof emailAlerts === "boolean") {
		if (u.role !== "technician")
			return c.json({ error: "Only lab technicians get alerts by email." }, 403);
		await c.env.DB.prepare(`UPDATE users SET email_alerts = ? WHERE id = ?`)
			.bind(emailAlerts ? 1 : 0, u.id)
			.run();
	}
	if (name === undefined && typeof emailAlerts === "boolean") return c.json({ ok: true });
	if (!name?.trim()) return c.json({ error: "Name can't be empty." }, 400);
	await c.env.DB.prepare(`UPDATE users SET name = ?, name_set = 1 WHERE id = ?`)
		.bind(name.trim().slice(0, 60), u.id)
		.run();
	return c.json({ ok: true });
});

app.route("/jobs", jobs);
app.route("/", admin);

app.all("*", (c) => c.json({ error: "Not found." }, 404));

async function requestTick(
	env: Env,
	appUrl: string,
	ctx: { waitUntil(p: Promise<unknown>): void },
): Promise<void> {
	const now = Date.now();
	// Claim this minute atomically so concurrent requests don't tick twice.
	const claimed = await env.DB.prepare(
		`INSERT INTO meta (key, value) VALUES ('request_tick', ?1)
		 ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE CAST(meta.value AS INTEGER) <= ?1 - 60000`,
	)
		.bind(String(now))
		.run();
	if (!claimed.meta.changes) return;
	await tick({ env, appUrl, bg: (p) => ctx.waitUntil(p) });
}

export default {
	fetch: app.fetch,
	async scheduled(_event, env, ctx) {
		await ensureSchema(env.DB);
		ctx.waitUntil(ensureTelegramWebhook(env).catch((e) => console.error("telegram webhook", e)));
		const row = await env.DB.prepare(`SELECT value FROM meta WHERE key = 'app_url'`).first<{
			value: string;
		}>();
		await tick({ env, appUrl: row?.value ?? "", bg: (p) => ctx.waitUntil(p) });
	},
} satisfies ExportedHandler<Env>;
