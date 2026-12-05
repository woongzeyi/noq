import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./src/worker/index.ts" with { type: "cf-worker" };

// Every branch other than main gets its own Preview URL (Workers Builds runs `npx cf previews deploy`).
// Previews share a separate database and bucket so they never touch the live site's data.
export default defineConfig(({ isPreview }) => ({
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
		// Cron Triggers don't run on Previews; there PREVIEW="true" makes requests do the same work instead.
		triggers: isPreview ? [] : [triggers.scheduled({ schedule: "* * * * *" })],
		env: {
			DB: isPreview
				? bindings.d1({ name: "jom-bina-preview-db", id: "ee453b47-b8ed-44e9-92c5-246d59456c4f" })
				: bindings.d1({ name: "jom-bina-db", id: "abee4326-d8c9-4ffb-912e-f8a50bd34156" }),
			FILES: bindings.r2({ name: isPreview ? "jom-bina-preview-files" : "jom-bina-files" }),
			EMAIL: bindings.sendEmail(),

			// "true" on the public playtest deployment: demo logins, sample file, seeded data.
			DEMO_MODE: bindings.text("true"),
			// "true" on branch Previews. Never set it on the live site.
			PREVIEW: bindings.text(isPreview ? "true" : "false"),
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
			// Empty on Previews: only the live site may own the bot's webhook.
			TELEGRAM_BOT_USERNAME: bindings.text(isPreview ? "" : "gweetah_bot"),

			// Optional secrets (set with `cf workers secrets update`, see the README):
			// TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET, ILMU_API_KEY. Typed in src/worker/secrets.d.ts.
			// Not declared here so the app deploys without them; each feature switches off when its secret is missing.
		},
	},
}));
