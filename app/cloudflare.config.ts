import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./src/worker/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "jom-bina",
		compatibilityDate: "2026-11-27",
		entrypoint,
		assets: {
			notFoundHandling: "single-page-application",
			runWorkerFirst: ["/api/*"],
		},
		triggers: [
			// Advances simulated printers, expires slot offers, dispatches queued jobs.
			triggers.scheduled({ schedule: "* * * * *" }),
		],
		env: {
			DB: bindings.d1({ name: "jom-bina-db", id: "0aea9a00-69f3-40ef-ac08-451e69259492" }),
			FILES: bindings.r2({ name: "jom-bina-files" }),
			EMAIL: bindings.sendEmail(),

			// "true" on the public playtest deployment: demo logins, sample file, seeded data.
			DEMO_MODE: bindings.text("true"),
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
			TELEGRAM_BOT_USERNAME: bindings.text(""),

			// Optional secrets (set with `npx wrangler secret put <NAME> --name jom-bina`):
			// TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET, ILMU_API_KEY. Typed in src/worker/secrets.d.ts.
			// Not declared here so the app deploys without them; each feature switches off when its secret is missing.
		},
	},
});
