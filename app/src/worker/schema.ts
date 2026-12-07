// Database schema. Applied automatically on the first request (idempotent), so nobody
// has to run a migration step when deploying. Bump SCHEMA_VERSION and append
// statements when the schema changes.

export const SCHEMA_VERSION = 7;

export const SCHEMA = [
	`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS users (
		id TEXT PRIMARY KEY,
		email TEXT NOT NULL UNIQUE,
		name TEXT NOT NULL,
		role TEXT NOT NULL DEFAULT 'student',
		telegram_chat_id TEXT,
		created_at INTEGER NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS login_tokens (
		token_hash TEXT PRIMARY KEY,
		email TEXT NOT NULL,
		expires_at INTEGER NOT NULL,
		used_at INTEGER
	)`,
	`CREATE TABLE IF NOT EXISTS sessions (
		id_hash TEXT PRIMARY KEY,
		user_id TEXT NOT NULL,
		expires_at INTEGER NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS telegram_link_codes (
		code TEXT PRIMARY KEY,
		user_id TEXT NOT NULL,
		expires_at INTEGER NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS printers (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		model TEXT NOT NULL,
		mode TEXT NOT NULL DEFAULT 'simulated',
		status TEXT NOT NULL DEFAULT 'idle',
		bed_clear INTEGER NOT NULL DEFAULT 1,
		current_job_id TEXT,
		last_seen_at INTEGER,
		created_at INTEGER NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS spools (
		id TEXT PRIMARY KEY,
		material TEXT NOT NULL,
		color_hex TEXT NOT NULL,
		color_name TEXT NOT NULL,
		initial_g REAL NOT NULL,
		remaining_g REAL NOT NULL,
		low_threshold_g REAL NOT NULL DEFAULT 100,
		printer_id TEXT,
		archived INTEGER NOT NULL DEFAULT 0,
		created_at INTEGER NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS jobs (
		id TEXT PRIMARY KEY,
		user_id TEXT NOT NULL,
		title TEXT NOT NULL,
		note TEXT NOT NULL DEFAULT '',
		filename TEXT NOT NULL,
		file_key TEXT NOT NULL,
		preview_key TEXT,
		size_bytes INTEGER NOT NULL,
		plate_index INTEGER NOT NULL DEFAULT 1,
		est_seconds INTEGER NOT NULL,
		est_grams REAL NOT NULL,
		material TEXT NOT NULL,
		color_hex TEXT NOT NULL,
		printer_model TEXT NOT NULL,
		filaments TEXT NOT NULL DEFAULT '[]',
		ai TEXT,
		status TEXT NOT NULL,
		reject_reason TEXT,
		approved_by TEXT,
		priority INTEGER NOT NULL DEFAULT 0,
		queue_pos REAL,
		printer_id TEXT,
		spool_id TEXT,
		slot_expires_at INTEGER,
		started_at INTEGER,
		progress REAL NOT NULL DEFAULT 0,
		finished_at INTEGER,
		grams_used REAL,
		failure_reason TEXT,
		collected_at INTEGER,
		collected_by TEXT,
		attempts INTEGER NOT NULL DEFAULT 0,
		telegram_messages TEXT NOT NULL DEFAULT '[]',
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS jobs_status ON jobs (status, priority DESC, queue_pos)`,
	`CREATE INDEX IF NOT EXISTS jobs_user ON jobs (user_id, created_at DESC)`,
	// One row per print attempt: the filament history that replaces the spreadsheet.
	`CREATE TABLE IF NOT EXISTS usage (
		id TEXT PRIMARY KEY,
		job_id TEXT NOT NULL,
		user_id TEXT NOT NULL,
		printer_id TEXT NOT NULL,
		spool_id TEXT,
		material TEXT NOT NULL,
		grams REAL NOT NULL,
		seconds INTEGER NOT NULL,
		outcome TEXT NOT NULL,
		created_at INTEGER NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS usage_time ON usage (created_at)`,
	`CREATE TABLE IF NOT EXISTS events (
		id TEXT PRIMARY KEY,
		job_id TEXT,
		printer_id TEXT,
		type TEXT NOT NULL,
		message TEXT NOT NULL,
		created_at INTEGER NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS events_job ON events (job_id, created_at)`,
	`CREATE TABLE IF NOT EXISTS bridges (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		token_hash TEXT NOT NULL UNIQUE,
		last_seen_at INTEGER,
		created_at INTEGER NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS bridge_commands (
		id TEXT PRIMARY KEY,
		printer_id TEXT NOT NULL,
		job_id TEXT,
		type TEXT NOT NULL,
		status TEXT NOT NULL DEFAULT 'pending',
		error TEXT,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
	// v2: first-sign-in name confirmation, and who rejected a job.
	`ALTER TABLE users ADD COLUMN name_set INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE jobs ADD COLUMN rejected_by TEXT`,
	// v3: remembered queue spot before a "Top" boost, so the boost can be undone.
	`ALTER TABLE jobs ADD COLUMN previous_priority INTEGER`,
	`ALTER TABLE jobs ADD COLUMN previous_queue_pos REAL`,
	// v4: a lab-wide mode change waits for busy printers to finish their print.
	`ALTER TABLE printers ADD COLUMN pending_mode TEXT`,
	// v5: students can hide their own finished/withdrawn/rejected records (technicians still see them).
	`ALTER TABLE jobs ADD COLUMN deleted_by_owner INTEGER NOT NULL DEFAULT 0`,
	// v6: a technician can get their alerts by email (instead of, or as well as, Telegram).
	`ALTER TABLE users ADD COLUMN email_alerts INTEGER NOT NULL DEFAULT 0`,
	// v7: an optional comment from the technician who approved a print, shown to the student.
	`ALTER TABLE jobs ADD COLUMN approve_note TEXT`,
];
