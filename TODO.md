# To do

Staging (use this to try things): https://staging-jom-bina.gweetah.workers.dev. Press **Demo** (bottom right) to sign in as a sample student or technician.
Live: https://jom-bina.gweetah.workers.dev. It still runs the demo; the next merge of `staging` into `main` switches it to real sign-in.
How it works: [docs/PROJECT.md](docs/PROJECT.md). Setup and deploy: [README.md](README.md).

Tick items off here as they're done.

## Sat 5 Dec

- [ ] **Jing Wen:** ask campus whether a makerspace A1 can go into LAN-only mode with Developer mode on. This decides between automatic printing and a manual mode for Monday.
- [ ] **Jing Wen:** book the Monday session with Mr Khilal / Fadhlur (interview, using the app, feedback). Proof of real use carries a large share of the score.
- [x] **Ze Yi:** add Rainbow, Jing Wen and Joelton as collaborators on this repo.
- [ ] **Ze Yi:** send the team the live link.
- [ ] **Anyone with Bambu Studio:** slice anything for the A1, use *File → Export → Export plate sliced file*, and send the `.gcode.3mf` to Ze Yi. The file parser and plate preview haven't been checked against a real file yet.
- [x] **Ze Yi:** create the Telegram bot with @BotFather. Set the token as a secret ([README → Configuration](README.md#configuration)) and put the bot username in `app/cloudflare.config.ts`.

## Optional, whenever

- [ ] **Ze Yi:** invite teammates to the Cloudflare team account. Only needed for logs and secrets; deploying works through GitHub.
- [x] **Ze Yi:** find the ILMU API details. Base URL `https://api.ilmu.ai/v1`, model `ilmu-glm-5.3-flash` (in `app/cloudflare.config.ts`); the key is the `ILMU_API_KEY` secret.
- [ ] **Anyone:** check the official T&Cs: commit window (1–7 Dec?), scoring, the real-use proof format, whether ILMU tools must be used.
- [ ] **Team:** pick the product name, **PrintQ** or **Giliran**, then change "Makerspace Printing" in the app.

## Sun 6 Dec: Rainbow

- [ ] Go through every flow on the live site as a student and as a technician, and fix or polish what's rough.
- [x] Merged into `staging` (6 Dec), with the other branches; they've been deleted. For new work, branch off `staging` (each branch gets its own site at `https://<branch>-jom-bina.gweetah.workers.dev`), merge back into `staging`, and delete the branch. **Merging into `main` deploys to the live site automatically.**
- [ ] If campus says no to connecting printers, test the **Technician prints** and **Students print** modes properly.

## Mon 7 Dec: Jing Wen + Joelton

- [ ] Switch to the real setup: give live its secrets, fill in `TECHNICIAN_EMAILS` (Monash addresses) in `app/cloudflare.config.ts`, merge `staging` into `main` (this turns demo mode off on live), then add the real printers and spools and load each spool onto its printer ([README → Going live](README.md#going-live-at-the-makerspace)).
- [ ] Choose each printer's mode (**Printers → Settings**) depending on the campus answer.
- [ ] If automatic printing is allowed: run the bridge on a laptop and do a small test print with someone at the printer ([bridge/README.md](bridge/README.md)).
- [ ] Record the demo video (interview, using the app, feedback) and collect screenshots plus a quote.
- [ ] **Code freeze at 23:59.**

## Tue 8 Dec (before 12:00 PM)

- [ ] Submit: repo link, video, proof of real use. Make the repo public if the submission requires it.
- [ ] Don't merge anything into `main` during judging (9–14 Dec). Every merge changes the live site.

## Known gaps (not blocking the demo)

- **Keys:** neither staging nor live has the `AGENTMAIL_API_KEY` or `ILMU_API_KEY` secret yet, so there emails are only logged and the pre-print check uses rules only. Live has no Telegram secrets either ([README → Configuration](README.md#configuration)). Emails use AgentMail's free plan: 100 a day, with an AgentMail footer.
- **Product name** is still "Makerspace Printing" (`APP_NAME` in `app/src/client/lib.tsx`, the email sender name in `app/src/worker/notify.ts`, and `app/index.html`).
- **Auto-approve for small jobs** isn't built; every print needs a technician's OK.
- **The bridge** has never run against a real printer.
- **Automated tests** cover the API, scheduler, file parsing, emails and Telegram (`cd app && npm test`, see [app/test/README.md](app/test/README.md)). The React screens are still checked by hand.
