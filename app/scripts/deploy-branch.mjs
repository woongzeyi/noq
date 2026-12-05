// Deploys a non-main branch to https://<branch>-jom-bina.gweetah.workers.dev (Workers Builds runs this via
// deploy-branch.sh). Branch sites get their own D1 database, jom-bina-<branch>-db: this finds it, or creates
// it on the branch's first deploy, and passes its ID to cloudflare.config.ts. Staging has a fixed database.
import { execFileSync } from "node:child_process";

const branch = process.env.WORKERS_CI_BRANCH || execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).trim();
// The team account, so the database lands next to the Worker. Same ID as in cloudflare.config.ts.
process.env.CLOUDFLARE_ACCOUNT_ID ||= "ef68f172fa153d01a000c684652fd7ab";

const cf = (...args) => execFileSync("npx", ["cf", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
const json = (text) => JSON.parse(text.slice(text.search(/[[{]/)));

if (branch !== "staging") {
	// Keep in step with slug() in cloudflare.config.ts.
	const slug =
		branch
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 40) || "unnamed";
	const name = `jom-bina-${slug}-db`;
	let db = json(cf("d1", "list", "--name", name)).find((d) => d.name === name);
	if (db) {
		console.log(`Using this branch's database ${name} (${db.uuid}).`);
	} else {
		db = json(cf("d1", "create", "--name", name));
		console.log(`Created this branch's database ${name} (${db.uuid}).`);
	}
	process.env.BRANCH_DB_NAME = name;
	process.env.BRANCH_DB_ID = db.uuid;
}

execFileSync("npx", ["cf", "previews", "deploy"], { stdio: "inherit" });
