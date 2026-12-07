// Student side: my prints, new print (drag and drop), print detail.

import { useEffect, useRef, useState } from "react";
import type { JobEvent, JobSummary, Printer, User } from "../shared/types.ts";
import {
	ActionButton,
	ColourDot,
	Link,
	Preview,
	ProgressBar,
	STATUS_LABEL,
	StatusBadge,
	api,
	fmtAgo,
	fmtDateTime,
	fmtDuration,
	fmtEta,
	fmtGrams,
	fmtTime,
	navigate,
	post,
	toast,
	usePoll,
	TechCancel,
} from "./lib.tsx";

const SAMPLES = [
	{ file: "phone-stand.gcode.3mf", label: "Phone stand (A1, white PLA)" },
	{ file: "cable-clips.gcode.3mf", label: "Cable clips (A1 mini, black PLA)" },
	{ file: "desk-organiser.gcode.3mf", label: "Desk organiser (long print, shows warnings)" },
];

// ---------------------------------------------------------------- my prints

export function MyPrints({ user, demo }: { user: User; demo: boolean }) {
	const { data, reload } = usePoll<{ jobs: JobSummary[] }>("/jobs");
	const printers = usePoll<{ printers: Printer[]; plateClearMinutes: number }>("/printers", 10000);
	const jobs = data?.jobs ?? [];
	const active = jobs.filter((j) => !["collected", "rejected", "cancelled"].includes(j.status));
	const past = jobs.filter((j) => ["collected", "rejected", "cancelled"].includes(j.status));
	const free = printers.data?.printers.filter((p) => p.status === "idle" && p.bedClear).length;

	return (
		<div className="page">
			<header className="page-head">
				<div>
					<h1>My prints</h1>
					<p className="muted">
						Hi {greetingName(user.name)}.{" "}
						{printers.data &&
							(free
								? `${free} of ${printers.data.printers.length} printers are free right now.`
								: "All printers are busy right now.")}
					</p>
				</div>
				<Link to="/new" className="btn btn-primary">
					New print
				</Link>
			</header>

			{!!printers.data?.printers.length && (
				<PrinterTimes
					printers={printers.data.printers}
					clearMinutes={printers.data.plateClearMinutes}
				/>
			)}

			{data && !jobs.length && (
				<div className="empty">
					<h2>No prints yet</h2>
					<p>
						Slice your model in Bambu Studio, export the sliced plate as a .3mf, and drop it in.
					</p>
					<Link to="/new" className="btn btn-primary">
						Submit your first print
					</Link>
					{demo && <p className="muted small">On this demo you can use a sample file instead.</p>}
				</div>
			)}

			{active.length > 0 && (
				<section className="stack">
					{active.map((j) => (
						<JobCard key={j.id} job={j} onChange={reload} />
					))}
				</section>
			)}

			{past.length > 0 && (
				<section>
					<h2 className="section-title">Earlier</h2>
					<div className="list">
						{past.map((j) => (
							<PastRow key={j.id} job={j} onChange={reload} />
						))}
					</div>
				</section>
			)}
		</div>
	);
}

/** When each printer is free, from the slicer estimates of what's on it and queued for it. */
function PrinterTimes({ printers, clearMinutes }: { printers: Printer[]; clearMinutes: number }) {
	const soon = (ts: number) => ts - Date.now() < 60_000;
	return (
		<section className="card">
			<h2 className="section-title">When the printers are free (estimated)</h2>
			<p className="muted small">
				{clearMinutes >= 1
					? `From the slicer's print times, plus about ${clearMinutes} min after each print for it to be collected (how long it usually takes here).`
					: "From the slicer's print times. Finished prints here are usually collected straight away."}
			</p>
			<div className="list">
				{printers.map((p) => (
					<div key={p.id} className="list-row">
						<div className="grow">
							<div className="row-title">{p.name}</div>
							<div className="muted small">
								{p.freeAt === null
									? p.status === "offline"
										? "Out of use for now."
										: "Not connected right now, so it can't take new prints."
									: p.status === "awaiting_clear"
										? soon(p.freeAt)
											? "Finished; free as soon as the plate is cleared."
											: `Finished; free about ${fmtEta(p.freeAt)}, once the plate is cleared.`
										: soon(p.freeAt)
											? "Free now."
											: `Busy until about ${fmtEta(p.freeAt)}.`}
								{p.bookedUntil !== null &&
									` Then ${p.plannedJobs} queued print${p.plannedJobs > 1 ? "s" : ""}, until about ${fmtEta(p.bookedUntil)}.`}
							</div>
						</div>
					</div>
				))}
			</div>
		</section>
	);
}

/** A record under "Earlier": collected/finished, withdrawn or rejected. Same compact horizontal
 *  row for every status: thumbnail far left, then a vertical stack (name, muted time/material,
 *  Delete below), then the status pill far right. The student can remove their own records with
 *  confirmation; the technician's audit record is kept server-side. */
function PastRow({ job: j, onChange }: { job: JobSummary; onChange: () => void }) {
	const deletable = ["collected", "rejected", "cancelled"].includes(j.status);
	return (
		<div className="list-row past-row">
			<Preview job={j} size="sm" />
			<div className="past-stack">
				<Link to={`/jobs/${j.id}`} className="past-info">
					<div className="row-title">{j.title}</div>
					<div className="muted small">
						{fmtAgo(j.updatedAt)} · {fmtGrams(j.gramsUsed ?? j.estGrams)} {j.material}
					</div>
				</Link>
				{deletable && (
					<ActionButton
						className="small"
						kind="primary"
						confirm={`Remove "${j.title}" from your history? The lab keeps its own record of it.`}
						onClick={async () => {
							await post(`/jobs/${j.id}/delete`);
							toast("Removed from your history.");
							onChange();
						}}
					>
						Delete
					</ActionButton>
				)}
			</div>
			<StatusBadge status={j.status} />
		</div>
	);
}

function JobCard({ job: j, onChange }: { job: JobSummary; onChange: () => void }) {
	return (
		<article className="card job-card">
			<Link to={`/jobs/${j.id}`} className="job-card-preview">
				<Preview job={j} size="md" />
			</Link>
			<div className="job-card-body">
				<div className="job-card-head">
					<Link to={`/jobs/${j.id}`} className="row-title">
						{j.title}
					</Link>
					<StatusBadge status={j.status} />
				</div>
				<div className="meta">
					<span>{fmtDuration(j.estSeconds)}</span>
					<span>
						<ColourDot hex={j.colorHex} /> {fmtGrams(j.estGrams)} {j.material}
					</span>
					{j.printerName && <span>{j.printerName}</span>}
				</div>
				<StatusLine job={j} />
				<JobActions job={j} isOwner onChange={onChange} />
			</div>
		</article>
	);
}

/** One sentence that tells the student what happens next. */
/** The status sentence, plus the approving technician's comment when they left one. */
function StatusLine({ job: j, isOwner = true }: { job: JobSummary; isOwner?: boolean }) {
	return (
		<>
			<StatusText job={j} isOwner={isOwner} />
			{j.approveNote && j.status !== "rejected" && (
				<p className="note">
					<b>Lab technician:</b> “{j.approveNote}”
				</p>
			)}
		</>
	);
}

function StatusText({ job: j, isOwner = true }: { job: JobSummary; isOwner?: boolean }) {
	switch (j.status) {
		case "pending_approval":
			return <p className="status-line">The lab technician will review it soon.</p>;
		case "queued": {
			const eta = j.estStartAt !== null && j.estReadyAt !== null && (
				<span className="muted small">
					{" "}
					Should start about {fmtEta(j.estStartAt)} and be ready to collect about{" "}
					{fmtEta(j.estReadyAt)} (estimated).
				</span>
			);
			// With an estimate the wait has an end in sight (e.g. their other print finishing), so it's
			// "waiting", not "on hold".
			return j.waitingFor ? (
				<p className="status-line">
					{eta ? "Waiting" : "On hold"}: {j.waitingFor}
					{eta}
				</p>
			) : (
				<p className="status-line">
					{j.queuePosition === 1 ? "Next in line" : `Position ${j.queuePosition} in the queue`}. It
					starts on the first free printer with {j.material} loaded.
					{eta}
				</p>
			);
		}
		case "assigned":
			return (
				<p className="status-line">
					{j.printerMode !== "tech_manual"
						? `Sending to ${j.printerName}…`
						: isOwner
							? `The technician will start it on ${j.printerName}.`
							: `Download the file, start it on ${j.printerName}, then tap "I've started it".`}
				</p>
			);
		case "slot_offered":
			return (
				<p className="status-line strong">
					{isOwner ? "Go to the lab and start it" : `${j.ownerName} has a slot to start it`} on{" "}
					{j.printerName} before {j.slotExpiresAt ? fmtTime(j.slotExpiresAt) : "the slot ends"}.
				</p>
			);
		case "printing": {
			// The estimate is in wall-clock time (simulated printers run faster than the slicer's time).
			const left = Math.max(
				0,
				j.estReadyAt !== null
					? (j.estReadyAt - Date.now()) / 1000
					: j.estSeconds * (1 - j.progress),
			);
			return (
				<div className="status-line">
					<ProgressBar value={j.progress} label="Print progress" />
					<span className="muted small">
						{Math.round(j.progress * 100)}% · about {fmtDuration(left)} left
						{j.estReadyAt !== null && `, ready about ${fmtEta(j.estReadyAt)}`}
						{j.printerMode === "tech_manual" || j.printerMode === "student_self"
							? " (from the slicer's estimate)"
							: ""}
					</span>
				</div>
			);
		}
		case "done":
			return (
				<p className="status-line strong">
					{isOwner
						? `Finished on ${j.printerName}. Please collect it. The next print can't start until you do.`
						: `Finished on ${j.printerName}. Waiting for ${j.ownerName} to collect it; the next print can't start until the plate is cleared.`}
				</p>
			);
		case "held":
			return (
				<p className="status-line strong">
					{isOwner
						? "The lab technician took it off the printer and is keeping it for you. Go to the lab and ask for it. If you've already found it, tap Collected."
						: `Off the printer and waiting at the lab. Mark it handed over when ${j.ownerName} picks it up.`}
				</p>
			);
		case "failed":
			return (
				<p className="status-line">
					It stopped at {Math.round(j.progress * 100)}%
					{j.failureReason ? `: ${j.failureReason}` : "."}
				</p>
			);
		case "rejected":
			return (
				<p className="status-line">
					Not approved{j.rejectedBy ? ` by ${j.rejectedBy}` : ""}.{" "}
					{j.rejectReason ? `Reason: ${j.rejectReason}` : "No reason given."}
				</p>
			);
		default:
			return null;
	}
}

/** What the viewer can do with this print. The owner gets everything; a technician viewing someone else's print gets collecting and re-queueing. */
export function JobActions({
	job: j,
	isOwner,
	isTech = false,
	onChange,
}: {
	job: JobSummary;
	isOwner: boolean;
	isTech?: boolean;
	onChange: () => void;
}) {
	const act = (path: string, msg: string, body?: unknown) => async () => {
		await post(`/jobs/${j.id}/${path}`, body);
		toast(msg);
		onChange();
	};
	const buttons = [];
	const manual = j.printerMode === "tech_manual" || j.printerMode === "student_self";
	// Technician on a manual printer: the same controls as on the printer card.
	if (isTech && !isOwner) {
		if (j.status === "assigned" && j.printerMode === "tech_manual")
			buttons.push(
				<a key="dl" className="btn btn-secondary" href={`/api/jobs/${j.id}/file`}>
					Download file
				</a>,
				<ActionButton key="s" kind="primary" onClick={act("started", "Marked as printing.")}>
					I've started it
				</ActionButton>,
			);
		if (j.status === "slot_offered")
			buttons.push(
				<ActionButton key="s" onClick={act("started", "Marked as printing.")}>
					Mark started
				</ActionButton>,
			);
		if (j.status === "printing" && manual)
			buttons.push(
				<ActionButton key="d" kind="primary" onClick={act("done", "Marked as finished.")}>
					Finished
				</ActionButton>,
			);
		if (j.status === "printing")
			buttons.push(
				<ActionButton
					key="f"
					kind="ghost"
					onClick={async () => {
						const reason = window.prompt("Why is it stopping? (e.g. spaghetti, warping)", "");
						if (reason === null) return;
						if (!manual) return act("failed", "Stopping the print.", { reason })();
						// Manual printers don't report progress, so ask: the filament used is worked out from it.
						const pct = window.prompt("Roughly how far did it get? (0 to 100%)", "50");
						if (pct === null) return;
						const progress = Math.max(0, Math.min(100, Number(pct) || 0)) / 100;
						await act("failed", "Marked as failed.", { reason, progress })();
					}}
				>
					{manual ? "Failed" : "Stop print"}
				</ActionButton>,
			);
	}
	if (isOwner && j.status === "slot_offered") {
		buttons.push(
			<ActionButton key="s" kind="primary" onClick={act("started", "Marked as started.")}>
				I've started it
			</ActionButton>,
			<ActionButton key="d" kind="ghost" onClick={act("decline-slot", "Slot given back.")}>
				Can't make it
			</ActionButton>,
			<a key="f" className="btn btn-secondary" href={`/api/jobs/${j.id}/file`}>
				Download file
			</a>,
		);
	}
	if (isOwner && j.status === "printing" && j.printerMode === "student_self") {
		buttons.push(
			<ActionButton key="d" kind="primary" onClick={act("done", "Marked as finished.")}>
				It's finished
			</ActionButton>,
			<ActionButton
				key="f"
				kind="ghost"
				onClick={async () => {
					const pct = window.prompt("Roughly how far did it get? (0 to 100%)", "50");
					if (pct === null) return;
					await act("failed", "Marked as failed.", { progress: Number(pct) / 100 || 0 })();
				}}
			>
				It failed
			</ActionButton>,
		);
	}
	const onPlate =
		j.status === "done" ||
		((j.status === "failed" || j.status === "cancelled") && j.gramsUsed !== null && !j.collectedAt);
	if (onPlate && j.status === "done" && !isOwner)
		buttons.push(
			<ActionButton
				key="h"
				kind="primary"
				onClick={act("collect", "Marked as handed over.", { handedOver: true })}
			>
				Handed to student
			</ActionButton>,
			<ActionButton
				key="c"
				onClick={act("collect", `Printer freed. ${j.ownerName} gets an email to pick it up.`)}
			>
				Took it off the plate
			</ActionButton>,
		);
	else if (onPlate)
		buttons.push(
			<ActionButton
				key="c"
				kind="primary"
				onClick={act("collect", j.status === "done" ? "Collected. Enjoy!" : "Plate cleared.")}
			>
				{j.status === "done" ? "Collected" : isOwner ? "I've cleared the plate" : "Plate cleared"}
			</ActionButton>,
		);
	if (isOwner && j.status === "held")
		buttons.push(
			<ActionButton key="c" kind="primary" onClick={act("collect", "Collected. Enjoy!")}>
				Collected
			</ActionButton>,
		);
	if (!isOwner && j.status === "held")
		buttons.push(
			<ActionButton key="h" kind="primary" onClick={act("handover", "Marked as handed over.")}>
				Handed to student
			</ActionButton>,
		);
	if ((j.status === "failed" || (j.status === "cancelled" && j.attempts > 0)) && !onPlate)
		buttons.push(
			<ActionButton key="r" onClick={act("requeue", "Sent to print again.")}>
				Print again
			</ActionButton>,
		);
	if (isOwner && ["pending_approval", "queued"].includes(j.status))
		buttons.push(
			<ActionButton
				key="x"
				kind="ghost"
				confirm="Withdraw this print?"
				onClick={act("cancel", "Withdrawn.")}
			>
				Withdraw
			</ActionButton>,
		);
	// Manual prints count as finished when the estimate is up; until collected, it can still be marked failed.
	if (
		j.status === "done" &&
		manual &&
		((isTech && !isOwner) || (isOwner && j.printerMode === "student_self"))
	)
		buttons.push(
			<ActionButton
				key="fl"
				kind="ghost"
				onClick={async () => {
					const reason = window.prompt("What went wrong? (e.g. spaghetti, warping)", "");
					if (reason === null) return;
					const pct = window.prompt("Roughly how far did it get? (0 to 100%)", "50");
					if (pct === null) return;
					const progress = Math.max(0, Math.min(100, Number(pct) || 0)) / 100;
					await act("failed", "Marked as failed.", { reason, progress })();
				}}
			>
				{isOwner ? "It failed" : "Failed"}
			</ActionButton>,
		);
	if (isTech && !isOwner) buttons.push(<TechCancel key="x" job={j} onDone={onChange} />);
	return buttons.length ? <div className="actions">{buttons}</div> : null;
}

// ---------------------------------------------------------------- new print

export function NewPrint({ demo }: { demo: boolean }) {
	const [draft, setDraft] = useState<JobSummary | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [drag, setDrag] = useState(false);
	const [title, setTitle] = useState("");
	const [note, setNote] = useState("");
	const input = useRef<HTMLInputElement>(null);

	// The rule check shows at once; ILMU's version arrives a few seconds later. Check back until it does.
	const pendingId = draft?.ai?.pending ? draft.id : null;
	useEffect(() => {
		if (!pendingId) return;
		let stop = false;
		const started = Date.now();
		const poll = async () => {
			while (!stop && Date.now() - started < 45_000) {
				await new Promise((r) => setTimeout(r, 1500));
				if (stop) return;
				const { job } = await api<{ job: JobSummary }>(`/jobs/${pendingId}`).catch(() => ({
					job: null,
				}));
				if (stop || !job) continue;
				if (!job.ai?.pending) {
					setDraft((d) => (d && d.id === job.id ? { ...d, ai: job.ai } : d));
					return;
				}
			}
			// Gave up waiting: keep the rule check and stop the spinner.
			if (!stop)
				setDraft((d) =>
					d && d.id === pendingId && d.ai ? { ...d, ai: { ...d.ai, pending: false } } : d,
				);
		};
		void poll();
		return () => {
			stop = true;
		};
	}, [pendingId]);

	const upload = async (file: File) => {
		setError(null);
		setBusy(true);
		try {
			const form = new FormData();
			form.set("file", file);
			const { job } = await api<{ job: JobSummary }>("/jobs/upload", {
				method: "POST",
				body: form,
			});
			setDraft(job);
			setTitle(job.title);
		} catch (e) {
			setError(e instanceof Error ? e.message : "Upload failed.");
		} finally {
			setBusy(false);
		}
	};

	const useSample = async (file: string) => {
		const res = await fetch(`/samples/${file}`);
		await upload(new File([await res.blob()], file));
	};

	if (draft) {
		return (
			<div className="page narrow">
				<header className="page-head">
					<h1>Check your print</h1>
				</header>
				<div className="card review">
					<Preview job={draft} size="lg" />
					<p className="muted small center">
						This is what's on the plate. Make sure it's the right file.
					</p>
					<dl className="facts">
						<div>
							<dt>Print time</dt>
							<dd>{fmtDuration(draft.estSeconds)}</dd>
						</div>
						<div>
							<dt>Filament</dt>
							<dd>
								<ColourDot hex={draft.colorHex} /> {fmtGrams(draft.estGrams)} {draft.material}
							</dd>
						</div>
						<div>
							<dt>Sliced for</dt>
							<dd>{draft.printerModel || "Unknown printer"}</dd>
						</div>
					</dl>
					{draft.ai && (
						<div className={`ai-box ${draft.ai.warnings.length ? "tone-warn" : "tone-good"}`}>
							<div className="ai-head" aria-live="polite">
								Pre-print check{draft.ai.source === "ilmu" ? " (AI)" : ""}
								{draft.ai.pending && (
									<span className="ai-pending">
										<span className="spinner" aria-hidden="true" />
										AI check running…
									</span>
								)}
							</div>
							<p>{draft.ai.summary}</p>
							{draft.ai.warnings.length > 0 && (
								<ul>
									{draft.ai.warnings.map((w) => (
										<li key={w}>{w}</li>
									))}
								</ul>
							)}
							{draft.ai.warnings.length > 0 && (
								<p className="small muted">
									You can still submit. The lab technician checks every print before it starts.
								</p>
							)}
						</div>
					)}
					<label className="field">
						<span>Name</span>
						<input value={title} maxLength={80} onChange={(e) => setTitle(e.target.value)} />
					</label>
					<label className="field">
						<span>Note for the technician (optional)</span>
						<textarea
							value={note}
							maxLength={500}
							rows={2}
							onChange={(e) => setNote(e.target.value)}
							placeholder="e.g. for my FYP prototype, due Friday"
						/>
					</label>
					<div className="actions">
						<ActionButton
							kind="primary"
							onClick={async () => {
								await post(`/jobs/${draft.id}/submit`, { title, note });
								toast("Sent for approval.");
								navigate("/");
							}}
						>
							Send for approval
						</ActionButton>
						<button className="btn btn-ghost" onClick={() => setDraft(null)}>
							Choose another file
						</button>
					</div>
				</div>
			</div>
		);
	}

	return (
		<div className="page narrow">
			<header className="page-head">
				<h1>New print</h1>
			</header>
			<div
				className={`dropzone ${drag ? "drag" : ""} ${busy ? "busy" : ""}`}
				onDragOver={(e) => {
					e.preventDefault();
					setDrag(true);
				}}
				onDragLeave={() => setDrag(false)}
				onDrop={(e) => {
					e.preventDefault();
					setDrag(false);
					const f = e.dataTransfer.files[0];
					if (f) void upload(f);
				}}
				onClick={() => input.current?.click()}
				role="button"
				tabIndex={0}
				onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && input.current?.click()}
			>
				<input
					ref={input}
					type="file"
					accept=".3mf"
					hidden
					onChange={(e) => {
						const f = e.target.files?.[0];
						if (f) void upload(f);
						e.target.value = "";
					}}
				/>
				{busy ? (
					<p className="drop-title">Reading your file…</p>
				) : (
					<>
						<p className="drop-title">Drop your sliced .3mf here</p>
						<p className="muted">or click to choose a file</p>
					</>
				)}
			</div>
			{error && <p className="error-box">{error}</p>}
			<div className="help">
				<h2 className="section-title">How to get the right file</h2>
				<ol>
					<li>Open your model in Bambu Studio and pick the lab's printer (A1 or A1 mini).</li>
					<li>
						Click <b>Slice plate</b>.
					</li>
					<li>
						Use <b>File → Export → Export plate sliced file</b>. You get a <code>.gcode.3mf</code>.
					</li>
				</ol>
			</div>
			{demo && (
				<div className="help">
					<h2 className="section-title">No file? Try a sample</h2>
					<div className="actions">
						{SAMPLES.map((s) => (
							<ActionButton key={s.file} onClick={() => useSample(s.file)} disabled={busy}>
								{s.label}
							</ActionButton>
						))}
					</div>
				</div>
			)}
		</div>
	);
}

// ---------------------------------------------------------------- detail

export function JobDetail({ id, user }: { id: string; user: User }) {
	const { data, error, reload } = usePoll<{ job: JobSummary; events: JobEvent[] }>(`/jobs/${id}`);
	if (error)
		return (
			<div className="page">
				<p className="error-box">{error}</p>
			</div>
		);
	if (!data)
		return (
			<div className="page">
				<p className="muted">Loading…</p>
			</div>
		);
	const j = data.job;
	const isOwner = j.ownerId === user.id;
	return (
		<div className="page narrow">
			<header className="page-head">
				<div>
					<h1>{j.title}</h1>
					<p className="muted">
						{isOwner ? "Your print" : `By ${j.ownerName}`} · submitted {fmtDateTime(j.createdAt)}
					</p>
				</div>
				<StatusBadge status={j.status} />
			</header>
			<div className="card review">
				<Preview job={j} size="lg" />
				<StatusLine job={j} isOwner={isOwner} />
				{(isOwner || user.role === "technician") && (
					<JobActions
						job={j}
						isOwner={isOwner}
						isTech={user.role === "technician"}
						onChange={reload}
					/>
				)}
				<dl className="facts">
					<div>
						<dt>Print time</dt>
						<dd>{fmtDuration(j.estSeconds)}</dd>
					</div>
					<div>
						<dt>Filament</dt>
						<dd>
							<ColourDot hex={j.colorHex} /> {fmtGrams(j.gramsUsed ?? j.estGrams)} {j.material}
						</dd>
					</div>
					<div>
						<dt>Printer</dt>
						<dd>
							{j.printerName
								? `${j.printerName}${j.printerModelName ? ` (${j.printerModelName})` : ""}`
								: "Not assigned yet"}
						</dd>
					</div>
					<div>
						<dt>File</dt>
						<dd className="filename" title={j.filename}>
							{j.filename}
						</dd>
					</div>
				</dl>
				{j.note && <p className="note">“{j.note}”</p>}
				{j.ai && j.ai.warnings.length > 0 && (
					<div className="ai-box tone-warn">
						<div className="ai-head">Pre-print check</div>
						<ul>
							{j.ai.warnings.map((w) => (
								<li key={w}>{w}</li>
							))}
						</ul>
					</div>
				)}
			</div>
			<section>
				<h2 className="section-title">History</h2>
				<ol className="timeline">
					{data.events.map((e) => (
						<li key={e.id}>
							<span className="muted small">{fmtDateTime(e.createdAt)}</span>
							<span>{e.message}</span>
						</li>
					))}
					{!data.events.length && <li className="muted">{STATUS_LABEL[j.status]}</li>}
				</ol>
			</section>
		</div>
	);
}

/** First name for the greeting, or the whole name when it starts with a title ("Mr Khilal", not "Mr"). */
function greetingName(name: string): string {
	const [first = name, ...rest] = name.trim().split(/\s+/);
	return /^(mr|mrs|ms|miss|dr|prof|encik|en|puan|pn|cik|tuan|madam|sir)\.?$/i.test(first) &&
		rest.length
		? name.trim()
		: first;
}
