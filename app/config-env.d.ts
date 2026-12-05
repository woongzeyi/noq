// The two Node APIs cloudflare.config.ts uses at build time. The project has no @types/node.
declare const process: { env: Record<string, string | undefined> };
declare module "node:child_process" {
	export function execSync(command: string, options: { encoding: "utf8" }): string;
}
