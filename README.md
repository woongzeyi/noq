# jom-bina: makerspace 3D printer scheduler

A scheduler for a makerspace's shared 3D printers. Students drag in a sliced Bambu Studio `.3mf`. The app reads the print time, filament and a preview of the plate. The lab technician approves it from the website or Telegram, and the job goes to the free printer with the right filament that has been used least this week. Filament is deducted from the spool automatically, replacing the hand-kept spreadsheet.

Built for the **ILMUcode: Jom Bina Hackathon 2026**. Design and decisions: [docs/PROJECT.md](docs/PROJECT.md). What's left to do and who's doing it: [TODO.md](TODO.md).

**Try it:** https://staging-jom-bina.gweetah.workers.dev. Press **Demo** (bottom right) and sign in as a student or a lab technician. The printers there are simulated and run 60× faster.

## What it does

- **Students** sign in with a link emailed to their Monash address (`@student.monash.edu` or `@monash.edu`) and confirm their name the first time. They drop in a sliced `.3mf` and see the print time, filament and a picture of the plate, with warnings from the pre-print check (rules plus ILMU's AI). The check is written twice: students see advice addressed to them, technicians see notes for approving. The rule check shows straight away; ILMU's version replaces it a few seconds later (with a small spinner meanwhile), and the upload never waits for it. Then they follow the print from approval to "ready to collect", and mark it collected. If a technician takes a finished print off the plate first, the printer is freed, the student is emailed to pick it up at the lab, and either the technician marks it handed over or the student marks it collected if they found it themselves (Queue → Waiting at the lab, or the buttons on the Telegram "Ready to collect" message). A failed print can go back in the queue without a second approval, unless the lab turns on re-approval.
- **Lab technicians** approve or reject on the website or with one tap in Telegram. They can reorder the queue (Top can be undone), remove a print from it with an optional reason (the student is emailed), manage printers and spools, and see filament use per student, printer and month, with a CSV export.
- **The scheduler** gives each job the free printer with the right model, material, colour and enough filament, choosing the one with the fewest print-hours this week. It keeps first-come-first-served order, per-student limits and opening hours. A job that can't start yet says why on the queue and on the student's page (for example, no green PLA spool in stock), and the pre-print check warns at upload when no spool of the file's colour is in stock.
- **Four printer modes:** automatic (through the bridge), technician prints, students print in a booked slot, and simulated. One switch on the **Printers** page sets every printer; busy printers switch after their current print, and single printers can still differ. Automatic is greyed out until a bridge laptop has connected.
- **Lab toggles** (**Settings**): the ILMU pre-print check on or off, whether "Print again" needs a new approval, and which alerts technicians get by Telegram or email (new requests always arrive). Every print needs approval; there is no auto-approve.
- **Filament** is deducted automatically: in full when a print finishes, in proportion to progress when it fails. Technicians get an alert when a spool runs low.
- **Notifications:** students get emails (approved, not approved, removed from the queue, your turn, printing, ready to collect, waiting at the lab, failed) with the plate picture inline. Technicians get Telegram messages, emails or both (each technician chooses in **Settings**) for new requests and, unless switched off, prints to start by hand, finished and failed prints, low filament and printer problems. Email covers everything Telegram does: the alerts, plus the status changes Telegram shows by rewriting its message (approved, rejected, withdrawn, started, cancelled, plate cleared, handed over, collected). Email can't be edited, so each of those is a new email; they can be switched off on their own (**Settings → Alerts → Status updates by email**). Emails link to the web app instead of carrying Telegram's buttons.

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

Local dev runs in demo mode: open the **Demo** button in the bottom-right corner and sign in as a sample student or lab technician. There are three simulated printers, sample spools and sample `.3mf` files ("Try a sample" on the New print page). The database is created and updated automatically on the first request. No migration step.

Email, Telegram and the ILMU check are off locally; each switches on only where its secret is set. `npm run dev` doesn't pass `app/.dev.vars` to the app, because the secrets aren't declared in `cloudflare.config.ts` (declaring one would make it required on every site). Try those features on staging or a branch site instead.

Checks to run before pushing:

```sh
npm test             # 127 unit and integration tests, about 4 s (see app/test/README.md)
npm run typecheck    # Worker and React types
npm run build        # production build
```

## Deploy

| Site | Branch | URL |
| --- | --- | --- |
| Live | `main` | https://jom-bina.gweetah.workers.dev |
| Staging | `staging` | https://staging-jom-bina.gweetah.workers.dev |

Both are in the team Cloudflare account "Jom-bina Gweetah". Live still shows the demo for now. **The next merge of `staging` into `main` turns demo mode off on live** (real Monash sign-in only), so set live up first ([Going live](#going-live-at-the-makerspace)). Judges can keep using the demo on staging.

**Pushing to `main` deploys automatically** (Cloudflare Workers Builds: root directory `app`, deploy command `npx cf deploy --force`). A push to `main` changes the live site within a minute or two, including during judging. Work on a branch and merge into `main` when it's ready. Check a build: Cloudflare dashboard → Workers & Pages → jom-bina → Deployments, or the check next to the commit on GitHub.

`cloudflare.config.ts` is the source of truth: `--force` means a deploy overwrites any variable changed in the dashboard. Change settings in the file, not the dashboard. Secrets aren't affected.

### Staging and branch sites

The repo keeps two long-lived branches, `main` (live) and `staging`. Work on a short-lived branch, merge it into `staging` to try it with everyone else's changes, then merge `staging` into `main`. Delete a branch once it's merged.

**Every branch has its own site.** Push a branch and a minute or two later it's at `https://<branch>-jom-bina.gweetah.workers.dev`. Workers Builds runs `scripts/deploy-branch.sh` for every branch except `main`.

- **Branch sites:** everything works as it does on staging: demo logins, sample files, uploads and the simulated printers.
- **Separate data:** the live site, staging and each branch have their own database. A branch's database, `jom-bina-<branch>-db`, is created on its first deploy. Staging and branch sites share the bucket `jom-bina-staging-files`; files are stored under unique keys, so they don't collide. Nothing outside `main` touches live data.
- **Telegram:** live uses `@gweetah_bot` and staging uses `@TestingGweetahBot`; branch sites have none. A bot's webhook can only point at one site. Staging's bot token and webhook secret are set on the staging site itself in the Cloudflare dashboard, not in this repo. The site points its bot at itself on the next request after a deploy or a secret change. Every message from staging's bot starts with a bold **[STAGING]** line.
- **No cron:** only the live site has the once-a-minute Cron Trigger. Elsewhere, requests run the scheduler at most once a minute (`SITE` is `staging` or `branch`), so simulated printers only move while someone is using the site.
- **Clean-up:** deleting a branch on GitHub removes its site at once. Its database is deleted the next time any branch site deploys: `scripts/deploy-branch.mjs` removes databases whose branch is gone, and it never touches `jom-bina-db` or `jom-bina-staging-db`.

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
| `EMAIL_FROM` | The address emails come from: the AgentMail inbox `gweetah@agentmail.to`. Emails go out only where the `AGENTMAIL_API_KEY` secret is set; elsewhere they're only logged, and in demo mode the sign-in link is shown on screen. Demo accounts (`@demo.local`) are never emailed. Emails from staging have `[STAGING]` at the front of the subject. |
| `TECHNICIAN_EMAILS` | Comma-separated emails that become lab technicians when they sign in. Only `@student.monash.edu` and `@monash.edu` addresses can sign in at all (fixed in `app/src/worker/auth.ts`); the demo accounts work only in demo mode. |
| `ILMU_API_BASE`, `ILMU_MODEL` | ILMU's OpenAI-compatible endpoint (`https://api.ilmu.ai/v1`) and model (`ilmu-glm-5.3-flash`) for the AI pre-print check. Used only when the `ILMU_API_KEY` secret is set; without it the check uses rules only. |
| `TELEGRAM_BOT_USERNAME` | The bot's username without `@`. |
| `PUBLIC_URL` | The site's public address, set automatically for live and staging (empty on branch sites and in local dev). The Telegram webhook is pointed here by itself. |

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
2. Nothing else for the bot: on its next request (or the live site's next cron run) the site points the bot's webhook at its own `PUBLIC_URL`, and does it again whenever the address, token or webhook secret changes. **Settings → Telegram → Reconnect bot** does the same by hand if it's ever needed.
3. Each technician: **Settings → Telegram → Link Telegram** and press Start in the chat. New print requests now arrive there with Approve and Reject buttons. A technician who prefers email ticks **Settings → Email** instead (or as well); the alerts go to their sign-in address and count towards the email provider's daily allowance.

### Going live at the makerspace

1. Give the live site the `AGENTMAIL_API_KEY` secret (and the Telegram and ILMU ones), fill in `TECHNICIAN_EMAILS` with the technicians' Monash addresses, and merge `staging` into `main`. That deploy turns demo mode off on live, so sign-in emails must already work.
2. Sign in as the technician. Add the real printers and spools, and load each spool onto its printer.
3. Pick how prints start with **How prints start, on every printer** at the top of **Printers** (or per printer under **Printer settings**):
   - **Automatic**: needs the bridge (below) and campus approval to connect the printers. It stays greyed out until a bridge laptop has connected.
   - **Technician prints**: the technician downloads the file and taps **I've started it**, then **Finished**: on the print's page, on the printer's card, or on the Telegram "Please start this print" message. Once started, Technician prints and Students print jobs run on the slicer's time estimate and count as finished when it's up (Finished or Failed can still be pressed before then, and Failed until it's collected); then the usual ready-to-collect emails, Telegram alert and collect buttons follow.
   - **Students print**: the student gets a slot and starts the print in the lab.

## Automatic printing (bridge)

See [bridge/README.md](bridge/README.md): it has a step-by-step checklist for the first day on real printers, with `--check` and `--test-print` modes for finding problems.

## How the pieces fit

- `app/src/worker/scheduler.ts`: matching, balancing printer use, job state changes, filament deduction. It runs every minute (cron) and after every action.
- `app/src/worker/auth.ts`: sign-in links, sessions, who is a technician, the Monash-only rule.
- `app/src/worker/schema.ts`: the database tables. Bump `SCHEMA_VERSION` and append statements to change them; each site updates itself on its next request.
- `app/src/worker/threemf.ts`: reads the sliced `.3mf` (time, grams, filament, printer model, plate preview).
- `app/src/worker/notify.ts`: Telegram and/or email (technicians) and email (students), all with the plate preview.
- `app/src/worker/ai.ts`: pre-print check (rules, plus the ILMU API when configured).
- `app/src/worker/routes/`: HTTP API. `bridge.ts` is the API the bridge agent uses.
- `app/src/client/`: React UI. `student.tsx` and `tech.tsx` hold the two sides.
- `app/scripts/make_samples.py`: regenerates the sample `.3mf` files in `app/public/samples/`.
- `app/test/`: the automated tests.
