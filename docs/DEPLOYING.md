# Deploying

How the sites are deployed and configured, and how to set NoQ up at a makerspace. For running it on your own machine, see [DEVELOPING.md](DEVELOPING.md).

## Sites

| Site | Branch | URL | Demo mode |
| --- | --- | --- | --- |
| Live | `main` | https://noq.gweetah.workers.dev | Off: Monash sign-in only |
| Staging | `staging` | https://staging-noq.gweetah.workers.dev | On |
| Branch sites | any other branch | `https://<branch>-noq.gweetah.workers.dev` | On |

All of them are in the team Cloudflare account "Jom-bina Gweetah".

**Pushing deploys automatically** through Cloudflare Workers Builds (root directory `app`). A push to `main` runs `npx cf deploy --force` and changes the live site within a minute or two. Any other branch runs `scripts/deploy-branch.sh`. To check a build, open the Cloudflare dashboard → Workers & Pages → noq → Deployments, or look at the check next to the commit on GitHub.

`app/cloudflare.config.ts` is the source of truth. With `--force`, a deploy overwrites any variable that was changed in the dashboard, so change settings in the file. Secrets aren't affected.

## Staging and branch sites

The repo keeps two long-lived branches: `main` (live) and `staging`. Work on a short-lived branch and merge it into `staging` to try it alongside everyone else's changes. Then merge `staging` into `main`. Delete a branch once it's merged.

- **Every branch has its own site** a minute or two after it's pushed. Everything works there as it does on staging: demo logins, sample files, uploads and the simulated printers.
- **Separate data:** the live site, staging and each branch have their own database. A branch's database, `noq-<branch>-db`, is created on its first deploy. Staging and the branch sites share the bucket `jom-bina-staging-files`. Files are stored under unique keys, so they don't collide. Nothing outside `main` touches live data.
- **Telegram:** live uses `@gweetah_bot` and staging uses `@TestingGweetahBot`. Branch sites have no bot. A bot's webhook can only point at one site. Staging's bot token and webhook secret are set on the staging site in the Cloudflare dashboard, not in this repo. Every message from staging's bot starts with a bold **[STAGING]** line.
- **No cron:** only the live site has the once-a-minute Cron Trigger. Elsewhere, requests run the scheduler at most once a minute (`SITE` is `staging` or `branch`), so simulated printers only move while someone is using the site.
- **Clean-up:** deleting a branch on GitHub removes its site at once. Its database is deleted the next time any branch site deploys. `scripts/deploy-branch.mjs` removes databases whose branch is gone, and never touches `jom-bina-db` or `jom-bina-staging-db`.

## Deploying by hand

Use the `cf` CLI (already a dev dependency). The project has no Wrangler config, so don't add one. You need to be a member of the team Cloudflare account. `cloudflare.config.ts` pins its account ID, so a deploy from a login without access fails instead of going to another account.

```sh
cd app
npx cf auth login     # once; sign in with the account that is a member of "Jom-bina Gweetah"
npx cf deploy
```

If your login also has other Cloudflare accounts, keep this project separate with a named profile bound to the repo folder:

```sh
npx cf auth create jom-bina                    # sign in (use a private window if your browser is on another account)
npx cf auth activate jom-bina /path/to/noq
npx cf auth whoami                             # inside the repo: should list only "Jom-bina Gweetah"
```

The D1 database `jom-bina-db` and the R2 bucket `jom-bina-files` already exist in the team account. They keep the project's first name, jom-bina, because D1 databases and R2 buckets can't be renamed. The old addresses (`jom-bina.gweetah.workers.dev` and `staging-jom-bina.gweetah.workers.dev`) redirect to the NoQ ones.

## Configuration

Plain settings are in `app/cloudflare.config.ts` under `env`:

| Setting | What it does |
| --- | --- |
| `DEMO_MODE` | Demo logins (the **Demo** button, bottom right), sample files, the seeded simulated printers and the demo reset button. Set automatically: on for local dev, staging and branch sites, off on the live site. With demo off, nobody can sign in unless `AGENTMAIL_API_KEY` and `TECHNICIAN_EMAILS` are set. |
| `EMAIL_FROM` | The address emails come from: the AgentMail inbox `noq@agentmail.to`. Emails go out only where the `AGENTMAIL_API_KEY` secret is set. Elsewhere they're only logged, and in demo mode the sign-in link is shown on screen. Demo accounts (`@demo.local`) are never emailed. Emails from staging have `[STAGING]` at the front of the subject. |
| `TECHNICIAN_EMAILS` | Comma-separated emails that become lab technicians when they sign in. Only `@student.monash.edu` and `@monash.edu` addresses can sign in at all (fixed in `app/src/worker/auth.ts`). The demo accounts work only in demo mode. |
| `ILMU_API_BASE`, `ILMU_MODEL` | ILMU's OpenAI-compatible endpoint (`https://api.ilmu.ai/v1`) and model (`ilmu-glm-5.3-flash`) for the AI pre-print check. Used only when the `ILMU_API_KEY` secret is set. Without it, the check uses rules only. |
| `TELEGRAM_BOT_USERNAME` | The bot's username without `@`. |
| `PUBLIC_URL` | The site's public address. Set automatically for live and staging, and empty on branch sites and in local dev. The Telegram webhook is pointed here by itself. |

### Secrets

Secrets never go in files in this repo:

```sh
cd app
read -rs V && npx cf workers secrets update TELEGRAM_BOT_TOKEN --worker noq --type secret_text --text "$V"       # from @BotFather
read -rs V && npx cf workers secrets update TELEGRAM_WEBHOOK_SECRET --worker noq --type secret_text --text "$V"  # any long random string
read -rs V && npx cf workers secrets update ILMU_API_KEY --worker noq --type secret_text --text "$V"
read -rs V && npx cf workers secrets update AGENTMAIL_API_KEY --worker noq --type secret_text --text "$V"  # AgentMail console → API keys
```

Each `read -rs V` waits for you to paste the value without showing it, so it doesn't end up on screen or in your shell history. Secrets survive later deploys.

These commands set secrets on the **live site only**. Each site keeps its own secrets, through later pushes too. To give a staging or branch site its secrets, put them in `app/.dev.vars` (git-ignored, one `NAME=value` per line). Then check out that branch and deploy it by hand with the file:

```sh
cd app
npx cf d1 list --name noq-<branch>-db        # copy the uuid (skip for staging)
BRANCH_DB_NAME=noq-<branch>-db BRANCH_DB_ID=<uuid> npx cf previews deploy --secrets-file .dev.vars
```

### Email

Email is sent through [AgentMail](https://agentmail.to)'s free plan: 3,000 emails a month, at most 100 a day, with an AgentMail footer. Cloudflare's own email would need a domain and the Workers Paid plan. With a domain of our own, the app can use [Resend](https://resend.com) instead: set the `RESEND_API_KEY` secret and an `EMAIL_FROM` on that domain. Don't use free DigitalPlat domains (`dpdns.org`, `us.kg`, `qzz.io` and the rest). Spamhaus blocks those zones, so mail from them gets rejected.

### Telegram (once per site)

1. Create a bot with @BotFather. Set the token and webhook secret as above, put the bot's username in `TELEGRAM_BOT_USERNAME`, and redeploy.
2. That's all for the bot. On its next request (or the live site's next cron run), the site points the bot's webhook at its own `PUBLIC_URL`. It does this again whenever the address, token or webhook secret changes. **Settings → Telegram → Reconnect bot** does the same by hand.
3. Each technician: open **Settings → Telegram → Link Telegram** and press Start in the chat. A technician who prefers email ticks **Settings → Email** instead of Telegram, or as well. Those alerts go to their sign-in address and count towards the email provider's daily allowance.

## Setting up at a makerspace

1. Give the live site the `AGENTMAIL_API_KEY` secret (and the Telegram and ILMU ones). Put the technicians' Monash addresses in `TECHNICIAN_EMAILS` and deploy `main`. Sign-in emails must work before demo mode is off, or nobody can sign in.
2. Sign in as a technician. Add the real printers and spools, and load each spool onto its printer.
3. Choose how prints start with **How prints start, on every printer** at the top of **Printers** (or per printer under **Printer settings**):
   - **Automatic** needs the bridge ([bridge/README.md](../bridge/README.md)) running on a laptop on the printers' network. It stays greyed out until a bridge laptop has connected.
   - **Technician prints:** the technician downloads the file and taps **I've started it**, then **Finished**. They can do this on the print's page, on the printer's card, or on the Telegram "Please start this print" message.
   - **Students print:** the student gets a slot (30 minutes by default) and starts the print in the lab.

   In both manual modes, a started print runs on the slicer's time estimate and counts as finished when that time is up. **Finished** or **Failed** can still be pressed before then, and **Failed** until the print is collected.
