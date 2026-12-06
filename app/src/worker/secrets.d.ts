// Optional secrets. Not declared in cloudflare.config.ts so deploys work without them.
declare namespace Cloudflare {
	interface Env {
		TELEGRAM_BOT_TOKEN?: string;
		TELEGRAM_WEBHOOK_SECRET?: string;
		ILMU_API_KEY?: string;
		RESEND_API_KEY?: string;
		AGENTMAIL_API_KEY?: string;
	}
}
