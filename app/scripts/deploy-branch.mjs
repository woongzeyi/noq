// Deploys a non-main branch to https://<branch>-jom-bina.gweetah.workers.dev (Workers Builds runs this via
// deploy-branch.sh). See "Staging and branch sites" in the README. In order, it:
//   1. finds or creates the branch's own D1 database, jom-bina-<branch>-db (staging has a fixed one),
//   2. deploys, uploading staging's own Telegram bot secrets when the build has them,
//   3. deletes the databases of branches that no longer exist on GitHub.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const branch = process.env.WORKERS_CI_BRANCH || execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).trim();
// The team account, so databases land next to the Worker. Same ID as in cloudflare.config.ts.
process.env.CLOUDFLARE_ACCOUNT_ID ||= "ef68f172fa153d01a000c684652fd7ab";

const cf = (...args) => execFileSync("npx", ["cf", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
const json = (text) => JSON.parse(text.slice(text.search(/[[{]/)));

/** Keep in step with slug() in cloudflare.config.ts. */
const slug = (name) =>
	name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40) || "unnamed";
const dbName = (name) => `jom-bina-${slug(name)}-db`;
/** Never deleted by the sweep, whatever the branch list says. */
const KEEP = new Set(["jom-bina-db", "jom-bina-staging-db"]);

// 1. This branch's database.
if (branch !== "staging") {
	const name = dbName(branch);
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

// 2. Deploy. Staging runs its own bot (gweetah_staging_bot): its token and webhook secret are secret
// build variables on the staging branch's build settings, uploaded here as the site's runtime secrets.
const deploy = ["cf", "previews", "deploy"];
let secretsDir;
if (branch === "staging" && process.env.STAGING_TELEGRAM_BOT_TOKEN && process.env.STAGING_TELEGRAM_WEBHOOK_SECRET) {
	secretsDir = mkdtempSync(join(tmpdir(), "jom-bina-secrets-"));
	const file = join(secretsDir, "secrets.json");
	writeFileSync(
		file,
		JSON.stringify({ TELEGRAM_BOT_TOKEN: process.env.STAGING_TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET: process.env.STAGING_TELEGRAM_WEBHOOK_SECRET }),
		{ mode: 0o600 },
	);
	deploy.push("--secrets-file", file);
	console.log("Uploading staging's Telegram bot secrets.");
}
try {
	execFileSync("npx", deploy, { stdio: "inherit" });
} finally {
	if (secretsDir) rmSync(secretsDir, { recursive: true, force: true });
}

// 3. Delete databases left behind by deleted branches. Skipped (never guessed) when the branch list
// can't be read or looks wrong, so a failed lookup can't delete a live branch's data.
try {
	const heads = execFileSync("git", ["ls-remote", "--heads", "origin"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
		.split("\n")
		.map((line) => line.split("refs/heads/")[1])
		.filter(Boolean);
	if (!heads.includes("main") || !heads.includes(branch)) throw new Error(`unexpected branch list: ${heads.join(", ") || "(empty)"}`);
	const wanted = new Set(heads.map(dbName));
	const orphans = json(cf("d1", "list")).filter((d) => /^jom-bina-.+-db$/.test(d.name) && !KEEP.has(d.name) && !wanted.has(d.name));
	for (const d of orphans) {
		cf("d1", "delete", d.uuid, "--force");
		console.log(`Deleted ${d.name}: its branch no longer exists.`);
	}
	if (!orphans.length) console.log("No databases of deleted branches to clean up.");
} catch (e) {
	console.log(`Skipped cleaning up deleted branches' databases: ${e instanceof Error ? e.message : e}`);
}
