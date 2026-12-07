// Lab technician side. Design rule: the only thing the technician *has* to do is approve
// or reject. Everything else is optional control.

import { useState } from "react";
import type {
	JobSummary,
	Printer,
	PrinterMode,
	Settings,
	Spool,
	UsageStats,
	User,
} from "../shared/types.ts";
import {
	ActionButton,
	ColourDot,
	Link,
	MODE_LABEL,
	PRINTER_STATUS_LABEL,
	Preview,
	STOCK_LABEL,
	StockBar,
	ProgressBar,
	StatusBadge,
	api,
	fmtAgo,
	fmtDateTime,
	fmtDuration,
	fmtEta,
	fmtGrams,
	fmtTime,
	post,
	stockLevel,
	toast,
	usePoll,
	StarIcon,
	TechCancel,
} from "./lib.tsx";
import { JobActions } from "./student.tsx";

// ---------------------------------------------------------------- approvals

export function Approvals() {
	const { data, reload } = usePoll<{ jobs: JobSummary[] }>(
		"/jobs?scope=all&status=pending_approval",
	);
	const jobs = data?.jobs ?? [];
	return (
		<div className="page">
			<header className="page-head">
				<div>
					<h1>Approvals</h1>
					<p className="muted">
						{data
							? jobs.length
								? `${jobs.length} print${jobs.length > 1 ? "s" : ""} waiting for your OK.`
								: "Students' print requests wait here for your OK."
							: "Loading…"}
					</p>
				</div>
			</header>
			{data && !jobs.length ? (
				<>
					<div className="empty all-clear">
						<span className="all-clear-mark" aria-hidden="true">
							<svg width="20" height="20" viewBox="0 0 20 20" fill="none">
								<path
									d="M4.5 10.5 8.25 14 15.5 6.5"
									stroke="currentColor"
									strokeWidth="2.25"
									strokeLinecap="round"
									strokeLinejoin="round"
								/>
							</svg>
						</span>
						<h2>All caught up</h2>
						<p className="muted">
							New print requests appear here{"\u00a0"}(and in Telegram, if it's linked).
						</p>
					</div>
					<NeedsYou />
					<LabGlance />
				</>
			) : (
				<div className="stack">
					{jobs.map((j) => (
						<ApprovalCard key={j.id} job={j} onDone={reload} />
					))}
					<NeedsYou />
				</div>
			)}
		</div>
	);
}

/** What the technician still has to do by hand: start, finish, collect or hand over a print. */
const NEEDS_YOU: Record<string, (j: JobSummary) => string | null> = {
	assigned: (j) => (j.printerMode === "tech_manual" ? `Start it on ${j.printerName}` : null),
	done: (j) =>
		`Finished on ${j.printerName ?? "the printer"}: hand it over or take it off the plate`,
	held: () => "Waiting at the hub: hand it over when the student comes",
};

function NeedsYou() {
	const { data, reload } = usePoll<{ jobs: JobSummary[] }>(
		"/jobs?scope=all&status=assigned,printing,done,held",
		8000,
	);
	const jobs = (data?.jobs ?? [])
		.map((j) => ({ j, what: NEEDS_YOU[j.status]?.(j) ?? null }))
		.filter((x): x is { j: JobSummary; what: string } => !!x.what)
		.sort((a, b) => a.j.updatedAt - b.j.updatedAt);
	if (!jobs.length) return null;
	return (
		<section>
			<h2 className="section-title">Needs you ({jobs.length})</h2>
			<div className="list">
				{jobs.map(({ j, what }) => (
					<div key={j.id} className="list-row needs-you-row">
						<Preview job={j} size="sm" />
						<Link to={`/jobs/${j.id}`} className="grow">
							<div className="row-title">{j.title}</div>
							<div className="muted small">
								{j.ownerName} · {what}
							</div>
						</Link>
						{/* Includes the X to cancel. */}
						<JobActions job={j} isOwner={false} isTech onChange={reload} />
					</div>
				))}
			</div>
		</section>
	);
}

/** Shown when nothing needs approving: the state of the lab in one look. */
function LabGlance() {
	const printers = usePoll<{ printers: Printer[] }>("/printers", 8000).data?.printers;
	const spools = usePoll<{ spools: Spool[] }>("/spools", 30000).data?.spools;
	const queued = usePoll<{ jobs: JobSummary[] }>("/jobs?scope=all&status=queued", 8000).data?.jobs;
	if (!printers || !spools || !queued) return null;
	const count = (st: string) => printers.filter((p) => p.status === st).length;
	const low = spools
		.filter((s) => stockLevel(s) !== "ok")
		.sort((a, b) => a.remainingGrams - b.remainingGrams);
	const tiles = [
		{ to: "/tech/printers", value: count("idle"), label: `of ${printers.length} printers free` },
		{ to: "/tech/printers", value: count("printing"), label: "printing now" },
		{
			to: "/tech/printers",
			value: count("awaiting_clear"),
			label: "need the bed cleared",
			tone: count("awaiting_clear") ? "warn" : "",
		},
		{ to: "/tech/queue", value: queued.length, label: "waiting in the queue" },
	];
	return (
		<section>
			<h2 className="section-title">The hub right now</h2>
			<div className="glance">
				{tiles.map((t) => (
					<Link
						key={t.label}
						to={t.to}
						className={`total glance-tile ${t.tone ? `tone-${t.tone}` : ""}`}
					>
						<div className="total-value">{t.value}</div>
						<div className="small">{t.label}</div>
					</Link>
				))}
			</div>
			{low.length > 0 && (
				<Link to="/tech/filament" className="card low-stock">
					<div className="row-title">Filament running low</div>
					{low.map((s) => (
						<div key={s.id} className="low-stock-row">
							<ColourDot hex={s.colorHex} />
							<span className="grow">
								{s.colorName} {s.material}
							</span>
							<span className={`badge tone-${stockLevel(s)}`}>
								{fmtGrams(s.remainingGrams)} left
							</span>
						</div>
					))}
				</Link>
			)}
		</section>
	);
}

/** One-tap comments for the most common problems; they add to the comment box. */
const QUICK_REASONS = [
	"Needs supports.",
	"Too big for the bed.",
	"Print time too long, please split it.",
	"Wrong filament or colour.",
	"Not sliced for the A1, please re-slice.",
	"Please add a brim.",
];

function ApprovalCard({ job: j, onDone }: { job: JobSummary; onDone: () => void }) {
	const [comment, setComment] = useState("");
	return (
		<article className="card job-card">
			<div className="job-card-preview">
				<Preview job={j} size="md" />
			</div>
			<div className="job-card-body">
				<div className="job-card-head">
					<Link to={`/jobs/${j.id}`} className="row-title">
						{j.title}
					</Link>
					<span className="muted small nowrap">{fmtAgo(j.createdAt)}</span>
				</div>
				<div className="meta">
					<span title={j.ownerEmail}>
						{j.ownerName} · <span className="muted">{j.ownerEmail}</span>
					</span>
					<span>{fmtDuration(j.estSeconds)}</span>
					<span>
						<ColourDot hex={j.colorHex} /> {fmtGrams(j.estGrams)} {j.material}
					</span>
					<span>for {j.printerModel || "?"}</span>
				</div>
				{j.note && <p className="note">“{j.note}”</p>}
				{j.ai && (
					<div className={`ai-box compact ${j.ai.warnings.length ? "tone-warn" : "tone-good"}`}>
						<p>
							<b>{j.ai.source === "ilmu" ? "AI check: " : "Check: "}</b>
							{j.ai.summary}
						</p>
						{j.ai.warnings.length > 0 && (
							<ul>
								{j.ai.warnings.map((w) => (
									<li key={w}>{w}</li>
								))}
							</ul>
						)}
					</div>
				)}
				<label className="field comment-field">
					<span>Comment to the student (optional, sent with Approve or Reject)</span>
					<textarea
						rows={2}
						maxLength={500}
						placeholder="e.g. Please add supports under the overhang and resubmit."
						value={comment}
						onChange={(e) => setComment(e.target.value)}
					/>
				</label>
				<div className="quick-reasons" aria-label="Quick comments">
					{QUICK_REASONS.map((r) => (
						<button
							key={r}
							type="button"
							className="btn btn-ghost btn-small"
							onClick={() => setComment((c) => (c.trim() ? `${c.trim()} ${r}` : r))}
						>
							+ {r}
						</button>
					))}
				</div>
				<div className="actions">
					<ActionButton
						kind="primary"
						onClick={async () => {
							await post(`/jobs/${j.id}/approve`, { comment });
							toast(comment.trim() ? "Approved, comment sent." : "Approved and queued.");
							onDone();
						}}
					>
						Approve
					</ActionButton>
					<ActionButton
						kind="danger"
						confirm={
							comment.trim()
								? "Reject this print and send your comment?"
								: "Reject without a comment? The student won't know why."
						}
						onClick={async () => {
							await post(`/jobs/${j.id}/reject`, { comment });
							toast("Rejected.");
							onDone();
						}}
					>
						Reject
					</ActionButton>
					<a className="btn btn-ghost" href={`/api/jobs/${j.id}/file`}>
						Download
					</a>
				</div>
			</div>
		</article>
	);
}

// ---------------------------------------------------------------- printers

export function Printers() {
	const { data, reload } = usePoll<{ printers: Printer[]; automaticReady: boolean }>("/printers");
	const spools = usePoll<{ spools: Spool[] }>("/spools", 0);
	const [adding, setAdding] = useState(false);
	const printers = data?.printers ?? [];
	const automaticReady = !!data?.automaticReady;
	const maxUsage = Math.max(1, ...printers.map((p) => p.usageSeconds7d));
	return (
		<div className="page">
			<header className="page-head">
				<div>
					<h1>Printers</h1>
					<p className="muted">
						Jobs go to the free printer with the right filament and the fewest print-hours this
						week.
					</p>
				</div>
				<button className="btn btn-secondary" onClick={() => setAdding((a) => !a)}>
					Add printer
				</button>
			</header>
			{adding && (
				<AddPrinter automaticReady={automaticReady} onDone={() => (setAdding(false), reload())} />
			)}
			{printers.length > 0 && (
				<LabMode printers={printers} automaticReady={automaticReady} onChange={reload} />
			)}
			<div className="grid">
				{printers.map((p) => (
					<PrinterCard
						key={p.id}
						printer={p}
						spools={spools.data?.spools ?? []}
						maxUsage={maxUsage}
						automaticReady={automaticReady}
						onChange={() => (reload(), spools.reload())}
					/>
				))}
			</div>
		</div>
	);
}

/** Mode options; Automatic is greyed out until a bridge laptop has connected. */
function ModeOptions({ automaticReady, keep }: { automaticReady: boolean; keep?: PrinterMode }) {
	return (
		<>
			{Object.entries(MODE_LABEL).map(([k, v]) => (
				<option key={k} value={k} disabled={k === "auto" && !automaticReady && keep !== "auto"}>
					{k === "auto" && !automaticReady ? `${v} (needs a bridge laptop)` : v}
				</option>
			))}
		</>
	);
}

/** Lab-wide "How prints start": sets every printer at once. Busy printers switch after their print. */
function LabMode({
	printers,
	automaticReady,
	onChange,
}: {
	printers: Printer[];
	automaticReady: boolean;
	onChange: () => void;
}) {
	const targets = new Set(printers.map((p) => p.pendingMode ?? p.mode));
	const current = targets.size === 1 ? [...targets][0]! : "";
	const waiting = printers.filter((p) => p.pendingMode).length;
	return (
		<section className="card form-row">
			<label className="field">
				<span>How prints start, on every printer</span>
				<select
					value={current}
					onChange={async (e) => {
						const r = await post<{ waiting: number }>("/printers/mode", {
							mode: e.target.value,
						}).catch((err: Error) => (toast(err.message, "bad"), null));
						if (r)
							toast(
								r.waiting
									? `Changed. ${r.waiting} busy printer${r.waiting > 1 ? "s" : ""} will switch after the current print.`
									: "Changed on every printer.",
							);
						onChange();
					}}
				>
					{!current && (
						<option value="" disabled>
							Different per printer
						</option>
					)}
					<ModeOptions automaticReady={automaticReady} />
				</select>
			</label>
			<p className="muted small">
				{waiting
					? `${waiting} printer${waiting > 1 ? "s are" : " is"} busy and will switch after the current print. `
					: ""}
				You can still change a single printer under its Printer settings.
				{!automaticReady &&
					" Automatic needs a bridge laptop connected first (Settings → Bridge laptops)."}
			</p>
		</section>
	);
}

function AddPrinter({ automaticReady, onDone }: { automaticReady: boolean; onDone: () => void }) {
	const [name, setName] = useState("");
	const [model, setModel] = useState("A1");
	const [mode, setMode] = useState<PrinterMode>("simulated");
	return (
		<div className="card form-row">
			<label className="field">
				<span>Name</span>
				<input value={name} onChange={(e) => setName(e.target.value)} placeholder="A1 #3" />
			</label>
			<label className="field">
				<span>Model</span>
				<select value={model} onChange={(e) => setModel(e.target.value)}>
					<option>A1</option>
					<option>A1 mini</option>
					<option>P1S</option>
					<option>X1 Carbon</option>
				</select>
			</label>
			<label className="field">
				<span>How prints start</span>
				<select value={mode} onChange={(e) => setMode(e.target.value as PrinterMode)}>
					<ModeOptions automaticReady={automaticReady} />
				</select>
			</label>
			<ActionButton
				kind="primary"
				onClick={async () => {
					await post("/printers", { name, model, mode });
					toast("Printer added.");
					onDone();
				}}
			>
				Add
			</ActionButton>
		</div>
	);
}

function PrinterCard({
	printer: p,
	spools,
	maxUsage,
	automaticReady,
	onChange,
}: {
	printer: Printer;
	spools: Spool[];
	maxUsage: number;
	automaticReady: boolean;
	onChange: () => void;
}) {
	const [editing, setEditing] = useState(false);
	const [addingSpool, setAddingSpool] = useState(false);
	const j = p.currentJob;
	const stale = p.mode === "auto" && (!p.lastSeenAt || Date.now() - p.lastSeenAt > 120_000);
	const unloaded = spools.filter((s) => !s.printerId);
	const patch = async (body: object, msg: string) => {
		await api(`/printers/${p.id}`, { method: "PATCH", json: body });
		toast(msg);
		onChange();
	};
	return (
		<article className={`card printer-card status-${p.status}`}>
			<div className="printer-head">
				<div>
					<div className="row-title">{p.name}</div>
					<div className="muted small">
						{p.model} · {MODE_LABEL[p.mode]}
					</div>
				</div>
				<span className={`badge printer-${p.status}`}>{PRINTER_STATUS_LABEL[p.status]}</span>
			</div>
			{stale && (
				<p className="error-box small">
					The bridge laptop hasn't checked in. Auto-dispatch to this printer is paused.
				</p>
			)}

			{j ? (
				<Link to={`/jobs/${j.id}`} className="printer-job">
					<Preview job={j} size="sm" />
					<div className="grow">
						<div className="row-title">{j.title}</div>
						<div className="muted small">{j.ownerName}</div>
						{j.status === "printing" && (
							<ProgressBar value={j.progress} label={`${p.name} progress`} />
						)}
						{j.status === "printing" && (
							<div className="muted small">
								{Math.round(j.progress * 100)}% ·{" "}
								{j.estReadyAt !== null
									? `about ${fmtDuration(Math.max(0, (j.estReadyAt - Date.now()) / 1000))} left, done about ${fmtEta(j.estReadyAt)}`
									: `${fmtDuration(j.estSeconds * (1 - j.progress))} left`}
							</div>
						)}
						{j.status === "slot_offered" && j.slotExpiresAt && (
							<div className="muted small">Student must start it by {fmtTime(j.slotExpiresAt)}</div>
						)}
						{j.status !== "printing" && j.status !== "slot_offered" && (
							<StatusBadge status={j.status} />
						)}
					</div>
				</Link>
			) : (
				<p className="muted small printer-empty">
					{p.status === "offline" ? "Out of rotation." : "Nothing on it."}
				</p>
			)}

			{p.bookedUntil !== null && (
				<p className="muted small">
					Then {p.plannedJobs} queued print{p.plannedJobs > 1 ? "s" : ""}, until about{" "}
					{fmtEta(p.bookedUntil)} (estimated).
				</p>
			)}

			<TechJobActions printer={p} onChange={onChange} />

			<div className="spool-line">
				{p.spool ? (
					<>
						<ColourDot hex={p.spool.colorHex} />
						<span>
							{p.spool.colorName} {p.spool.material}
						</span>
						<span className={`small stock-text stock-${stockLevel(p.spool)}`}>
							{fmtGrams(p.spool.remainingGrams)} left
						</span>
					</>
				) : (
					<span className="muted small">No filament loaded</span>
				)}
				{!["printing", "reserved"].includes(p.status) && (
					<select
						className="btn btn-secondary small spool-select"
						aria-label={`Change filament on ${p.name}`}
						value=""
						onChange={async (e) => {
							const v = e.target.value;
							if (v === "new") return setAddingSpool(true);
							await post(`/printers/${p.id}/spool`, { spoolId: v === "none" ? null : v }).catch(
								(err: Error) => toast(err.message, "bad"),
							);
							onChange();
						}}
					>
						<option value="">{p.spool ? "Swap spool…" : "Load spool…"}</option>
						{unloaded.map((s) => (
							<option key={s.id} value={s.id}>
								{s.colorName} {s.material} ({fmtGrams(s.remainingGrams)})
							</option>
						))}
						<option value="new">+ New spool…</option>
						{p.spool && <option value="none">Unload</option>}
					</select>
				)}
			</div>
			{addingSpool && !["printing", "reserved"].includes(p.status) && (
				<AddSpool printerId={p.id} onDone={() => (setAddingSpool(false), onChange())} />
			)}

			{p.spool && <StockBar spool={p.spool} />}

			<div className="usage-line" title="Print time over the last 7 days">
				<span className="muted small">This week</span>
				<div className="usage-bar">
					<div style={{ width: `${(p.usageSeconds7d / maxUsage) * 100}%` }} />
				</div>
				<span className="muted small">{fmtDuration(p.usageSeconds7d)}</span>
			</div>

			<div className="actions">
				<button
					className="btn btn-secondary small"
					aria-expanded={editing}
					onClick={() => setEditing((e) => !e)}
				>
					{editing ? "Close settings" : "Printer settings"}
				</button>
			</div>
			{editing && (
				<div className="printer-edit">
					<label className="field">
						<span>How prints start</span>
						<select
							value={p.mode}
							onChange={(e) =>
								patch({ mode: e.target.value }, "Mode changed.").catch((err: Error) =>
									toast(err.message, "bad"),
								)
							}
						>
							<ModeOptions automaticReady={automaticReady} keep={p.mode} />
						</select>
					</label>
					{p.pendingMode && (
						<p className="muted small">
							Switches to <b>{MODE_LABEL[p.pendingMode]}</b> after the current print.
						</p>
					)}
					<p className="muted small">
						<b>Automatic</b>: the bridge laptop sends jobs to the printer. <b>Technician prints</b>:
						you start each job by hand. <b>Students print</b>: the student gets a slot and starts
						it. <b>Simulated</b>: a fake printer for demos.
					</p>
					<div className="actions">
						{p.status === "offline" ? (
							<ActionButton onClick={() => patch({ offline: false }, "Back in rotation.")}>
								Put back in rotation
							</ActionButton>
						) : (
							<ActionButton onClick={() => patch({ offline: true }, "Taken out of rotation.")}>
								Take offline
							</ActionButton>
						)}
						<ActionButton
							kind="ghost"
							confirm={`Remove ${p.name}?`}
							onClick={async () => {
								await api(`/printers/${p.id}`, { method: "DELETE" });
								onChange();
							}}
						>
							Remove
						</ActionButton>
					</div>
					<p className="muted small">
						Printer ID for the bridge config: <code>{p.id}</code>
					</p>
				</div>
			)}
		</article>
	);
}

/** Emails the student again that their print is waiting to be collected. */
function RemindButton({ job: j, onDone }: { job: JobSummary; onDone?: () => void }) {
	return (
		<ActionButton
			onClick={async () => {
				const r = await post<{ emailSent: boolean }>(`/jobs/${j.id}/remind`);
				if (r.emailSent) toast(`Emailed ${j.ownerName} to collect it.`);
				else toast("Email isn't set up for this student, so nothing was sent.", "bad");
				onDone?.();
			}}
		>
			Email student
		</ActionButton>
	);
}

/** What the technician can do with the job on a printer right now. */
function TechJobActions({ printer: p, onChange }: { printer: Printer; onChange: () => void }) {
	const j = p.currentJob;
	const act = (path: string, msg: string, body?: unknown) => async () => {
		await post(path, body);
		toast(msg);
		onChange();
	};
	const buttons = [];
	if (j?.status === "assigned" && p.mode === "tech_manual") {
		buttons.push(
			<a key="dl" className="btn btn-secondary" href={`/api/jobs/${j.id}/file`}>
				Download file
			</a>,
			<ActionButton
				key="s"
				kind="primary"
				onClick={act(`/jobs/${j.id}/started`, "Marked as printing.")}
			>
				I've started it
			</ActionButton>,
		);
	}
	if (j?.status === "slot_offered") {
		buttons.push(
			<ActionButton key="s" onClick={act(`/jobs/${j.id}/started`, "Marked as printing.")}>
				Mark started
			</ActionButton>,
		);
	}
	if (j?.status === "printing" && (p.mode === "tech_manual" || p.mode === "student_self")) {
		buttons.push(
			<ActionButton
				key="d"
				kind="primary"
				onClick={act(`/jobs/${j.id}/done`, "Marked as finished.")}
			>
				Finished
			</ActionButton>,
		);
	}
	if (j?.status === "printing") {
		buttons.push(
			<ActionButton
				key="f"
				kind="ghost"
				onClick={async () => {
					const reason = window.prompt("Why is it stopping? (e.g. spaghetti, warping)", "");
					if (reason === null) return;
					const manual = p.mode === "tech_manual" || p.mode === "student_self";
					if (!manual) return act(`/jobs/${j.id}/failed`, "Stopping the print.", { reason })();
					// Manual printers don't report progress, so ask: the filament used is worked out from it.
					const pct = window.prompt("Roughly how far did it get? (0 to 100%)", "50");
					if (pct === null) return;
					const progress = Math.max(0, Math.min(100, Number(pct) || 0)) / 100;
					await act(`/jobs/${j.id}/failed`, "Marked as failed.", { reason, progress })();
				}}
			>
				{p.mode === "tech_manual" || p.mode === "student_self" ? "Failed" : "Stop print"}
			</ActionButton>,
		);
	}
	if (p.status === "awaiting_clear") {
		buttons.push(
			<ActionButton
				key="c"
				kind="primary"
				onClick={act(`/printers/${p.id}/clear-bed`, "Plate cleared.")}
			>
				Plate cleared
			</ActionButton>,
		);
	}
	if (j?.status === "done") buttons.push(<RemindButton key="r" job={j} onDone={onChange} />);
	if (j) buttons.push(<TechCancel key="x" job={j} onDone={onChange} />);
	return buttons.length ? <div className="actions">{buttons}</div> : null;
}

// ---------------------------------------------------------------- queue

export function Queue() {
	const { data, reload } = usePoll<{ jobs: JobSummary[] }>(
		"/jobs?scope=all&status=queued,assigned,slot_offered,printing,done,held",
	);
	const jobs = data?.jobs ?? [];
	const queued = jobs
		.filter((j) => j.status === "queued")
		.sort((a, b) => (a.queuePosition ?? 0) - (b.queuePosition ?? 0));
	const onPrinters = jobs.filter((j) => j.status !== "queued" && j.status !== "held");
	const held = jobs.filter((j) => j.status === "held");
	const move = (j: JobSummary, action: string) => async () => {
		await post(`/jobs/${j.id}/priority`, { action });
		reload();
	};
	return (
		<div className="page">
			<header className="page-head">
				<div>
					<h1>Queue</h1>
					<p className="muted">
						First come, first served. You can move a print up if it's urgent; you don't have to.
					</p>
				</div>
			</header>
			<section>
				<h2 className="section-title">Waiting ({queued.length})</h2>
				{!queued.length && <p className="muted">The queue is empty.</p>}
				<div className="list">
					{queued.map((j) => (
						<div key={j.id} className="list-row">
							<span className="queue-pos">{j.queuePosition}</span>
							<Preview job={j} size="sm" />
							<Link to={`/jobs/${j.id}`} className="grow">
								<div className="row-title">
									{j.title} {j.priority > 0 && <span className="badge tone-accent">Priority</span>}
								</div>
								<div className="muted small">
									{j.ownerName} · {fmtDuration(j.estSeconds)} · <ColourDot hex={j.colorHex} />{" "}
									{fmtGrams(j.estGrams)} {j.material} · {j.printerModel}
									{j.estStartAt !== null && ` · starts about ${fmtEta(j.estStartAt)}`}
								</div>
								{j.waitingFor && (
									<div className="small waiting-for">
										{j.estStartAt !== null ? "Waiting" : "On hold"}: {j.waitingFor}
									</div>
								)}
							</Link>
							<div className="actions tight">
								{j.wasBoosted ? (
									<ActionButton
										kind="ghost"
										className="icon-btn starred"
										label="Undo priority (back to its old place)"
										onClick={move(j, "undo_top")}
									>
										<StarIcon filled />
									</ActionButton>
								) : (
									<ActionButton
										kind="ghost"
										className="icon-btn"
										label="Prioritise (move to the top)"
										onClick={move(j, "top")}
									>
										<StarIcon />
									</ActionButton>
								)}
								<ActionButton kind="ghost" onClick={move(j, "up")}>
									↑
								</ActionButton>
								<ActionButton kind="ghost" onClick={move(j, "down")}>
									↓
								</ActionButton>
							</div>
							<TechCancel job={j} onDone={reload} />
						</div>
					))}
				</div>
			</section>
			<section>
				<h2 className="section-title">On printers ({onPrinters.length})</h2>
				<div className="list">
					{onPrinters.map((j) => (
						<div key={j.id} className="list-row">
							<Preview job={j} size="sm" />
							<Link to={`/jobs/${j.id}`} className="grow">
								<div className="row-title">{j.title}</div>
								<div className="muted small">
									{j.ownerName} · {j.printerName}
									{j.printerModelName ? ` (${j.printerModelName})` : ""}
								</div>
							</Link>
							<StatusBadge status={j.status} />
							<TechCancel job={j} onDone={reload} />
						</div>
					))}
				</div>
			</section>
			{held.length > 0 && (
				<section>
					<h2 className="section-title">Waiting at the hub ({held.length})</h2>
					<p className="muted small">
						Taken off the printer. Hand each one over when its student comes for it.
					</p>
					<div className="list">
						{held.map((j) => (
							<div key={j.id} className="list-row">
								<Preview job={j} size="sm" />
								<Link to={`/jobs/${j.id}`} className="grow">
									<div className="row-title">{j.title}</div>
									<div className="muted small">{j.ownerName}</div>
								</Link>
								<ActionButton
									kind="primary"
									onClick={async () => {
										await post(`/jobs/${j.id}/handover`);
										toast("Marked as handed over.");
										reload();
									}}
								>
									Handed to student
								</ActionButton>
								<RemindButton job={j} onDone={reload} />
								<TechCancel job={j} onDone={reload} />
							</div>
						))}
					</div>
				</section>
			)}
		</div>
	);
}

// ---------------------------------------------------------------- filament

export function Filament() {
	const { data, reload } = usePoll<{ spools: Spool[] }>("/spools", 8000);
	const printers = usePoll<{ printers: Printer[] }>("/printers", 0);
	const [adding, setAdding] = useState(false);
	const spools = data?.spools ?? [];
	const byMaterial = new Map<string, number>();
	for (const s of spools)
		byMaterial.set(s.material, (byMaterial.get(s.material) ?? 0) + s.remainingGrams);
	const printerName = (id: string | null) => printers.data?.printers.find((p) => p.id === id)?.name;
	return (
		<div className="page">
			<header className="page-head">
				<div>
					<h1>Filament</h1>
					<p className="muted">
						Updated automatically after every print. Correct a spool if you weigh it.
					</p>
				</div>
				<div className="actions">
					<a className="btn btn-ghost" href="/api/usage.csv">
						Export history (CSV)
					</a>
					<button className="btn btn-secondary" onClick={() => setAdding((a) => !a)}>
						Add spool
					</button>
				</div>
			</header>
			<div className="totals">
				{[...byMaterial].map(([m, g]) => (
					<div key={m} className="total">
						<div className="total-value">{(g / 1000).toFixed(2)} kg</div>
						<div className="muted small">{m} in stock</div>
					</div>
				))}
			</div>
			{adding && <AddSpool onDone={() => (setAdding(false), reload())} />}
			<div className="list">
				{spools.map((s) => (
					<SpoolRow key={s.id} spool={s} printerName={printerName(s.printerId)} onChange={reload} />
				))}
			</div>
		</div>
	);
}

function SpoolRow({
	spool: s,
	printerName,
	onChange,
}: {
	spool: Spool;
	printerName?: string;
	onChange: () => void;
}) {
	const level = stockLevel(s);
	return (
		<div className="list-row spool-row">
			<span className="spool-swatch" style={{ background: s.colorHex }} />
			<div className="grow">
				<div className="row-title">
					{s.colorName} {s.material}{" "}
					{level !== "ok" && <span className={`badge tone-${level}`}>{STOCK_LABEL[level]}</span>}
				</div>
				<div className="muted small">
					{printerName ? `Loaded on ${printerName}` : "On the shelf"}
				</div>
				<StockBar spool={s} />
			</div>
			<div className="right spool-amount">
				<div className={`row-title stock-text stock-${level}`}>{fmtGrams(s.remainingGrams)}</div>
				<div className="muted small">of {fmtGrams(s.initialGrams)}</div>
			</div>
			<div className="actions tight spool-actions">
				<ActionButton
					className="small"
					onClick={async () => {
						const v = window.prompt(
							`Weighed ${s.colorName} ${s.material}? Enter the filament left in grams (without the empty spool):`,
							String(Math.round(s.remainingGrams)),
						);
						if (v === null || Number.isNaN(Number(v))) return;
						await api(`/spools/${s.id}`, { method: "PATCH", json: { remainingGrams: Number(v) } });
						toast("Spool corrected.");
						onChange();
					}}
				>
					Correct
				</ActionButton>
				<ActionButton
					className="small"
					confirm="Mark this spool as used up and remove it?"
					onClick={async () => {
						await api(`/spools/${s.id}`, { method: "PATCH", json: { archived: true } });
						onChange();
					}}
				>
					Used up
				</ActionButton>
			</div>
		</div>
	);
}

/** Common filaments, so the technician picks instead of typing. Hex values are close to
 *  Bambu's own colours; "Other" lets them enter anything. */
const FILAMENT_PRESETS: { material: string; colorName: string; colorHex: string }[] = [
	...(
		[
			["White", "#FFFFFF"],
			["Black", "#000000"],
			["Grey", "#8E9089"],
			["Silver", "#A6A9AA"],
			["Red", "#C12E1F"],
			["Orange", "#FF6A13"],
			["Yellow", "#F4EE2A"],
			["Green", "#00AE42"],
			["Cyan", "#0086D6"],
			["Blue", "#0A2989"],
			["Purple", "#5E43B7"],
			["Pink", "#F55A74"],
			["Brown", "#9D432C"],
			["Beige", "#F7E6DE"],
		] as const
	).map(([colorName, colorHex]) => ({ material: "PLA", colorName, colorHex })),
	...(
		[
			["White", "#FFFFFF"],
			["Black", "#000000"],
			["Grey", "#8E9089"],
			["Clear", "#E8F1F2"],
		] as const
	).map(([colorName, colorHex]) => ({ material: "PETG", colorName, colorHex })),
	{ material: "TPU", colorName: "White", colorHex: "#FFFFFF" },
	{ material: "TPU", colorName: "Black", colorHex: "#000000" },
	{ material: "ABS", colorName: "White", colorHex: "#FFFFFF" },
	{ material: "ABS", colorName: "Black", colorHex: "#000000" },
	{ material: "ASA", colorName: "White", colorHex: "#FFFFFF" },
	{ material: "ASA", colorName: "Black", colorHex: "#000000" },
];
const SPOOL_SIZES = [1000, 750, 500, 250];

/** Add a spool. With `printerId`, it's loaded onto that printer straight away. */
function AddSpool({ onDone, printerId }: { onDone: () => void; printerId?: string }) {
	const [preset, setPreset] = useState("0");
	const [material, setMaterial] = useState("PLA");
	const [colorName, setColorName] = useState("");
	const [colorHex, setColorHex] = useState("#FFFFFF");
	const [size, setSize] = useState("1000");
	// Number boxes keep the raw text so they can be emptied while typing a new value.
	const [customSize, setCustomSize] = useState("1000");
	const [left, setLeft] = useState<string | null>(null); // null = untouched: a full spool
	const custom = preset === "other";
	const chosen = custom ? { material, colorName, colorHex } : FILAMENT_PRESETS[Number(preset)]!;
	const grams = size === "custom" ? Number(customSize) : Number(size);
	const leftGrams = left === null || left === "" ? grams : Number(left);
	const invalid = !(grams > 0) || !(leftGrams >= 0) || leftGrams > grams;
	return (
		<div className="card form-row">
			<label className="field">
				<span>Filament</span>
				<select value={preset} onChange={(e) => setPreset(e.target.value)}>
					{["PLA", "PETG", "TPU", "ABS", "ASA"].map((m) => (
						<optgroup key={m} label={m}>
							{FILAMENT_PRESETS.map((f, i) =>
								f.material === m ? (
									<option key={i} value={String(i)}>
										{f.material} {f.colorName}
									</option>
								) : null,
							)}
						</optgroup>
					))}
					<option value="other">Other…</option>
				</select>
			</label>
			{custom ? (
				<>
					<label className="field">
						<span>Material</span>
						<select value={material} onChange={(e) => setMaterial(e.target.value)}>
							{["PLA", "PETG", "TPU", "ABS", "ASA"].map((m) => (
								<option key={m}>{m}</option>
							))}
						</select>
					</label>
					<label className="field">
						<span>Colour name</span>
						<input
							value={colorName}
							onChange={(e) => setColorName(e.target.value)}
							placeholder="Matte Ivory"
						/>
					</label>
					<label className="field">
						<span>Colour</span>
						<input
							type="color"
							value={colorHex}
							onChange={(e) => setColorHex(e.target.value.toUpperCase())}
						/>
					</label>
				</>
			) : (
				<span className="field">
					<span>Colour</span>
					<span
						className="spool-swatch"
						style={{ background: chosen.colorHex }}
						title={chosen.colorHex}
					/>
				</span>
			)}
			<label className="field">
				<span>Spool size</span>
				<select value={size} onChange={(e) => setSize(e.target.value)}>
					{SPOOL_SIZES.map((g) => (
						<option key={g} value={String(g)}>
							{fmtGrams(g)}
						</option>
					))}
					<option value="custom">Other…</option>
				</select>
			</label>
			{size === "custom" && (
				<label className="field">
					<span>Size (g)</span>
					<input
						type="number"
						value={customSize}
						min={1}
						onChange={(e) => setCustomSize(e.target.value)}
					/>
				</label>
			)}
			<label className="field">
				<span>Filament left (g)</span>
				<input
					type="number"
					value={left ?? String(grams || "")}
					min={0}
					max={grams || undefined}
					placeholder={grams ? String(grams) : ""}
					onChange={(e) => setLeft(e.target.value)}
				/>
			</label>
			<ActionButton
				kind="primary"
				onClick={async () => {
					if (invalid) {
						toast(
							leftGrams > grams
								? "Filament left can't be more than the spool size."
								: "Enter the spool size and the filament left.",
							"bad",
						);
						return;
					}
					const { id } = await post<{ id: string }>("/spools", {
						...chosen,
						grams,
						remainingGrams: leftGrams,
					});
					if (printerId) await post(`/printers/${printerId}/spool`, { spoolId: id });
					toast(printerId ? "Spool added and loaded." : "Spool added.");
					onDone();
				}}
			>
				{printerId ? "Add and load" : "Add"}
			</ActionButton>
		</div>
	);
}

// ---------------------------------------------------------------- usage

export function Usage() {
	const { data } = usePoll<{ stats: UsageStats }>("/stats", 15000);
	if (!data)
		return (
			<div className="page">
				<p className="muted">Loading…</p>
			</div>
		);
	const s = data.stats;
	const maxP = Math.max(1, ...s.perPrinter.map((p) => p.seconds7d));
	const maxU = Math.max(1, ...s.perUser30d.map((u) => u.grams));
	return (
		<div className="page">
			<header className="page-head">
				<div>
					<h1>Usage</h1>
					<p className="muted">
						The filament record that used to live in the spreadsheet, kept automatically.
					</p>
				</div>
				<a className="btn btn-secondary" href="/api/usage.csv">
					Export CSV
				</a>
			</header>
			<div className="two-col">
				<section className="card">
					<h2 className="section-title">Print time per printer, last 7 days</h2>
					{s.perPrinter.map((p) => (
						<div key={p.printerId} className="bar-row">
							<span className="bar-label">{p.name}</span>
							<div className="usage-bar">
								<div style={{ width: `${(p.seconds7d / maxP) * 100}%` }} />
							</div>
							<span className="bar-value">{fmtDuration(p.seconds7d)}</span>
						</div>
					))}
				</section>
				<section className="card">
					<h2 className="section-title">Filament per student, last 30 days</h2>
					{s.perUser30d.map((u) => (
						<div key={u.userId} className="bar-row">
							<span className="bar-label">{u.name}</span>
							<div className="usage-bar">
								<div style={{ width: `${(u.grams / maxU) * 100}%` }} />
							</div>
							<span className="bar-value">{fmtGrams(u.grams)}</span>
						</div>
					))}
					{!s.perUser30d.length && <p className="muted">No prints yet.</p>}
					<div className="totals compact">
						{s.perMaterial30d.map((m) => (
							<div key={m.material} className="total">
								<div className="total-value">{fmtGrams(m.grams)}</div>
								<div className="muted small">{m.material} used</div>
							</div>
						))}
					</div>
				</section>
			</div>
			<section>
				<h2 className="section-title">Every print</h2>
				<div className="table-wrap">
					<table>
						<thead>
							<tr>
								<th>When</th>
								<th>Print</th>
								<th>Student</th>
								<th>Printer</th>
								<th className="num">Filament</th>
								<th>Result</th>
							</tr>
						</thead>
						<tbody>
							{s.recent.map((r, i) => (
								<tr key={i}>
									<td>{fmtDateTime(r.createdAt)}</td>
									<td>{r.title}</td>
									<td>{r.ownerName}</td>
									<td>{r.printerName}</td>
									<td className="num">{fmtGrams(r.grams)}</td>
									<td>
										{r.outcome === "done"
											? "Finished"
											: r.outcome === "failed"
												? "Failed"
												: "Cancelled"}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			</section>
		</div>
	);
}

// ---------------------------------------------------------------- settings

export function TechSettings({
	user,
	config,
	onUserChange,
}: {
	user: User;
	config: { demo: boolean; email: boolean; telegram: boolean; ai: boolean };
	onUserChange: () => void;
}) {
	const { data, reload } = usePoll<{ settings: Settings }>("/settings", 0);
	const bridges = usePoll<{ bridges: { id: string; name: string; lastSeenAt: number | null }[] }>(
		"/bridges",
		0,
	);
	const [newToken, setNewToken] = useState<string | null>(null);
	const s = data?.settings;
	const save = async (patch: Partial<Settings>) => {
		await api("/settings", { method: "PUT", json: patch });
		toast("Saved.");
		reload();
	};
	return (
		<div className="page narrow">
			<header className="page-head">
				<h1>Settings</h1>
			</header>

			<section className="card">
				<h2 className="section-title">Telegram</h2>
				{user.telegramLinked ? (
					<div className="actions">
						<span>Linked. Print requests arrive in Telegram with Approve and Reject buttons.</span>
						<ActionButton
							kind="ghost"
							onClick={async () => {
								await post("/telegram/unlink");
								onUserChange();
							}}
						>
							Unlink
						</ActionButton>
					</div>
				) : config.telegram ? (
					<div className="actions">
						<ActionButton
							kind="primary"
							onClick={async () => {
								const { url } = await post<{ url: string }>("/telegram/link");
								window.open(url, "_blank");
								toast("Press Start in Telegram, then come back.", "info");
							}}
						>
							Link Telegram
						</ActionButton>
						<ActionButton
							kind="ghost"
							onClick={async () => {
								await post("/telegram/setup");
								toast("Bot reconnected to this site.");
							}}
						>
							Reconnect bot
						</ActionButton>
					</div>
				) : (
					<p className="muted">
						The Telegram bot isn't set up on this deployment. See <code>docs/DEPLOYING.md</code>.
					</p>
				)}
			</section>

			<section className="card">
				<h2 className="section-title">Email</h2>
				<label className="field checkbox">
					<input
						type="checkbox"
						checked={user.emailAlerts}
						onChange={async (e) => {
							await api("/me", { method: "PATCH", json: { emailAlerts: e.target.checked } });
							toast("Saved.");
							onUserChange();
						}}
					/>
					<span>
						Email me new print requests and the alerts below at <strong>{user.email}</strong>
					</span>
				</label>
				<p className="muted small">
					{config.email
						? "Use it instead of Telegram or as well. Emails link to the web app to approve and act on prints."
						: "Email isn't set up on this deployment, so nothing will be sent yet. See docs/DEPLOYING.md."}
				</p>
			</section>

			{s && (
				<section className="card">
					<h2 className="section-title">Alerts</h2>
					<p className="muted small">
						By Telegram and email, whichever you use. New print requests always arrive. Choose the
						other alerts.
					</p>
					<div className="form-grid">
						{(
							[
								["manualStart", "Please start this print (Technician prints mode)"],
								["done", "Ready to collect"],
								["failed", "A print failed"],
								["lowFilament", "Low filament"],
								[
									"printerProblem",
									"Printer problems (Automatic: paused, couldn't start, bridge laptop gone quiet)",
								],
								[
									"statusUpdates",
									"Status updates by email: approved, rejected, started, cancelled, collected and so on (Telegram updates its earlier message instead)",
								],
							] as const
						).map(([k, label]) => (
							<label key={k} className="field checkbox">
								<input
									type="checkbox"
									checked={s.techAlerts[k]}
									onChange={(e) => save({ techAlerts: { ...s.techAlerts, [k]: e.target.checked } })}
								/>
								<span>{label}</span>
							</label>
						))}
					</div>
				</section>
			)}

			{s && (
				<section className="card">
					<h2 className="section-title">Queue rules</h2>
					<div className="form-grid">
						<label className="field">
							<span>Prints a student can have waiting or scheduled to start</span>
							<input
								type="number"
								min={1}
								max={20}
								defaultValue={s.maxQueuedPerUser}
								onBlur={(e) => save({ maxQueuedPerUser: Number(e.target.value) })}
							/>
						</label>
						<label className="field">
							<span>Prints a student can have running at once</span>
							<input
								type="number"
								min={1}
								max={10}
								defaultValue={s.maxPrintingPerUser}
								onBlur={(e) => save({ maxPrintingPerUser: Number(e.target.value) })}
							/>
						</label>
						<label className="field">
							<span>Filament matching</span>
							<select
								value={s.colorMatch}
								onChange={(e) => save({ colorMatch: e.target.value as Settings["colorMatch"] })}
							>
								<option value="strict">Material and colour</option>
								<option value="material_only">Material only</option>
							</select>
						</label>
						<label className="field">
							<span>"Print again" after a failure</span>
							<select
								value={s.requeuePosition}
								onChange={(e) =>
									save({ requeuePosition: e.target.value as Settings["requeuePosition"] })
								}
							>
								<option value="keep">Keeps its place</option>
								<option value="back">Goes to the back</option>
							</select>
						</label>
						<label className="field">
							<span>Student self-print: minutes to start</span>
							<input
								type="number"
								min={5}
								max={240}
								defaultValue={s.slotWindowMinutes}
								onBlur={(e) => save({ slotWindowMinutes: Number(e.target.value) })}
							/>
						</label>
					</div>
					<p className="muted small">Every print needs a technician's approval.</p>
					<div className="form-grid">
						<label className="field checkbox">
							<input
								type="checkbox"
								checked={s.retryNeedsApproval}
								onChange={(e) => save({ retryNeedsApproval: e.target.checked })}
							/>
							<span>"Print again" after a failure needs approval again</span>
						</label>
						<label className="field checkbox">
							<input
								type="checkbox"
								checked={s.aiCheck && config.ai}
								disabled={!config.ai}
								onChange={(e) => save({ aiCheck: e.target.checked })}
							/>
							<span>
								AI pre-print check (ILMU)
								{!config.ai && " — needs the ILMU key on this site; rule checks still run"}
							</span>
						</label>
					</div>
					<h3 className="sub-title">Opening hours</h3>
					<div className="form-grid">
						<label className="field checkbox">
							<input
								type="checkbox"
								checked={s.openingHours.enabled}
								onChange={(e) =>
									save({ openingHours: { ...s.openingHours, enabled: e.target.checked } })
								}
							/>
							<span>Only start prints that finish before closing</span>
						</label>
						<label className="field">
							<span>Opens</span>
							<input
								type="time"
								defaultValue={s.openingHours.open}
								onBlur={(e) => save({ openingHours: { ...s.openingHours, open: e.target.value } })}
							/>
						</label>
						<label className="field">
							<span>Closes</span>
							<input
								type="time"
								defaultValue={s.openingHours.close}
								onBlur={(e) => save({ openingHours: { ...s.openingHours, close: e.target.value } })}
							/>
						</label>
					</div>
					<h3 className="sub-title">Simulated printers</h3>
					<label className="field">
						<span>Speed (times faster than real time)</span>
						<input
							type="number"
							min={1}
							max={600}
							defaultValue={s.simSpeed}
							onBlur={(e) => save({ simSpeed: Number(e.target.value) })}
						/>
					</label>
				</section>
			)}

			<section className="card">
				<h2 className="section-title">Bridge laptops (automatic printing)</h2>
				<p className="muted small">
					The bridge runs on a laptop on the 3D Printer Hub's network and talks to the printers. Create a
					token here and put it in the bridge's config file. See <code>bridge/README.md</code>.
				</p>
				<div className="list">
					{bridges.data?.bridges.map((b) => (
						<div key={b.id} className="list-row">
							<div className="grow">
								<div className="row-title">{b.name}</div>
								<div className="muted small">
									{b.lastSeenAt ? `Last seen ${fmtAgo(b.lastSeenAt)}` : "Never connected"}
								</div>
							</div>
							<ActionButton
								kind="ghost"
								confirm="Remove this bridge? It will stop working."
								onClick={async () => {
									await api(`/bridges/${b.id}`, { method: "DELETE" });
									bridges.reload();
								}}
							>
								Remove
							</ActionButton>
						</div>
					))}
				</div>
				{newToken && (
					<div className="token-box">
						<p className="small">
							Copy this token into the bridge config now. It won't be shown again.
						</p>
						<code>{newToken}</code>
					</div>
				)}
				<ActionButton
					onClick={async () => {
						const name = window.prompt("Name for this bridge", "3D Printer Hub laptop");
						if (name === null) return;
						const r = await post<{ token: string }>("/bridges", { name });
						setNewToken(r.token);
						bridges.reload();
					}}
				>
					Create bridge token
				</ActionButton>
			</section>

			{config.demo && (
				<section className="card">
					<h2 className="section-title">Demo</h2>
					<p className="muted small">
						Wipes all prints and restores the sample printers and spools.
					</p>
					<ActionButton
						kind="danger"
						confirm="Reset all demo data?"
						onClick={async () => {
							await post("/demo/reset");
							toast("Demo data reset.");
						}}
					>
						Reset demo data
					</ActionButton>
				</section>
			)}
		</div>
	);
}
