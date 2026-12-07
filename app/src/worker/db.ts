import type {
	AiCheck,
	FilamentUse,
	JobStatus,
	JobSummary,
	PrinterMode,
	Settings,
	Spool,
} from "../shared/types.ts";
import { SCHEMA, SCHEMA_VERSION } from "./schema.ts";

export const now = () => Date.now();

export function newId(prefix = ""): string {
	const bytes = crypto.getRandomValues(new Uint8Array(10));
	return (
		prefix +
		Array.from(bytes, (b) => b.toString(36).padStart(2, "0"))
			.join("")
			.slice(0, 16)
	);
}

export function randomToken(bytes = 32): string {
	const b = crypto.getRandomValues(new Uint8Array(bytes));
	return btoa(String.fromCharCode(...b))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

export async function sha256(text: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

let schemaReady = false;

/** Creates tables on first use. Cheap after the first call in an isolate. */
export async function ensureSchema(db: D1Database): Promise<void> {
	if (schemaReady) return;
	const row = await db
		.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`)
		.first<{ value: string }>()
		.catch(() => null);
	if (!row || Number(row.value) < SCHEMA_VERSION) {
		// Statements are applied one by one so a partially-applied migration can resume:
		// CREATE TABLE IF NOT EXISTS and duplicate-column ALTERs are safe to re-run.
		for (const sql of SCHEMA) {
			await db
				.prepare(sql)
				.run()
				.catch((e) => {
					if (!/duplicate column|already exists/i.test(e instanceof Error ? e.message : String(e)))
						throw e;
				});
		}
		// v1→v2: users who signed up before names were confirmed keep their saved name.
		await db.prepare(`UPDATE users SET name_set = 1 WHERE name_set = 0 AND TRIM(name) != ''`).run();
		await db
			.prepare(
				`INSERT INTO meta (key, value) VALUES ('schema_version', ?)
				 ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
			)
			.bind(String(SCHEMA_VERSION))
			.run();
	}
	schemaReady = true;
}

/** Test hook: forget the cached "schema applied" flag so the next ensureSchema really checks. */
export function resetSchemaCacheForTest(): void {
	schemaReady = false;
}

// ---------------------------------------------------------------- settings

// These statuses all retain the same waiting slot until printing starts.
export const WAITING_JOB_STATUSES = "'pending_approval','queued','assigned','slot_offered'";

export const DEFAULT_SETTINGS: Settings = {
	maxQueuedPerUser: 2,
	maxPrintingPerUser: 1,
	colorMatch: "strict",
	requeuePosition: "keep",
	slotWindowMinutes: 30,
	openingHours: { enabled: false, open: "08:00", close: "18:00" },
	simSpeed: 60,
	aiCheck: true,
	techAlerts: {
		manualStart: true,
		done: true,
		failed: true,
		lowFilament: true,
		printerProblem: true,
		statusUpdates: true,
	},
	retryNeedsApproval: false,
};

export async function getSettings(db: D1Database): Promise<Settings> {
	const { results } = await db
		.prepare(`SELECT key, value FROM settings`)
		.all<{ key: string; value: string }>();
	const s: Record<string, unknown> = { ...DEFAULT_SETTINGS };
	for (const r of results) {
		try {
			s[r.key] = JSON.parse(r.value);
		} catch {
			/* ignore bad rows */
		}
	}
	// Older rows may lack alert types added later.
	s.techAlerts = { ...DEFAULT_SETTINGS.techAlerts, ...(s.techAlerts as object) };
	return s as unknown as Settings;
}

export async function saveSettings(db: D1Database, patch: Partial<Settings>): Promise<Settings> {
	const allowed = Object.keys(DEFAULT_SETTINGS);
	const stmts = Object.entries(patch)
		.filter(([k]) => allowed.includes(k))
		.map(([k, v]) =>
			db
				.prepare(
					`INSERT INTO settings (key, value) VALUES (?, ?)
					 ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
				)
				.bind(k, JSON.stringify(v)),
		);
	if (stmts.length) await db.batch(stmts);
	return getSettings(db);
}

// ---------------------------------------------------------------- events

export function eventStmt(
	db: D1Database,
	type: string,
	message: string,
	ids: { jobId?: string | null; printerId?: string | null } = {},
): D1PreparedStatement {
	return db
		.prepare(
			`INSERT INTO events (id, job_id, printer_id, type, message, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
		)
		.bind(newId("e_"), ids.jobId ?? null, ids.printerId ?? null, type, message, now());
}

export async function logEvent(
	db: D1Database,
	type: string,
	message: string,
	ids: { jobId?: string | null; printerId?: string | null } = {},
): Promise<void> {
	await eventStmt(db, type, message, ids).run();
}

// ---------------------------------------------------------------- rows

export interface JobRow {
	id: string;
	user_id: string;
	title: string;
	note: string;
	filename: string;
	file_key: string;
	preview_key: string | null;
	size_bytes: number;
	plate_index: number;
	est_seconds: number;
	est_grams: number;
	material: string;
	color_hex: string;
	printer_model: string;
	filaments: string;
	ai: string | null;
	status: JobStatus;
	reject_reason: string | null;
	rejected_by: string | null;
	approved_by: string | null;
	approve_note: string | null;
	priority: number;
	queue_pos: number | null;
	previous_priority: number | null;
	previous_queue_pos: number | null;
	printer_id: string | null;
	spool_id: string | null;
	slot_expires_at: number | null;
	started_at: number | null;
	progress: number;
	finished_at: number | null;
	grams_used: number | null;
	failure_reason: string | null;
	collected_at: number | null;
	collected_by: string | null;
	attempts: number;
	telegram_messages: string;
	created_at: number;
	updated_at: number;
}

export interface PrinterRow {
	id: string;
	name: string;
	model: string;
	mode: PrinterMode;
	status: string;
	bed_clear: number;
	current_job_id: string | null;
	pending_mode: PrinterMode | null;
	last_seen_at: number | null;
	created_at: number;
}

export interface SpoolRow {
	id: string;
	material: string;
	color_hex: string;
	color_name: string;
	initial_g: number;
	remaining_g: number;
	low_threshold_g: number;
	printer_id: string | null;
	archived: number;
	created_at: number;
}

export interface UserRow {
	id: string;
	email: string;
	name: string;
	role: "student" | "technician";
	telegram_chat_id: string | null;
	created_at: number;
	name_set?: number;
	email_alerts?: number;
}

export function spoolFromRow(r: SpoolRow): Spool {
	return {
		id: r.id,
		material: r.material,
		colorHex: r.color_hex,
		colorName: r.color_name,
		initialGrams: r.initial_g,
		remainingGrams: Math.max(0, Math.round(r.remaining_g * 10) / 10),
		lowThresholdGrams: r.low_threshold_g,
		printerId: r.printer_id,
		archived: !!r.archived,
	};
}

export const JOB_SELECT = `
	SELECT j.*, u.name AS owner_name, u.email AS owner_email,
	       p.name AS printer_name, p.mode AS printer_mode, p.model AS printer_model_name
	FROM jobs j
	JOIN users u ON u.id = j.user_id
	LEFT JOIN printers p ON p.id = j.printer_id`;

export type JobJoinRow = JobRow & {
	owner_name: string;
	owner_email: string;
	printer_name: string | null;
	printer_mode: PrinterMode | null;
	printer_model_name: string | null;
};

export type Audience = "technician" | "student";

/** The pre-print check as this viewer should see it: students get the version written for them. */
function aiFor(raw: string | null, createdAt: number, audience: Audience): AiCheck | null {
	const ai = safeJson<AiCheck | null>(raw, null);
	if (!ai) return null;
	const { forStudent, pending, ...tech } = ai;
	// The background check gives up within about 25 s; a flag older than a minute means it was cut off.
	const stillPending = pending && now() - createdAt < 60_000 ? { pending: true } : {};
	return audience === "student" && forStudent
		? { source: ai.source, ...forStudent, ...stillPending }
		: { ...tech, ...stillPending };
}

export function jobFromRow(
	r: JobJoinRow,
	queuePosition: number | null,
	audience: Audience,
): JobSummary {
	return {
		id: r.id,
		title: r.title,
		status: r.status,
		ownerId: r.user_id,
		ownerName: r.owner_name,
		ownerEmail: r.owner_email,
		filename: r.filename,
		estSeconds: r.est_seconds,
		estGrams: r.est_grams,
		material: r.material,
		colorHex: r.color_hex,
		printerModel: r.printer_model,
		filaments: safeJson<FilamentUse[]>(r.filaments, []),
		hasPreview: !!r.preview_key,
		ai: aiFor(r.ai, r.created_at, audience),
		note: r.note,
		printerId: r.printer_id,
		printerName: r.printer_name,
		printerMode: r.printer_mode,
		printerModelName: r.printer_model_name,
		queuePosition,
		waitingFor: null,
		estStartAt: null,
		estReadyAt: null,
		priority: r.priority,
		wasBoosted: r.previous_priority !== null,
		progress: r.progress,
		slotExpiresAt: r.slot_expires_at,
		startedAt: r.started_at,
		finishedAt: r.finished_at,
		gramsUsed: r.grams_used,
		collectedAt: r.collected_at,
		rejectReason: r.reject_reason,
		approveNote: r.approve_note,
		rejectedBy: r.rejected_by,
		failureReason: r.failure_reason,
		createdAt: r.created_at,
		updatedAt: r.updated_at,
		attempts: r.attempts,
	};
}

export function safeJson<T>(text: string | null | undefined, fallback: T): T {
	if (!text) return fallback;
	try {
		return JSON.parse(text) as T;
	} catch {
		return fallback;
	}
}

/** 1-based queue positions for all queued jobs, in scheduling order. */
export async function queuePositions(db: D1Database): Promise<Map<string, number>> {
	const { results } = await db
		.prepare(`SELECT id FROM jobs WHERE status = 'queued' ORDER BY priority DESC, queue_pos ASC`)
		.all<{ id: string }>();
	return new Map(results.map((r, i) => [r.id, i + 1]));
}

export async function getJob(db: D1Database, id: string): Promise<JobJoinRow | null> {
	return db.prepare(`${JOB_SELECT} WHERE j.id = ?`).bind(id).first<JobJoinRow>();
}

export async function technicians(db: D1Database): Promise<UserRow[]> {
	const { results } = await db
		.prepare(`SELECT * FROM users WHERE role = 'technician'`)
		.all<UserRow>();
	return results;
}

export function fmtDuration(seconds: number): string {
	const h = Math.floor(seconds / 3600);
	const m = Math.round((seconds % 3600) / 60);
	if (h === 0) return `${m} min`;
	return m ? `${h} h ${m} min` : `${h} h`;
}
