// Types shared by the Worker API and the React client.

export type Role = "student" | "technician";

export interface User {
	id: string;
	email: string;
	name: string;
	role: Role;
	telegramLinked: boolean;
	/** Technicians: new print requests and alerts also come by email. */
	emailAlerts: boolean;
	/** False until the user has confirmed their name (first sign-in asks for it). */
	nameSet: boolean;
}

/** How a printer gets its jobs started. See docs/DESIGN.md section 4. */
export type PrinterMode = "auto" | "tech_manual" | "student_self" | "simulated";

export type PrinterStatus =
	| "idle" // free; can take a job if the bed is clear
	| "reserved" // a job is assigned but not printing yet (dispatching, waiting for technician or student)
	| "printing"
	| "awaiting_clear" // finished or failed; waiting for someone to collect / clear the bed
	| "offline"; // taken out of rotation by the technician

export interface Printer {
	id: string;
	name: string;
	model: string; // "A1", "A1 mini", ...
	mode: PrinterMode;
	status: PrinterStatus;
	bedClear: boolean;
	currentJobId: string | null;
	spool: Spool | null;
	/** Set by a lab-wide mode change while this printer was busy; applied when its print ends. */
	pendingMode: PrinterMode | null;
	lastSeenAt: number | null; // auto mode: last status from the bridge
	usageSeconds7d: number;
	currentJob: JobSummary | null;
	/** Estimated end of the print on it now (now if nothing is on it). Null when offline. */
	freeAt: number | null;
	/** Estimated end of the queued prints planned for it. Null when none are planned. */
	bookedUntil: number | null;
	plannedJobs: number;
}

export interface Spool {
	id: string;
	material: string;
	colorHex: string; // "#RRGGBB"
	colorName: string;
	initialGrams: number;
	remainingGrams: number;
	lowThresholdGrams: number;
	printerId: string | null;
	archived: boolean;
}

export type JobStatus =
	| "draft" // uploaded and parsed, not submitted yet
	| "pending_approval"
	| "rejected"
	| "queued"
	| "assigned" // auto: dispatching to the printer; tech_manual: waiting for technician to start
	| "slot_offered" // student_self: student must start it within the slot window
	| "printing"
	| "done" // finished; waiting for collection
	| "held" // a technician took it off the plate; waiting at the lab for the student to pick it up
	| "collected"
	| "failed"
	| "cancelled";

export interface AiCheck {
	source: "ilmu" | "rules";
	/** Written for the lab technician: what to weigh before approving. */
	summary: string;
	warnings: string[];
	/** The same check written for the student who uploaded it. Stored, then shown only to students. */
	forStudent?: { summary: string; warnings: string[] };
	/** The rules are showing and ILMU's version is still on its way. */
	pending?: boolean;
}

export interface FilamentUse {
	type: string;
	colorHex: string;
	grams: number;
}

export interface JobSummary {
	id: string;
	title: string;
	status: JobStatus;
	ownerId: string;
	ownerName: string;
	ownerEmail: string;
	filename: string;
	estSeconds: number;
	estGrams: number;
	material: string;
	colorHex: string;
	printerModel: string;
	filaments: FilamentUse[];
	hasPreview: boolean;
	ai: AiCheck | null;
	note: string;
	printerId: string | null;
	printerName: string | null;
	printerMode: PrinterMode | null;
	/** Model of the assigned printer (e.g. "A1 mini"), shown with the name once assigned. */
	printerModelName: string | null;
	queuePosition: number | null; // 1-based position among queued jobs
	/** Queued jobs only: why it hasn't started, e.g. no spool of its colour. Null when it's just waiting its turn. */
	waitingFor: string | null;
	/** Estimated (queued) or actual (on a printer) start, from the slicer estimates. Null when unknown. */
	estStartAt: number | null;
	/** Estimated time it's ready to collect. Null when unknown (e.g. on hold). */
	estReadyAt: number | null;
	priority: number;
	/** True while a technician "Top" boost is active (it can be undone back to the old spot). */
	wasBoosted: boolean;
	progress: number; // 0..1
	slotExpiresAt: number | null;
	startedAt: number | null;
	finishedAt: number | null;
	gramsUsed: number | null; // set once a print attempt ended (filament was deducted)
	collectedAt: number | null;
	rejectReason: string | null;
	/** The approving technician's comment to the student, if they left one. */
	approveNote: string | null;
	/** Name of the technician who rejected it (captured at decision time). */
	rejectedBy: string | null;
	failureReason: string | null;
	createdAt: number;
	updatedAt: number;
	attempts: number;
}

export interface JobEvent {
	id: string;
	type: string;
	message: string;
	createdAt: number;
}

export interface Settings {
	maxQueuedPerUser: number; // jobs a student may have waiting (pending_approval + queued)
	maxPrintingPerUser: number; // jobs a student may have on printers at once
	colorMatch: "strict" | "material_only";
	requeuePosition: "keep" | "back";
	slotWindowMinutes: number; // student self-print: time to start the print
	openingHours: { enabled: boolean; open: string; close: string }; // "08:00", "18:00", Malaysia time
	simSpeed: number; // simulated printers: how many times faster than real time
	/** Ask ILMU for a summary on upload. Off: rule-based warnings only. Every print still needs approval. */
	aiCheck: boolean;
	/** Which alerts technicians get (Telegram and email). New print requests always arrive. */
	techAlerts: Record<TechAlert, boolean>;
	/** "Print again" after a failure goes back to a technician for approval instead of straight into the queue. */
	retryNeedsApproval: boolean;
}

export type TechAlert =
	| "manualStart"
	| "done"
	| "failed"
	| "lowFilament"
	| "printerProblem"
	/** Email only: what Telegram shows by rewriting its message (approved, started, collected…). */
	| "statusUpdates";

export interface UsageStats {
	perPrinter: { printerId: string; name: string; seconds7d: number; grams7d: number }[];
	perMaterial30d: { material: string; grams: number }[];
	perUser30d: { userId: string; name: string; grams: number; jobs: number }[];
	recent: {
		jobId: string;
		title: string;
		ownerName: string;
		printerName: string;
		grams: number;
		seconds: number;
		outcome: string;
		createdAt: number;
	}[];
}
