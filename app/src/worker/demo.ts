// Seed data for the public playtest deployment (DEMO_MODE=true). Clearly fake: demo
// printers are simulated and demo accounts use @demo.local addresses.

import { DEMO_USERS, findOrCreateUser } from "./auth.ts";
import { newId, now } from "./db.ts";

export async function seedDemoIfEmpty(env: Env): Promise<void> {
	const has = await env.DB.prepare(`SELECT 1 FROM printers LIMIT 1`).first();
	if (has) return;
	await seedDemo(env);
}

export async function resetDemo(env: Env): Promise<void> {
	await env.DB.batch(
		["jobs", "usage", "events", "printers", "spools", "bridge_commands", "settings"].map((t) =>
			env.DB.prepare(`DELETE FROM ${t}`),
		),
	);
	// Uploaded demo files are left in R2; they're unreachable once their jobs are gone.
	await seedDemo(env);
}

async function seedDemo(env: Env): Promise<void> {
	const db = env.DB;
	const t = now();
	const student = await findOrCreateUser(env, DEMO_USERS.student.email, DEMO_USERS.student.name);
	const student2 = await findOrCreateUser(env, DEMO_USERS.student2.email, DEMO_USERS.student2.name);
	await findOrCreateUser(env, DEMO_USERS.technician.email, DEMO_USERS.technician.name);

	const printers = [
		{ id: newId("prn_"), name: "A1 #1", model: "A1" },
		{ id: newId("prn_"), name: "A1 #2", model: "A1" },
		{ id: newId("prn_"), name: "A1 mini #1", model: "A1 mini" },
	];
	const spools = [
		{
			material: "PLA",
			hex: "#FFFFFF",
			name: "White",
			g: 1000,
			left: 612,
			printer: printers[0]!.id,
		},
		{
			material: "PLA",
			hex: "#FFFFFF",
			name: "White",
			g: 1000,
			left: 845,
			printer: printers[1]!.id,
		},
		{
			material: "PLA",
			hex: "#000000",
			name: "Black",
			g: 1000,
			left: 230,
			printer: printers[2]!.id,
		},
		{ material: "PLA", hex: "#000000", name: "Black", g: 1000, left: 1000, printer: null },
		{ material: "PLA", hex: "#C12E1F", name: "Red", g: 1000, left: 480, printer: null },
		{ material: "PETG", hex: "#8E9089", name: "Grey", g: 1000, left: 1000, printer: null },
	];

	const stmts: D1PreparedStatement[] = [];
	for (const p of printers) {
		stmts.push(
			db
				.prepare(
					`INSERT INTO printers (id, name, model, mode, status, bed_clear, created_at) VALUES (?, ?, ?, 'simulated', 'idle', 1, ?)`,
				)
				.bind(p.id, p.name, p.model, t),
		);
	}
	for (const s of spools) {
		stmts.push(
			db
				.prepare(
					`INSERT INTO spools (id, material, color_hex, color_name, initial_g, remaining_g, low_threshold_g, printer_id, created_at)
					 VALUES (?, ?, ?, ?, ?, ?, 100, ?, ?)`,
				)
				.bind(newId("spl_"), s.material, s.hex, s.name, s.g, s.left, s.printer, t),
		);
	}
	// A week of past prints so the usage charts aren't empty. Marked as demo history.
	const history = [
		{ d: 6, p: 0, u: student.id, g: 38.2, s: 7400, o: "done" },
		{ d: 5, p: 1, u: student2.id, g: 12.5, s: 2600, o: "done" },
		{ d: 4, p: 2, u: student.id, g: 9.1, s: 3100, o: "failed" },
		{ d: 3, p: 0, u: student2.id, g: 55.0, s: 10400, o: "done" },
		{ d: 2, p: 1, u: student.id, g: 21.7, s: 4200, o: "done" },
		{ d: 1, p: 2, u: student2.id, g: 14.3, s: 3600, o: "done" },
	];
	for (const h of history) {
		stmts.push(
			db
				.prepare(
					`INSERT INTO usage (id, job_id, user_id, printer_id, spool_id, material, grams, seconds, outcome, created_at)
					 VALUES (?, ?, ?, ?, NULL, 'PLA', ?, ?, ?, ?)`,
				)
				.bind(
					newId("u_"),
					"demo-history",
					h.u,
					printers[h.p]!.id,
					h.g,
					h.s,
					h.o,
					t - h.d * 86400_000,
				),
		);
	}
	await db.batch(stmts);
}
