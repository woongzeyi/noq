import { bindings, defineConfig, triggers } from "cf/config";
import { execSync } from "node:child_process";
import * as entrypoint from "./src/worker/index.ts" with { type: "cf-worker" };

// Three kinds of site (see "Staging and branch sites" in the README):
//   live    `main`     https://noq.gweetah.workers.dev
//   staging `staging`  https://staging-noq.gweetah.workers.dev
//   branch  any other  https://<branch>-noq.gweetah.workers.dev
// Cloudflare builds every branch except main as a "Preview", hence `isPreview`. Staging and branch sites
// never touch the live site's data: staging has its own database, each branch gets its own database
// (created on its first deploy by scripts/deploy-branch.mjs), and they share one file bucket (files are stored under unique keys).

/** The branch being deployed: set by Workers Builds, or read from git for a deploy by hand. */
function currentBranch(): string {
	if (process.env.WORKERS_CI_BRANCH) return process.env.WORKERS_CI_BRANCH;
	try {
		return execSync("git rev-parse --abbrev-ref HEAD", { encoding: "utf8" }).trim();
	} catch {
		return "unknown";
	}
}

/** A branch name made safe for a database name: lowercase letters, digits and dashes. */
function slug(branch: string): string {
	return (
		branch
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 40) || "unnamed"
	);
}

export default defineConfig(({ isPreview, mode }) => {
	const site = !isPreview ? "live" : currentBranch() === "staging" ? "staging" : "branch";
	const live = site === "live";
	// `npm run dev` evaluates the live config locally; it keeps demo mode so the app can be tried there.
	const localDev = mode === "development";
	return {
		// The team account ("Jom-bina Gweetah"). Deploys from a login without access to it fail instead of going elsewhere.
		accountId: "ef68f172fa153d01a000c684652fd7ab",
		worker: {
			name: "noq",
			compatibilityDate: "2026-11-27",
			entrypoint,
			assets: {
				notFoundHandling: "single-page-application",
				runWorkerFirst: ["/api/*"],
			},
			// Advances simulated printers, expires slot offers, dispatches queued jobs.
			// Cron Triggers only run on the live site; elsewhere requests do the same work (see SITE).
			triggers: live ? [triggers.scheduled({ schedule: "* * * * *" })] : [],
			env: {
				DB:
					site === "live"
						? bindings.d1({ name: "jom-bina-db", id: "abee4326-d8c9-4ffb-912e-f8a50bd34156" })
						: site === "staging"
							? bindings.d1({
									name: "jom-bina-staging-db",
									id: "e958465f-bac2-4999-aabb-61b234a5cdcc",
								})
							: // scripts/deploy-branch.mjs finds or creates this branch's database and passes its ID.
								bindings.d1({
									name: process.env.BRANCH_DB_NAME ?? `noq-${slug(currentBranch())}-db`,
									id: process.env.BRANCH_DB_ID,
								}),
				// D1 databases and R2 buckets can't be renamed, so they keep the project's first name (jom-bina).
				FILES: bindings.r2({ name: live ? "jom-bina-files" : "jom-bina-staging-files" }),

				// Demo logins, sample files, seeded data and simulated printers. On everywhere except the live
				// site (main). Sign-in on live then needs EMAIL_FROM (and TECHNICIAN_EMAILS) set up.
				DEMO_MODE: bindings.text(live && !localDev ? "false" : "true"),
				// The site's public address. The Telegram webhook is pointed here automatically (src/worker/telegram-webhook.ts).
				// Empty on branch sites and in local dev, which have no bot.
				PUBLIC_URL: bindings.text(
					localDev
						? ""
						: live
							? "https://noq.gweetah.workers.dev"
							: site === "staging"
								? "https://staging-noq.gweetah.workers.dev"
								: "",
				),
				// "live", "staging" or "branch". Anything but "live" runs the scheduler from requests (no cron there).
				SITE: bindings.text(site),
				// The AgentMail inbox emails are sent from. Emails also need the AGENTMAIL_API_KEY secret (or, with a
				// domain of our own, RESEND_API_KEY and an address on that domain). Without a key they are only logged,
				// and in demo mode the sign-in link is shown on screen.
				EMAIL_FROM: bindings.text("noq@agentmail.to"),
				// Comma-separated emails that get the technician role on first login. Sign-in only accepts
				// @student.monash.edu and @monash.edu addresses (src/worker/auth.ts), so these must be Monash too.
				TECHNICIAN_EMAILS: bindings.text("Khilal.Othman@monash.edu,Fadhlur.Rahman@monash.edu"),
				// ILMU's OpenAI-compatible endpoint and model for the AI pre-print check. The check only uses them
				// when the ILMU_API_KEY secret is set too; without it, it falls back to rule-based warnings.
				ILMU_API_BASE: bindings.text("https://api.ilmu.ai/v1"),
				ILMU_MODEL: bindings.text("ilmu-glm-5.3-flash"),
				// Telegram bot username (without @), used to build the link-your-account deep link.
				// Live has @gweetah_bot, staging @TestingGweetahBot (its token is set on the staging site in Cloudflare).
				// Branch sites have none: a bot's webhook can only point at one site.
				TELEGRAM_BOT_USERNAME: bindings.text(
					live ? "gweetah_bot" : site === "staging" ? "TestingGweetahBot" : "",
				),

				// Optional secrets (set with `cf workers secrets update`, see the README):
				// TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET, ILMU_API_KEY, AGENTMAIL_API_KEY, RESEND_API_KEY. Typed in src/worker/secrets.d.ts.
				// Not declared here so the app deploys without them; each feature switches off when its secret is missing.
			},
		},
	};
});
