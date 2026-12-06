# jom-bina: makerspace 3D printer scheduler

A scheduler for a makerspace's shared 3D printers. Students drag in a sliced Bambu Studio `.3mf`. The app reads the print time, filament and a preview of the plate. The lab technician approves it from the website or Telegram, and the job goes to the free printer with the right filament that has been used least this week. Filament is deducted from the spool automatically, replacing the hand-kept spreadsheet.

Built for the **ILMUcode: Jom Bina Hackathon 2026**. Design and decisions: [docs/PROJECT.md](docs/PROJECT.md). What's left to do and who's doing it: [TODO.md](TODO.md).

```
app/      Web app + API (Cloudflare Workers, D1, R2, React). Everything judges and users touch.
bridge/   Python agent for a makerspace laptop. Sends jobs to Bambu printers over the LAN (auto mode only).
docs/     Project brief.
```

## Run it locally

Needs Node 22.18+ (or 24/26) and npm.

```sh
cd app
npm install
npm run dev          # http://localhost:8787
```

Local dev runs in demo mode: open the **Demo** button in the bottom-right corner and sign in as a sample student or lab technician. There are three simulated printers, sample spools and sample `.3mf` files ("Try a sample" on the New print page). The database is created automatically on the first request. No migration step.

Telegram and the ILMU check are off locally; each switches on only where its secret is set. `npm run dev` doesn't pass `app/.dev.vars` to the app, because the secrets aren't declared in `cloudflare.config.ts` (declaring one would make it required on every site). Try those features on staging or a branch site instead.

Useful checks:

```sh
npm test                                   # unit and integration tests (see app/test/README.md)
npx tsc -p tsconfig.json --noEmit          # Worker types
npx tsc -p tsconfig.client.json --noEmit   # React types
npx cf build                               # production build
```

## Deploy

Live: **https://jom-bina.gweetah.workers.dev** (team Cloudflare account "Jom-bina Gweetah", demo mode).

**Pushing to `main` deploys automatically** (Cloudflare Workers Builds: root directory `app`, deploy command `npx cf deploy --force`). A push to `main` changes the live site within a minute or two, including during judging. Work on a branch and merge into `main` when it's ready. Check a build: Cloudflare dashboard → Workers & Pages → jom-bina → Deployments, or the check next to the commit on GitHub.

`cloudflare.config.ts` is the source of truth: `--force` means a deploy overwrites any variable changed in the dashboard. Change settings in the file, not the dashboard. Secrets aren't affected.

### Staging and branch sites

**Every branch has its own site.** Push a branch and a minute or two later it's at `https://<branch>-jom-bina.gweetah.workers.dev`. Workers Builds runs `scripts/deploy-branch.sh` for every branch except `main`.

- **Staging:** the `staging` branch, at **https://staging-jom-bina.gweetah.workers.dev**. Merge into `staging` to try changes together before they go to `main`.
- **Branch sites:** everything works as it does on staging: demo logins, sample files, uploads and the simulated printers.
- **Separate data:** the live site, staging and each branch have their own database. A branch's database, `jom-bina-<branch>-db`, is created on its first deploy. Staging and branch sites share the bucket `jom-bina-staging-files`; files are stored under unique keys, so they don't collide. Nothing outside `main` touches live data.
- **Telegram:** live uses `@gweetah_bot` and staging uses `@TestingGweetahBot`; branch sites have none. A bot's webhook can only point at one site. Staging's bot token and webhook secret are set on the staging site itself in the Cloudflare dashboard, not in this repo. After changing them, open staging's **Settings → Telegram → Connect bot**.
- **No cron:** only the live site has the once-a-minute Cron Trigger. Elsewhere, requests run the scheduler at most once a minute (`SITE` is `staging` or `branch`), so simulated printers only move while someone is using the site.
- **Older branches:** a branch builds with its own copy of `app/cloudflare.config.ts`. A branch made before 6 Dec gives its site the live database. Merge `main` into it first.
- **Clean-up:** deleting a branch removes its site at once. Its database is deleted the next time any branch site deploys: `scripts/deploy-branch.mjs` removes databases whose branch is gone, and it never touches `jom-bina-db` or `jom-bina-staging-db`.

To deploy by hand instead, use the `cf` CLI (already a dev dependency). The project has no Wrangler config, so don't add one. You need to be a member of the team Cloudflare account. `cloudflare.config.ts` pins its account ID, so a deploy from a login without access to it fails instead of going to another account.

```sh
cd app
npx cf auth login     # once; sign in with the account that is a member of "Jom-bina Gweetah"
npx cf deploy         # after every change
```

If your login also has other Cloudflare accounts, keep this project separate with a named profile bound to the repo folder:

```sh
npx cf auth create jom-bina                    # sign in (use a private window if your browser is on another account)
npx cf auth activate jom-bina /path/to/jom-bina
npx cf auth whoami                             # inside the repo: should list only "Jom-bina Gweetah"
```

The D1 database `jom-bina-db` and the R2 bucket `jom-bina-files` already exist in the team account.

### Configuration

Plain settings are in `app/cloudflare.config.ts` under `env`:

| Setting | What it does |
| --- | --- |
| `DEMO_MODE` | Demo logins (the **Demo** button, bottom right), sample files, the seeded simulated printers and the demo reset button. Set automatically: on for local dev, staging and branch sites, off on the live site. Before live goes demo-off, give it the `AGENTMAIL_API_KEY` secret and set `TECHNICIAN_EMAILS`, or nobody can sign in there. |
| `EMAIL_FROM` | The address emails come from: the AgentMail inbox `gweetah@agentmail.to`. Emails go out only where the `AGENTMAIL_API_KEY` secret is set; elsewhere they're only logged, and in demo mode the sign-in link is shown on screen. Demo accounts (`@demo.local`) are never emailed. |
| `TECHNICIAN_EMAILS` | Comma-separated emails that become lab technicians when they sign in. Only `@student.monash.edu` and `@monash.edu` addresses can sign in at all (fixed in `app/src/worker/auth.ts`); the demo accounts work only in demo mode. |
| `ILMU_API_BASE`, `ILMU_MODEL` | ILMU's OpenAI-compatible endpoint (`https://api.ilmu.ai/v1`) and model (`ilmu-glm-5.3-flash`) for the AI pre-print check. Used only when the `ILMU_API_KEY` secret is set; without it the check uses rules only. |
| `TELEGRAM_BOT_USERNAME` | The bot's username without `@`. |

Secrets are never put in files in this repo:

```sh
cd app
read -rs V && npx cf workers secrets update TELEGRAM_BOT_TOKEN --worker jom-bina --type secret_text --text "$V"       # from @BotFather
read -rs V && npx cf workers secrets update TELEGRAM_WEBHOOK_SECRET --worker jom-bina --type secret_text --text "$V"  # any long random string
read -rs V && npx cf workers secrets update ILMU_API_KEY --worker jom-bina --type secret_text --text "$V"
read -rs V && npx cf workers secrets update AGENTMAIL_API_KEY --worker jom-bina --type secret_text --text "$V"  # AgentMail console → API keys
```

Each `read -rs V` waits for you to paste the value without showing it, so it doesn't end up on screen or in your shell history. Secrets survive later deploys.

These commands set secrets on the **live site only**. Staging and branch sites don't share them: each site keeps its own, and keeps them through later pushes. To give one site its secrets, put them in `app/.dev.vars` (git-ignored, one `NAME=value` per line), check out that branch, and deploy it by hand with the file:

```sh
cd app
npx cf d1 list --name jom-bina-<branch>-db        # copy the uuid (skip for staging)
BRANCH_DB_NAME=jom-bina-<branch>-db BRANCH_DB_ID=<uuid> npx cf previews deploy --secrets-file .dev.vars
```

**Email** is sent through [AgentMail](https://agentmail.to)'s free plan: 3,000 emails a month, at most 100 a day, with an AgentMail footer. Cloudflare's own email would need a domain and the Workers Paid plan. With a domain of our own, the app can use [Resend](https://resend.com) instead: set the `RESEND_API_KEY` secret and an `EMAIL_FROM` on that domain. Don't use free DigitalPlat domains (`dpdns.org`, `us.kg`, `qzz.io` and the rest): Spamhaus blocks those zones, so mail from them gets rejected.

### Telegram setup (once)

1. Create a bot with @BotFather and set the token, webhook secret and `TELEGRAM_BOT_USERNAME` as above. Redeploy.
2. Sign in as a technician → **Settings → Telegram → Connect bot**. This points the bot at this deployment.
3. **Settings → Telegram → Link Telegram** and press Start in the chat. New print requests now arrive there with Approve and Reject buttons.

### Going live at the makerspace

1. Give the live site the `AGENTMAIL_API_KEY` secret, fill in `TECHNICIAN_EMAILS` with the technicians' Monash addresses, and deploy. Demo mode is already off on the live site, so sign-in emails must work.
2. Sign in as the technician. Add the real printers and spools, and load each spool onto its printer.
3. Pick each printer's mode under **Printers → Settings**:
   - **Automatic**: needs the bridge (below) and campus approval to connect the printers.
   - **Technician prints**: the technician downloads the file and taps Started / Finished.
   - **Students print**: the student gets a slot and starts the print in the lab.

## Automatic printing (bridge)

See [bridge/README.md](bridge/README.md).

## How the pieces fit

- `app/src/worker/scheduler.ts`: matching, balancing printer use, job state changes, filament deduction. It runs every minute (cron) and after every action.
- `app/src/worker/threemf.ts`: reads the sliced `.3mf` (time, grams, filament, printer model, plate preview).
- `app/src/worker/notify.ts`: Telegram (technicians) and email (students), both with the plate preview.
- `app/src/worker/ai.ts`: pre-print check (rules, plus the ILMU API when configured).
- `app/src/worker/routes/`: HTTP API. `bridge.ts` is the API the bridge agent uses.
- `app/src/client/`: React UI. `student.tsx` and `tech.tsx` hold the two sides.
- `app/scripts/make_samples.py`: regenerates the sample `.3mf` files in `app/public/samples/`.
