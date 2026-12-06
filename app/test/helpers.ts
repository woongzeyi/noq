// Shared helpers: an API client with its own session cookie, demo logins, test .3mf files, and
// shortcuts for driving the scheduler (finishing simulated prints, expiring slots) through the database.

import { SELF, env } from "cloudflare:test";
import { strToU8, zipSync } from "fflate";
import { expect } from "vitest";
import type { JobSummary, Printer, PrinterMode, Settings, Spool } from "../src/shared/types.ts";

export const BASE = "https://app.test";

export interface Client {
	get<T = any>(path: string): Promise<{ status: number; data: T }>;
	post<T = any>(path: string, body?: unknown): Promise<{ status: number; data: T }>;
	put<T = any>(path: string, body: unknown): Promise<{ status: number; data: T }>;
	patch<T = any>(path: string, body: unknown): Promise<{ status: number; data: T }>;
	del<T = any>(path: string): Promise<{ status: number; data: T }>;
	raw(path: string, init?: RequestInit): Promise<Response>;
	upload(file: Uint8Array, name?: string): Promise<{ status: number; data: any }>;
	cookie: string;
}

export function client(): Client {
	const c: Client = {
		cookie: "",
		async raw(path, init = {}) {
			const headers = new Headers(init.headers);
			if (c.cookie) headers.set("cookie", c.cookie);
			const res = await SELF.fetch(BASE + path, { ...init, headers, redirect: "manual" });
			const set = res.headers.get("set-cookie");
			if (set) c.cookie = set.split(";")[0]!;
			return res;
		},
		get: (p) => send(c, "GET", p),
		post: (p, b) => send(c, "POST", p, b ?? {}),
		put: (p, b) => send(c, "PUT", p, b),
		patch: (p, b) => send(c, "PATCH", p, b),
		del: (p) => send(c, "DELETE", p),
		async upload(file, name = "test.gcode.3mf") {
			const fd = new FormData();
			fd.set("file", new File([file], name));
			const res = await c.raw("/api/jobs/upload", { method: "POST", body: fd });
			return { status: res.status, data: await res.json() };
		},
	};
	return c;
}

async function send(c: Client, method: string, path: string, body?: unknown) {
	const res = await c.raw("/api" + path, {
		method,
		...(body === undefined
			? {}
			: { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
	});
	const text = await res.text();
	let data: any = text;
	try {
		data = JSON.parse(text);
	} catch {}
	return { status: res.status, data };
}

/** Signs in as a demo user and confirms the name, like the first-sign-in screen does. */
export async function login(as: "student" | "student2" | "technician"): Promise<Client> {
	const c = client();
	expect((await c.post("/auth/demo", { as })).status).toBe(200);
	const me = await c.get("/me");
	if (!me.data.user.nameSet) await c.patch("/me", { name: me.data.user.name });
	return c;
}

/** Signs in through the emailed magic link (the link is taken from the intercepted email). */
export async function loginByEmail(
	email: string,
	outbound: { url: string; body: any }[],
): Promise<Client> {
	const c = client();
	const before = outbound.length;
	expect((await c.post("/auth/request", { email })).status).toBe(200);
	const mail = outbound
		.slice(before)
		.find((o) => o.url.includes("agentmail") && o.body?.to?.[0] === email);
	expect(mail, "sign-in email was sent").toBeTruthy();
	const link = /https?:\/\/\S+\/api\/auth\/verify\?token=[\w%-]+/.exec(mail!.body.text)![0];
	const res = await c.raw(new URL(link).pathname + new URL(link).search);
	expect(res.status).toBe(302);
	const me = await c.get("/me");
	if (!me.data.user.nameSet) await c.patch("/me", { name: email.split("@")[0] });
	return c;
}

/** A fresh demo: the seeded printers and spools, default settings, no jobs. Simulated printers run fast. */
export async function resetDemo(tech: Client, settings: Partial<Settings> = {}) {
	expect((await tech.post("/demo/reset")).status).toBe(200);
	if (Object.keys(settings).length)
		expect((await tech.put("/settings", settings)).status).toBe(200);
}

// ---------------------------------------------------------------- test .3mf files

export interface FileSpec {
	seconds?: number;
	grams?: number;
	material?: string;
	color?: string; // "#RRGGBB"
	model?: string; // Bambu printer_model_id: N2S = A1, N1 = A1 mini
	plate?: number;
	preview?: boolean;
	gcode?: boolean;
	outside?: boolean;
	support?: boolean;
	object?: string;
	filaments?: { type: string; color: string; grams: number }[];
	sliced?: boolean;
}

/** A tiny PNG: enough for the app to store and serve as the plate preview. */
export const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

export function make3mf(spec: FileSpec = {}): Uint8Array {
	const s = {
		seconds: 1800,
		grams: 10,
		material: "PLA",
		color: "#FFFFFF",
		model: "N2S",
		plate: 1,
		preview: true,
		gcode: true,
		outside: false,
		support: false,
		object: "Test part",
		sliced: true,
		...spec,
	};
	const filaments = s.filaments ?? [{ type: s.material, color: s.color, grams: s.grams }];
	const files: Record<string, Uint8Array> = {
		"3D/3dmodel.model": strToU8("<model/>"),
	};
	if (s.sliced) {
		files["Metadata/slice_info.config"] = strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<config>
  <plate>
    <metadata key="index" value="${s.plate}"/>
    <metadata key="printer_model_id" value="${s.model}"/>
    <metadata key="prediction" value="${s.seconds}"/>
    <metadata key="weight" value="${s.grams}"/>
    <metadata key="outside" value="${s.outside}"/>
    <metadata key="support_used" value="${s.support}"/>
    <object identify_id="1" name="${s.object}" skipped="false"/>
    ${filaments.map((f, i) => `<filament id="${i + 1}" type="${f.type}" color="${f.color}" used_m="1" used_g="${f.grams}"/>`).join("\n    ")}
  </plate>
</config>`);
	}
	if (s.preview) files[`Metadata/plate_${s.plate}.png`] = PNG;
	if (s.gcode) files[`Metadata/plate_${s.plate}.gcode`] = strToU8("G28\n");
	return zipSync(files);
}

/** A1, white PLA: fits the two seeded A1 printers. */
export const A1_WHITE = (spec: FileSpec = {}) =>
	make3mf({ model: "N2S", material: "PLA", color: "#FFFFFF", ...spec });
/** A1 mini, black PLA: fits only the seeded A1 mini. */
export const MINI_BLACK = (spec: FileSpec = {}) =>
	make3mf({ model: "N1", material: "PLA", color: "#000000", ...spec });

// ---------------------------------------------------------------- jobs

/** Uploads, submits and (optionally) approves a job. Returns the job after the last step. */
export async function submitJob(
	student: Client,
	file: Uint8Array,
	opts: { title?: string; approveWith?: Client } = {},
): Promise<JobSummary> {
	const up = await student.upload(file);
	expect(up.status, JSON.stringify(up.data)).toBe(200);
	const sub = await student.post(`/jobs/${up.data.job.id}/submit`, {
		title: opts.title ?? "Test print",
	});
	expect(sub.status, JSON.stringify(sub.data)).toBe(200);
	if (opts.approveWith)
		expect((await opts.approveWith.post(`/jobs/${up.data.job.id}/approve`)).status).toBe(200);
	return getJob(opts.approveWith ?? student, up.data.job.id);
}

export async function getJob(c: Client, id: string): Promise<JobSummary> {
	const r = await c.get(`/jobs/${id}`);
	expect(r.status, JSON.stringify(r.data)).toBe(200);
	return r.data.job;
}

export async function printers(c: Client): Promise<Printer[]> {
	return (await c.get("/printers")).data.printers;
}

export async function printerByName(c: Client, name: string): Promise<Printer> {
	const p = (await printers(c)).find((x) => x.name === name);
	expect(p, `printer ${name}`).toBeTruthy();
	return p!;
}

export async function spools(c: Client): Promise<Spool[]> {
	return (await c.get("/spools")).data.spools;
}

/** Puts every printer in one mode (or out of rotation). */
export async function setAllPrinters(
	tech: Client,
	patch: { mode?: PrinterMode; offline?: boolean },
) {
	for (const p of await printers(tech))
		expect((await tech.patch(`/printers/${p.id}`, patch)).status).toBe(200);
}

/** Takes every printer except the named ones out of rotation. */
export async function onlyPrinters(tech: Client, names: string[], mode?: PrinterMode) {
	for (const p of await printers(tech)) {
		const keep = names.includes(p.name);
		expect(
			(
				await tech.patch(
					`/printers/${p.id}`,
					keep ? { offline: false, ...(mode ? { mode } : {}) } : { offline: true },
				)
			).status,
		).toBe(200);
	}
}

/** Makes a simulated print's start time far enough in the past that the next tick finishes it. */
export async function fastForward(jobId: string, fraction = 1) {
	const job = await env.DB.prepare(`SELECT est_seconds FROM jobs WHERE id = ?`)
		.bind(jobId)
		.first<{ est_seconds: number }>();
	await env.DB.prepare(`UPDATE jobs SET started_at = ? WHERE id = ?`)
		.bind(Date.now() - (job!.est_seconds * 1000 * fraction) / 60 - 1000, jobId)
		.run();
}

export async function expireSlot(jobId: string) {
	await env.DB.prepare(`UPDATE jobs SET slot_expires_at = 1 WHERE id = ?`).bind(jobId).run();
}
