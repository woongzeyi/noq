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

/**
 * Real sign-ins must be exactly @student.monash.edu (students) or @monash.edu.
 * No other subdomains are accepted. Demo addresses (@demo.local) only work through
 * the demo login buttons, which is enforced in the /auth/demo route.
 */
export const STUDENT_DOMAIN = "student.monash.edu";
export const STAFF_DOMAIN = "monash.edu";

export function monashEmailDomain(email: string): "student" | "staff" | null {
	const i = email.lastIndexOf("@");
	if (i < 0) return null;
	const domain = email.slice(i + 1).toLowerCase();
	if (domain === STUDENT_DOMAIN) return "student";
	if (domain === STAFF_DOMAIN) return "staff";
	return null;
}

export function emailAllowed(env: Env, email: string): boolean {
	if (monashEmailDomain(email)) return true;
	// Demo mode allows the seeded demo addresses (used by the demo buttons).
	if (isDemo(env)) return Object.values(DEMO_USERS).some((d) => d.email === email);
	// Allowlisted technician emails keep working for deployments configured that way.
	return technicianEmails(env).includes(email);
}

/** @student.monash.edu is always a student: the technician role only comes from @monash.edu allowlist entries. */
export function roleForEmail(env: Env, email: string): "student" | "technician" {
	if (monashEmailDomain(email) === "student") return "student";
	if (isDemo(env) && email === DEMO_USERS.technician.email) return "technician";
	return technicianEmails(env).includes(email) ? "technician" : "student";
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
	const role = roleForEmail(env, email);
	if (existing) {
		// Keep the row's role in step with the rules above (e.g. an old technician row
		// with a student email is demoted back to student).
		if (existing.role !== role) {
			await env.DB.prepare(`UPDATE users SET role = ? WHERE id = ?`).bind(role, existing.id).run();
			existing.role = role;
		}
		return existing;
	}
	const user: UserRow = {
		id: newId("usr_"),
		email,
		name: name || email.split("@")[0]!.replace(/[._-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
		role,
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
