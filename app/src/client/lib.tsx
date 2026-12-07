import {
	useCallback,
	useEffect,
	useRef,
	useState,
	useSyncExternalStore,
	type ReactNode,
} from "react";
import type { JobStatus, JobSummary, PrinterMode, PrinterStatus, Spool } from "../shared/types.ts";

// ---------------------------------------------------------------- brand

/** The product name. Also in index.html, the email sender name (worker/notify.ts) and the sign-in email (worker/index.ts). */
export const APP_NAME = "NoQ";

/** Logo: a filament cube on the accent colour. Drawn inline so it follows light and dark mode. */
export function BrandMark({ size = 22 }: { size?: number }) {
	return (
		<svg className="brand-mark" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
			<rect width="32" height="32" rx="8" fill="var(--accent)" />
			<path
				d="M16 6 7 10.5v11L16 26l9-4.5v-11L16 6Zm0 2.4 6.6 3.3L16 15 9.4 11.7 16 8.4Z"
				fill="var(--accent-text)"
			/>
		</svg>
	);
}

// ---------------------------------------------------------------- api

export class ApiError extends Error {
	constructor(
		message: string,
		public status: number,
	) {
		super(message);
	}
}

export async function api<T = unknown>(
	path: string,
	init: RequestInit & { json?: unknown } = {},
): Promise<T> {
	const { json, ...rest } = init;
	const res = await fetch(`/api${path}`, {
		...rest,
		headers:
			json !== undefined
				? {
						"content-type": "application/json",
						...(rest.headers as Record<string, string> | undefined),
					}
				: rest.headers,
		body: json !== undefined ? JSON.stringify(json) : rest.body,
		credentials: "same-origin",
	});
	const data = (await res.json().catch(() => ({}))) as T & { error?: string };
	if (!res.ok) throw new ApiError(data.error || `Request failed (${res.status})`, res.status);
	return data;
}

export const post = <T = unknown,>(path: string, json: unknown = {}) =>
	api<T>(path, { method: "POST", json });

/** Fetches on mount and every `intervalMs` (for live status). */
export function usePoll<T>(
	path: string | null,
	intervalMs = 4000,
): { data: T | null; error: string | null; reload: () => void } {
	const [data, setData] = useState<T | null>(null);
	const [error, setError] = useState<string | null>(null);
	const pathRef = useRef(path);
	pathRef.current = path;
	const load = useCallback(() => {
		const p = pathRef.current;
		if (!p) return;
		api<T>(p)
			.then((d) => {
				if (pathRef.current === p) {
					setData(d);
					setError(null);
				}
			})
			.catch((e: Error) => setError(e.message));
	}, []);
	useEffect(() => {
		setData(null);
		load();
		if (!intervalMs) return;
		const t = setInterval(() => document.visibilityState === "visible" && load(), intervalMs);
		return () => clearInterval(t);
	}, [path, intervalMs, load]);
	return { data, error, reload: load };
}

// ---------------------------------------------------------------- router

const listeners = new Set<() => void>();
window.addEventListener("popstate", () => listeners.forEach((l) => l()));

export function navigate(to: string, replace = false) {
	if (replace) history.replaceState(null, "", to);
	else history.pushState(null, "", to);
	listeners.forEach((l) => l());
	window.scrollTo(0, 0);
}

export function usePath(): string {
	return useSyncExternalStore(
		(cb) => {
			listeners.add(cb);
			return () => listeners.delete(cb);
		},
		() => location.pathname,
	);
}

export function Link({
	to,
	children,
	className,
}: {
	to: string;
	children: ReactNode;
	className?: string;
}) {
	return (
		<a
			href={to}
			className={className}
			onClick={(e) => {
				if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
				e.preventDefault();
				navigate(to);
			}}
		>
			{children}
		</a>
	);
}

// ---------------------------------------------------------------- formatting

export function fmtDuration(seconds: number): string {
	const h = Math.floor(seconds / 3600);
	const m = Math.round((seconds % 3600) / 60);
	if (h === 0) return `${m} min`;
	return m ? `${h} h ${m} min` : `${h} h`;
}

export function fmtGrams(g: number): string {
	return g >= 100 ? `${Math.round(g)} g` : `${g.toFixed(1)} g`;
}

export function fmtAgo(ts: number): string {
	const s = Math.round((Date.now() - ts) / 1000);
	if (s < 60) return "just now";
	if (s < 3600) return `${Math.floor(s / 60)} min ago`;
	if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
	return new Date(ts).toLocaleDateString("en-MY", { day: "numeric", month: "short" });
}

export function fmtTime(ts: number): string {
	return new Date(ts).toLocaleTimeString("en-MY", { hour: "numeric", minute: "2-digit" });
}

export function fmtDateTime(ts: number): string {
	return new Date(ts).toLocaleString("en-MY", {
		day: "numeric",
		month: "short",
		hour: "numeric",
		minute: "2-digit",
	});
}

/** An estimated time: just the time when it's today, otherwise with the date. */
export function fmtEta(ts: number): string {
	return new Date(ts).toDateString() === new Date().toDateString() ? fmtTime(ts) : fmtDateTime(ts);
}

export const STATUS_LABEL: Record<JobStatus, string> = {
	draft: "Draft",
	pending_approval: "Waiting for approval",
	rejected: "Not approved",
	queued: "In queue",
	assigned: "Starting soon",
	slot_offered: "Your turn to print",
	printing: "Printing",
	done: "Ready to collect",
	held: "Waiting at the lab",
	collected: "Collected",
	failed: "Failed",
	cancelled: "Cancelled",
};

const STATUS_TONE: Record<JobStatus, string> = {
	draft: "neutral",
	pending_approval: "warn",
	rejected: "bad",
	queued: "info",
	assigned: "info",
	slot_offered: "accent",
	printing: "accent",
	done: "good",
	held: "good",
	collected: "neutral",
	failed: "bad",
	cancelled: "neutral",
};

export function StatusBadge({ status }: { status: JobStatus }) {
	return <span className={`badge tone-${STATUS_TONE[status]}`}>{STATUS_LABEL[status]}</span>;
}

export const PRINTER_STATUS_LABEL: Record<PrinterStatus, string> = {
	idle: "Free",
	reserved: "Starting",
	printing: "Printing",
	awaiting_clear: "Waiting for collection",
	offline: "Offline",
};

export const MODE_LABEL: Record<PrinterMode, string> = {
	auto: "Automatic",
	tech_manual: "Technician prints",
	student_self: "Students print",
	simulated: "Simulated",
};

/** How worried to be about a spool: "bad" is below its low threshold, "warn" is getting there. */
export type StockLevel = "ok" | "warn" | "bad";
export function stockLevel(
	s: Pick<Spool, "remainingGrams" | "initialGrams" | "lowThresholdGrams">,
): StockLevel {
	if (s.remainingGrams < s.lowThresholdGrams) return "bad";
	if (s.remainingGrams < Math.max(2 * s.lowThresholdGrams, 0.25 * s.initialGrams)) return "warn";
	return "ok";
}
export const STOCK_LABEL: Record<StockLevel, string> = { ok: "", warn: "Running low", bad: "Low" };

/** Thin filament gauge, coloured by stock level. */
export function StockBar({
	spool,
}: {
	spool: Pick<Spool, "remainingGrams" | "initialGrams" | "lowThresholdGrams">;
}) {
	const pct = Math.max(0, Math.min(1, spool.remainingGrams / spool.initialGrams));
	return (
		<div
			className={`stock-bar stock-${stockLevel(spool)}`}
			role="meter"
			aria-valuemin={0}
			aria-valuemax={spool.initialGrams}
			aria-valuenow={Math.round(spool.remainingGrams)}
			aria-label="Filament left"
		>
			<div style={{ width: `${pct * 100}%` }} />
		</div>
	);
}

export function ColourDot({ hex, title }: { hex: string; title?: string }) {
	return <span className="dot" style={{ background: hex }} title={title} />;
}

/** Plate preview image (private; served through the API with the session cookie). */
export function Preview({
	job,
	size = "md",
}: {
	job: Pick<JobSummary, "id" | "hasPreview" | "title">;
	size?: "sm" | "md" | "lg";
}) {
	const [failed, setFailed] = useState(false);
	if (!job.hasPreview || failed)
		return (
			<div className={`preview preview-${size} preview-empty`} aria-label="No preview available">
				<svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true">
					<path
						d="M12 3 3 7.5v9L12 21l9-4.5v-9L12 3Zm0 2.2 6.6 3.3L12 11.8 5.4 8.5 12 5.2Z"
						fill="currentColor"
					/>
				</svg>
			</div>
		);
	return (
		<img
			className={`preview preview-${size}`}
			src={`/api/jobs/${job.id}/preview`}
			alt={`Plate preview of ${job.title}`}
			loading="lazy"
			onError={() => setFailed(true)}
		/>
	);
}

export function ProgressBar({ value, label }: { value: number; label?: string }) {
	const pct = Math.round(value * 100);
	return (
		<div
			className="progress"
			role="progressbar"
			aria-valuenow={pct}
			aria-valuemin={0}
			aria-valuemax={100}
			aria-label={label}
		>
			<div className="progress-fill" style={{ width: `${pct}%` }} />
		</div>
	);
}

/** Star outline, or filled when `filled` (a boosted print). */
export function StarIcon({ filled = false }: { filled?: boolean }) {
	return (
		<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
			<path
				d="M12 3.5l2.6 5.3 5.9.9-4.25 4.1 1 5.85L12 16.9l-5.25 2.75 1-5.85L3.5 9.7l5.9-.9z"
				fill={filled ? "currentColor" : "none"}
				stroke="currentColor"
				strokeWidth="1.8"
				strokeLinejoin="round"
			/>
		</svg>
	);
}

export function XIcon() {
	return (
		<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
			<path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
		</svg>
	);
}

/** Button that runs an async action, shows a busy state, and reports errors. */
export function ActionButton({
	onClick,
	children,
	kind = "secondary",
	confirm: confirmText,
	disabled,
	className,
	label,
}: {
	onClick: () => Promise<unknown>;
	children: ReactNode;
	kind?: "primary" | "secondary" | "danger" | "ghost";
	confirm?: string;
	disabled?: boolean;
	className?: string;
	/** Accessible name and tooltip, for icon-only buttons. */
	label?: string;
}) {
	const [busy, setBusy] = useState(false);
	return (
		<button
			aria-label={label}
			title={label}
			className={`btn btn-${kind}${className ? ` ${className}` : ""}`}
			disabled={busy || disabled}
			onClick={async () => {
				if (confirmText && !window.confirm(confirmText)) return;
				setBusy(true);
				try {
					await onClick();
				} catch (e) {
					toast(e instanceof Error ? e.message : "Something went wrong", "bad");
				} finally {
					setBusy(false);
				}
			}}
		>
			{children}
		</button>
	);
}

// ---------------------------------------------------------------- toasts

type Toast = { id: number; text: string; tone: "good" | "bad" | "info" };
let toasts: Toast[] = [];
const toastListeners = new Set<() => void>();
export function toast(text: string, tone: Toast["tone"] = "good") {
	const id = Date.now() + Math.random();
	toasts = [...toasts, { id, text, tone }];
	toastListeners.forEach((l) => l());
	setTimeout(() => {
		toasts = toasts.filter((t) => t.id !== id);
		toastListeners.forEach((l) => l());
	}, 4500);
}
export function Toasts() {
	const list = useSyncExternalStore(
		(cb) => {
			toastListeners.add(cb);
			return () => toastListeners.delete(cb);
		},
		() => toasts,
	);
	return (
		<div className="toasts" role="status" aria-live="polite">
			{list.map((t) => (
				<div key={t.id} className={`toast tone-${t.tone}`}>
					{t.text}
				</div>
			))}
		</div>
	);
}

/** Statuses a technician can call off with the X: from waiting for approval to waiting at the lab. */
const CANCEL_WORDS: Partial<Record<JobStatus, { label: string; confirm: string }>> = {
	pending_approval: { label: "Remove this request", confirm: "Remove request" },
	queued: { label: "Remove from the queue", confirm: "Remove from queue" },
	assigned: { label: "Cancel this print", confirm: "Cancel print" },
	slot_offered: { label: "Cancel this print", confirm: "Cancel print" },
	printing: { label: "Stop and cancel this print", confirm: "Stop and cancel" },
	done: { label: "Cancel: it won't be collected", confirm: "Cancel print" },
	held: { label: "Cancel: it won't be collected", confirm: "Cancel print" },
};

/**
 * The technician's X on a print: opens a row for an optional reason, then cancels it and emails
 * the student. Uses `display: contents`, so inside a flex row the reason row wraps onto its own line.
 */
export function TechCancel({ job: j, onDone }: { job: JobSummary; onDone: () => void }) {
	const [open, setOpen] = useState(false);
	const [reason, setReason] = useState("");
	const words = CANCEL_WORDS[j.status];
	if (!words) return null;
	return (
		<div className="tech-cancel">
			<button
				className="btn btn-ghost icon-btn"
				aria-label={words.label}
				title={words.label}
				aria-expanded={open}
				onClick={(e) => {
					e.preventDefault();
					e.stopPropagation();
					setOpen(!open);
					setReason("");
				}}
			>
				<XIcon />
			</button>
			{open && (
				<div className="actions remove-row" onClick={(e) => e.preventDefault()}>
					<input
						className="grow"
						autoFocus
						placeholder="Reason for the student (optional)"
						value={reason}
						onChange={(e) => setReason(e.target.value)}
					/>
					<ActionButton
						kind="danger"
						onClick={async () => {
							await post(`/jobs/${j.id}/cancel`, { reason });
							toast(
								`${words.confirm.split(" ")[0] === "Remove" ? "Removed" : "Cancelled"}. ${j.ownerName} gets an email.`,
							);
							setOpen(false);
							onDone();
						}}
					>
						{words.confirm}
					</ActionButton>
					<button className="btn btn-ghost" onClick={() => setOpen(false)}>
						Back
					</button>
				</div>
			)}
		</div>
	);
}
