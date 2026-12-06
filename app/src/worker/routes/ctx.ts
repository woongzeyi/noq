import type { Context } from "hono";
import type { AppEnv } from "../auth.ts";
import type { Audience } from "../db.ts";
import type { Ctx } from "../scheduler.ts";

export function ctxOf(c: Context<AppEnv>): Ctx {
	return {
		env: c.env,
		appUrl: c.get("appUrl"),
		bg: (p) =>
			c.executionCtx.waitUntil(
				p.catch((e: unknown) =>
					console.error("background task failed", e instanceof Error ? e.message : e),
				),
			),
	};
}

/** Technicians see the technician's version of the pre-print check; everyone else the student's. */
export function audienceOf(c: Context<AppEnv>): Audience {
	return c.get("user")?.role === "technician" ? "technician" : "student";
}
