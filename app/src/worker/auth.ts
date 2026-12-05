import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { User } from "../shared/types.ts";
import { newId, now, randomToken, sha256, type UserRow } from "./db.ts";

export type AppEnv = { Bindings: Env; Variables: { user: UserRow | null; appUrl: string } };

const SESSION_COOKIE = "session";
const SESSION_DAYS = 30;
const LOGIN_TOKEN_MINUTES = 20;

export const DEMO_USERS = {
	student: { email: "student@demo.local", name: "Demo Student" },
	student2: { email: "student2@demo.local", name: "Demo Student 2" },
	technician: { email: "technician@demo.local", name: "Demo Technician" },
} as const;

export function toUser(u: UserRow): User {
	return { id: u.id, email: u.email, name: u.name, role: u.role, telegramLinked: !!u.telegram_chat_id, nameSet: !!u.name_set };
}

export function isDemo(env: Env): boolean {
	return env.DEMO_MODE === "true";
}

export function emailAllowed(env: Env, email: string): boolean {
	const domain = env.ALLOWED_EMAIL_DOMAIN?.trim().toLowerCase();
	if (!domain) return true;
	return email.endsWith(`@${domain}`) || technicianEmails(env).includes(email);
}

function technicianEmails(env: Env): string[] {
	return (env.TECHNICIAN_EMAILS || "")
		.split(",")
		.map((e) => e.trim().toLowerCase())
		.filter(Boolean);
}

export async function findOrCreateUser(env: Env, email: string, name?: string): Promise<UserRow> {
	email = email.trim().toLowerCase();
	const existing = await env.DB.prepare(`SELECT * FROM users WHERE email = ?`).bind(email).first<UserRow>();
	const shouldBeTech = technicianEmails(env).includes(email) || email === DEMO_USERS.technician.email;
	if (existing) {
		if (shouldBeTech && existing.role !== "technician") {
			await env.DB.prepare(`UPDATE users SET role = 'technician' WHERE id = ?`).bind(existing.id).run();
			existing.role = "technician";
		}
		return existing;
	}
	const user: UserRow = {
		id: newId("usr_"),
		email,
		name: name || email.split("@")[0]!.replace(/[._-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
		role: shouldBeTech ? "technician" : "student",
		telegram_chat_id: null,
		created_at: now(),
	};
	await env.DB.prepare(
		`INSERT INTO users (id, email, name, role, created_at, name_set) VALUES (?, ?, ?, ?, ?, 0)`,
	)
		.bind(user.id, user.email, user.name, user.role, user.created_at)
		.run();
	return user;
}

export async function createLoginToken(env: Env, email: string): Promise<string> {
	const token = randomToken();
	await env.DB.prepare(`INSERT INTO login_tokens (token_hash, email, expires_at) VALUES (?, ?, ?)`)
		.bind(await sha256(token), email.trim().toLowerCase(), now() + LOGIN_TOKEN_MINUTES * 60_000)
		.run();
	return token;
}

export async function consumeLoginToken(env: Env, token: string): Promise<string | null> {
	const hash = await sha256(token);
	const res = await env.DB.prepare(
		`UPDATE login_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING email`,
	)
		.bind(now(), hash, now())
		.first<{ email: string }>();
	return res?.email ?? null;
}

export async function startSession(c: Context<AppEnv>, userId: string): Promise<void> {
	const sid = randomToken();
	await c.env.DB.prepare(`INSERT INTO sessions (id_hash, user_id, expires_at) VALUES (?, ?, ?)`)
		.bind(await sha256(sid), userId, now() + SESSION_DAYS * 86400_000)
		.run();
	setCookie(c, SESSION_COOKIE, sid, {
		httpOnly: true,
		secure: new URL(c.req.url).protocol === "https:",
		sameSite: "Lax",
		path: "/",
		maxAge: SESSION_DAYS * 86400,
	});
}

export async function endSession(c: Context<AppEnv>): Promise<void> {
	const sid = getCookie(c, SESSION_COOKIE);
	if (sid) await c.env.DB.prepare(`DELETE FROM sessions WHERE id_hash = ?`).bind(await sha256(sid)).run();
	deleteCookie(c, SESSION_COOKIE, { path: "/" });
}

export const loadUser: MiddlewareHandler<AppEnv> = async (c, next) => {
	const sid = getCookie(c, SESSION_COOKIE);
	let user: UserRow | null = null;
	if (sid) {
		user = await c.env.DB.prepare(
			`SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id_hash = ? AND s.expires_at > ?`,
		)
			.bind(await sha256(sid), now())
			.first<UserRow>();
	}
	c.set("user", user);
	await next();
};

export const requireUser: MiddlewareHandler<AppEnv> = async (c, next) => {
	if (!c.get("user")) return c.json({ error: "Please sign in." }, 401);
	await next();
};

export const requireTech: MiddlewareHandler<AppEnv> = async (c, next) => {
	if (c.get("user")?.role !== "technician") return c.json({ error: "Lab technicians only." }, 403);
	await next();
};

/** Blocks actions until the user has confirmed their name (first sign-in). */
export const requireName: MiddlewareHandler<AppEnv> = async (c, next) => {
	if (!c.get("user")?.name_set) return c.json({ error: "Please confirm your name first." }, 403);
	await next();
};
