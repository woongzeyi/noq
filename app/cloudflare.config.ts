import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./src/worker/index.ts" with { type: "cf-worker" };

// Staging: the `staging` branch deploys to https://staging-jom-bina.gweetah.workers.dev (see scripts/deploy-staging.sh).
// Cloudflare builds it as a "Preview", hence `isPreview`. Staging has its own database and bucket, never the live site's.
export default defineConfig(({ isPreview: isStaging }) => ({
	// The team account ("Jom-bina Gweetah"). Deploys from a login without access to it fail instead of going elsewhere.
	accountId: "ef68f172fa153d01a000c684652fd7ab",
	worker: {
		name: "jom-bina",
		compatibilityDate: "2026-11-27",
		entrypoint,
		assets: {
			notFoundHandling: "single-page-application",
			runWorkerFirst: ["/api/*"],
		},
		// Advances simulated printers, expires slot offers, dispatches queued jobs.
		// Cron Triggers don't run on staging; there STAGING="true" makes requests do the same work instead.
		triggers: isStaging ? [] : [triggers.scheduled({ schedule: "* * * * *" })],
		env: {
			DB: isStaging
				? bindings.d1({ name: "jom-bina-staging-db", id: "e958465f-bac2-4999-aabb-61b234a5cdcc" })
				: bindings.d1({ name: "jom-bina-db", id: "abee4326-d8c9-4ffb-912e-f8a50bd34156" }),
			FILES: bindings.r2({ name: isStaging ? "jom-bina-staging-files" : "jom-bina-files" }),
			EMAIL: bindings.sendEmail(),

			// "true" on the public playtest deployment: demo logins, sample file, seeded data.
			DEMO_MODE: bindings.text("true"),
			// "true" on staging. Never set it on the live site.
			STAGING: bindings.text(isStaging ? "true" : "false"),
			// Sender address on a domain onboarded to Cloudflare Email Service. Empty = emails are only logged.
			EMAIL_FROM: bindings.text(""),
			// Comma-separated emails that get the technician role on first login.
			TECHNICIAN_EMAILS: bindings.text(""),
			// Restrict logins to one email domain, e.g. "student.example.edu.my". Empty = any.
			ALLOWED_EMAIL_DOMAIN: bindings.text(""),
			// OpenAI-compatible chat completions endpoint for the AI pre-print check. Empty = rule-based only.
			ILMU_API_BASE: bindings.text(""),
			ILMU_MODEL: bindings.text(""),
			// Telegram bot username (without @), used to build the link-your-account deep link.
			// Empty on staging: only the live site may own the bot's webhook.
			TELEGRAM_BOT_USERNAME: bindings.text(isStaging ? "" : "gweetah_bot"),

			// Optional secrets (set with `cf workers secrets update`, see the README):
			// TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET, ILMU_API_KEY. Typed in src/worker/secrets.d.ts.
			// Not declared here so the app deploys without them; each feature switches off when its secret is missing.
		},
	},
}));
