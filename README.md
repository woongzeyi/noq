# jom-bina: makerspace 3D printer scheduler

A scheduler for a makerspace's shared 3D printers. Students drag in a sliced Bambu Studio `.3mf`. The app reads the print time, filament and a preview of the plate. The lab technician approves it from the website or Telegram, and the job goes to the free printer with the right filament that has been used least this week. Filament is deducted from the spool automatically, replacing the hand-kept spreadsheet.

Built for the **ILMUcode: Jom Bina Hackathon 2026**. Design and decisions: [docs/PROJECT.md](docs/PROJECT.md).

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

Local dev runs in demo mode: sign in with the **Student** or **Lab technician** buttons. There are three simulated printers, sample spools and sample `.3mf` files ("Try a sample" on the New print page). The database is created automatically on the first request. No migration step.

It warns about missing secrets (Telegram, ILMU). That's fine; those features switch off when their secrets are missing. To try them locally, copy `app/.dev.vars.example` to `app/.dev.vars` and fill it in.

Useful checks:

```sh
npx tsc -p tsconfig.json --noEmit          # Worker types
npx tsc -p tsconfig.client.json --noEmit   # React types
npx cf build                               # production build
```

## Deploy

Uses the `cf` CLI (already a dev dependency). The project has no Wrangler config, so don't add one.

```sh
cd app
npx cf auth login     # once
npx cf deploy
```

The first deploy creates the D1 database `jom-bina-db` and the R2 bucket `jom-bina-files`, and prints the URL (`https://jom-bina.<subdomain>.workers.dev`). Redeploy after every change with the same command.

### Configuration

Plain settings are in `app/cloudflare.config.ts` under `env`:

| Setting | What it does |
| --- | --- |
| `DEMO_MODE` | `"true"` turns on demo logins, sample files, the seeded simulated printers and the demo reset button. Set `"false"` for the real makerspace deployment. |
| `EMAIL_FROM` | Sender address on a domain onboarded to Cloudflare Email Service. Empty means emails are only logged (and in demo mode the sign-in link is shown on screen). |
| `TECHNICIAN_EMAILS` | Comma-separated emails that become lab technicians when they sign in. |
| `ALLOWED_EMAIL_DOMAIN` | Only allow sign-ins from this domain (technician emails are always allowed). |
| `ILMU_API_BASE`, `ILMU_MODEL` | OpenAI-compatible endpoint and model for the AI pre-print check. Empty means rule-based checks only. |
| `TELEGRAM_BOT_USERNAME` | The bot's username without `@`. |

Secrets are never put in files in this repo:

```sh
npx wrangler secret put TELEGRAM_BOT_TOKEN --name jom-bina        # from @BotFather
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET --name jom-bina   # any long random string
npx wrangler secret put ILMU_API_KEY --name jom-bina
```

(`cf` can't set a single secret yet, so this one step uses `npx wrangler` without adding it to the project.)

### Telegram setup (once)

1. Create a bot with @BotFather and set the token, webhook secret and `TELEGRAM_BOT_USERNAME` as above. Redeploy.
2. Sign in as a technician → **Settings → Telegram → Connect bot**. This points the bot at this deployment.
3. **Settings → Telegram → Link Telegram** and press Start in the chat. New print requests now arrive there with Approve and Reject buttons.

### Going live at the makerspace

1. Set `DEMO_MODE` to `"false"`, fill in `TECHNICIAN_EMAILS` (and `ALLOWED_EMAIL_DOMAIN`), and deploy.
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
