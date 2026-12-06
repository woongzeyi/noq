import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

// Tests run inside the Workers runtime against a local D1 database and R2 bucket (see test/README.md).
export default defineConfig({
	plugins: [
		cloudflareTest({
			config: true,
			remoteBindings: false,
			miniflare: {
				// Demo mode for demo logins and seeded printers. Fake secrets switch on email, Telegram and the
				// ILMU check; test/setup.ts intercepts every outbound request, so nothing reaches a real service.
				bindings: {
					DEMO_MODE: "true",
					SITE: "live",
					// The automatic webhook setup is off unless a test turns it on (test/accounts-admin.test.ts).
					PUBLIC_URL: "",
					TELEGRAM_BOT_USERNAME: "test_bot",
					AGENTMAIL_API_KEY: "am_test",
					TELEGRAM_BOT_TOKEN: "123:test",
					TELEGRAM_WEBHOOK_SECRET: "webhook-secret",
					ILMU_API_KEY: "sk-test",
				},
			},
		}),
	],
	test: { setupFiles: ["./test/setup.ts"] },
});
