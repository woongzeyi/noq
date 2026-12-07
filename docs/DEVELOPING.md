# Developing

How to run Makerspace Printing on your own machine, test it, and find your way around the code. For deploying, see [DEPLOYING.md](DEPLOYING.md). For how it works, see [DESIGN.md](DESIGN.md).

## Run it locally

Needs Node 22.18+ (or 24/26) and npm.

```sh
cd app
npm install
npm run dev          # http://localhost:5173
```

Local dev runs in demo mode. Press **Demo** (bottom right) and sign in as a sample student or lab technician. You get three simulated printers, sample spools and sample `.3mf` files ("Try a sample" on the New print page). The database is created and updated automatically on the first request, so there's no migration step.

Email, Telegram and the ILMU check are off locally; each switches on only where its secret is set. `npm run dev` doesn't pass `app/.dev.vars` to the app, because the secrets aren't declared in `cloudflare.config.ts` (declaring one would make it required on every site). Try those features on staging or a branch site instead ([DEPLOYING.md](DEPLOYING.md#staging-and-branch-sites)).

## Checks to run before pushing

```sh
cd app
npm test             # 166 unit and integration tests, a few seconds (see app/test/README.md)
npm run typecheck    # Worker and React types
npm run build        # production build
```

The bridge has its own tests: see [bridge/README.md](../bridge/README.md#tests).

## Where things are

```
app/      Web app + API (Cloudflare Workers, D1, R2, React)
bridge/   Python agent for a lab laptop; sends jobs to Bambu printers over the LAN (Automatic mode only)
docs/     Design, development and deployment docs
```

- `app/src/worker/scheduler.ts`: matching, even printer use, job state changes, filament deduction. It runs every minute (cron) and after every action.
- `app/src/worker/eta.ts`: estimated start and ready times, by playing the queue forward the way the scheduler would.
- `app/src/worker/auth.ts`: sign-in links, sessions, who is a technician, the Monash-only rule.
- `app/src/worker/schema.ts`: the database tables. To change them, bump `SCHEMA_VERSION` and append statements. Each site updates itself on its next request.
- `app/src/worker/threemf.ts`: reads the sliced `.3mf` (time, grams, filament, printer model, plate preview).
- `app/src/worker/ai.ts`: the pre-print check (rules, plus the ILMU API when configured).
- `app/src/worker/notify.ts`: Telegram and/or email for technicians and email for students, all with the plate preview.
- `app/src/worker/telegram-webhook.ts`: the Telegram bot (linking, Approve and Reject buttons).
- `app/src/worker/demo.ts`: demo accounts, sample printers and spools, demo reset.
- `app/src/worker/routes/`: the HTTP API. `bridge.ts` is the API the bridge uses.
- `app/src/client/`: the React UI. `student.tsx` and `tech.tsx` hold the two sides.
- `app/scripts/make_samples.py`: regenerates the sample `.3mf` files in `app/public/samples/`.
- `app/test/`: the automated tests ([app/test/README.md](../app/test/README.md)).
