# Design

How NoQ works and why it works that way. For using it, see the [README](../README.md).

## 1. The problem

At the 3D Printer Hub, many students share a few Bambu Lab A1 and A1 mini printers. Before this app:

- Nobody managed the queue. Students turned up and hoped a printer was free.
- Filament was tracked in a spreadsheet. After every print, someone had to write down how many grams it used and subtract that from the spool on *that* printer.
- If one person forgot, the record stayed wrong. Fixing it meant opening each print file to check its filament use.
- The lab technician is busy most of the time, so every minute the system asks of them has to be worth it.

## 2. Users and the design rule

| User | What they need |
| --- | --- |
| **Lab technician** | Approve or reject quickly, from Telegram if possible. Accurate filament stock without the spreadsheet. Printers kept busy and used evenly. As little of their time as possible. |
| **Student** | Submit a print and know when it's approved, when it prints, and when to collect it, without camping by the printer. |

**The technician's time is scarce.** The only thing they must do is approve or reject, and that works from a Telegram message. Everything else either runs by itself or is done by the student: dispatch, filament and collection. The technician *can* step in anywhere but never *has to*.

Every print needs approval. There is no auto-approve, not even for small jobs.

## 3. Architecture

```
┌──────────────── Cloudflare (public) ────────────────┐
│  React frontend  ──►  Worker API (TypeScript, Hono)  │
│                        │      │      │      │        │
│                       D1     R2 AgentMail Telegram   │
│                    (SQLite)(3MF) (email)  (bot)      │
│                        │                             │
│                  ILMU API (AI pre-print check)       │
└────────────────────────┬────────────────────────────┘
                         │ HTTPS, outbound only (the bridge polls)
┌────────────────────────▼────────────────────────────┐
│  Bridge (Python) on a lab laptop                    │
│   MQTT over TLS :8883  → status, start, stop        │
│   FTPS (implicit) :990 → upload the 3MF             │
└────────────────────────┬────────────────────────────┘
                         │ 3D Printer Hub LAN
                 Bambu Lab A1 / A1 mini
                 (LAN-only mode + Developer mode)
```

- **Web app:** a Cloudflare Worker serves the React app and the API. Data lives in D1, and `.3mf` files and plate previews in R2. A cron trigger runs the scheduler once a minute, and it also runs after every action.
- **Bridge:** a Python program on a laptop on the 3D Printer Hub's network. It connects *out* to the web app, so the university firewall and NAT don't matter. It picks up print commands, uploads the file to the printer, starts it, and reports status back. It's only needed for Automatic mode. See [bridge/README.md](../bridge/README.md).
- **The core is generic.** A printer is a resource with capabilities (model, loaded material and colour, grams left) and a way of starting jobs (its mode). The same scheduler could later serve other shared equipment, such as laser cutters or render machines.

## 4. Print modes

Each printer has a **mode**. All modes share the same queue, approval, filament tracking and collection. Only "who presses start" changes.

| Mode | Who starts the print | How status is updated |
| --- | --- | --- |
| **Automatic** | The app, through the bridge | Live from the printer over MQTT |
| **Technician prints** | The technician downloads the approved `.3mf` and starts it in Bambu Studio or from an SD card | The technician taps **I've started it**. After that it runs on the slicer's estimate. **Finished** / **Failed** can be tapped earlier |
| **Students print** | The student, in the lab, within a slot the app offers | The student taps start. After that it runs on the slicer's estimate |
| **Simulated** | Nobody: a fake printer, 60× faster than real time by default | Automatic |

One setting on the **Printers** page switches every printer. Busy printers switch once their current print ends, and a single printer can still be set differently. Automatic is greyed out until a bridge laptop has checked in. If an automatic printer's bridge goes quiet, the scheduler stops sending it work, and the technicians hear about it if this happens mid-print.

**Student slots:** after approval, the scheduler offers the student the next free printer and a start window (30 minutes by default). If they don't start in time, the slot goes to the next person and their print goes back in the queue.

## 5. Job lifecycle

```
draft ─► pending_approval ─► queued ─► assigned / slot_offered ─► printing ─► done ─► collected
              │                 ▲            │                       │          │
              └─► rejected      └── missed ──┘                       │          └─► held ─► collected
                                                                     └─► failed / cancelled ─► Print again
```

1. **Upload:** the student drops in a sliced Bambu Studio `.3mf`. The app reads `Metadata/slice_info.config` for print time, grams, filament type and colour, and the printer model it was sliced for. It also pulls out the plate preview (section 9). A file that hasn't been sliced is rejected with a "slice it in Bambu Studio first" message.
2. **Pre-print check** (section 10), shown before the student submits.
3. **Approval:** the technician approves or rejects on the website or from Telegram. On the website they can add a comment (typed, or one-tap ones like "Needs supports.") that the student sees on the print and in the email: stored as `approve_note` when approved and `reject_reason` when rejected. From Telegram, a reject reason can be sent as a reply. The student can withdraw the print until it starts.
4. **Queue → printer:** when a suitable printer is free and its plate is clear, the scheduler assigns the job (section 6). Automatic printers start straight away. Technician prints sends a "Please start this print" message, and Students print offers the student a slot.
5. **Done:** the student is emailed "ready to collect", and the printer waits for its plate to be cleared.
6. **Collected:** the owner marks it collected (a technician can email them a reminder), and that frees the printer, because an A1 can't clear its own plate. A technician can instead mark the plate cleared. The print is then **held** ("waiting at the lab") and the student is emailed to pick it up. Either the technician marks it handed over or the student marks it collected.
7. **Failed or cancelled:** filament is deducted in proportion to progress, and the owner is told. **Print again** puts it back in the queue without a second approval, unless the lab has turned on re-approval. A lab setting decides whether it keeps its place or goes to the back.

## 6. Scheduling rules

- **One shared queue** for the 3D Printer Hub. Students don't pick a printer.
- **Eligible printer:** free, plate clear, the right model, the right material and colour loaded (or material only, as a lab setting), and enough grams left on its spool.
- **Even use:** among eligible printers, pick the one with the fewest print-hours over the last 7 days. A printer is never left idle for the sake of balance: if only one printer can run a job now, it runs there.
- **Order:** first in, first out. The technician can move a print to the top (and undo it) or step it up and down, but never has to.
- **Per-student limits:** by default 2 prints waiting and 1 printing at a time, both set by the technician.
- **Opening hours** (off by default): when they're on, a print only starts if it will finish before closing.
- **Why it's waiting:** a job that can't start says why on the queue and on the student's page, for example "no green PLA spool in stock". At upload, the pre-print check already warns when no spool of the file's colour is in stock.
- **Estimates:** `eta.ts` plays the queue forward on the slicer's times, the way the scheduler would hand out printers. After each print it adds the lab's typical wait for the plate to be cleared. That's the median of recent finished prints, or 15 minutes until there's enough history. Students see when each printer should be free and roughly when their print will start and be ready.

## 7. Filament tracking (replaces the spreadsheet)

- The technician registers **spools** (picked from a list of common Bambu filaments, or any material and colour; spool size and grams left) and loads each one onto a printer, or adds and loads one straight from the printer's card.
- **Finished print:** subtract the grams from the `.3mf` estimate.
- **Failed or cancelled print:** subtract `progress × estimated grams`.
- **Low stock:** an alert when a spool drops below its threshold (100 g by default). A job that won't fit on the loaded spool waits for one that will.
- **Corrections:** the technician can weigh a spool and correct it.
- **History:** grams used per student, per printer and per month, with a CSV export. This is the report the technician used to rebuild by hand.

## 8. Accounts and notifications

- **Sign-in:** an emailed link, for `@student.monash.edu` and `@monash.edu` addresses only. The technician role comes from the `TECHNICIAN_EMAILS` setting. On first sign-in the user confirms their name, which technicians see on every job.
- **Demo mode** (staging and branch sites) adds demo sign-in buttons, sample files and simulated printers, so anyone can try every flow without hardware.

| Who | Channels | Messages |
| --- | --- | --- |
| Lab technician | Telegram and/or email (each technician chooses), plus the website | New request with Approve and Reject buttons (always on). Optional alerts: prints to start by hand, finished, failed, low filament, printer problems |
| Student | Email, plus the website | Approved, not approved, removed from the queue, your turn (slot offered), printing, ready to collect, waiting at the lab, failed |

On Telegram, a request's message is edited in place as the print moves on (approved, started, collected...). Email can't be edited, so technicians who use email get a new email for each of those status changes. That can be switched off on its own.

## 9. Plate preview

Every print shows **a picture of the plate** wherever it appears: the upload screen, the student's list, the approval queue, the printer cards, Telegram messages (sent as a photo with the buttons underneath) and emails (embedded inline, so it shows even when remote images are blocked). Everyone can tell at a glance what is being printed, and at collection, which part is theirs.

Bambu Studio puts the render in the sliced `.3mf` as `Metadata/plate_<n>.png`, where `<n>` is the sliced plate. A file without one gets a placeholder. Previews are private to the owner and technicians.

## 10. Pre-print check

Rules catch the obvious things: a print over 6 hours or 150 g, part of the model outside the plate, more than one filament (the lab's A1s have no AMS), sliced for a printer model the lab doesn't have, no spool of that material or colour with enough left, or a file without its sliced G-code. When the ILMU API key is set, ILMU's model reads the same facts and writes the advice. It's written twice: as advice addressed to the student, and as notes for the technician deciding whether to approve. The rule check shows straight away, and ILMU's version replaces it a few seconds later. The upload never waits for it, and the check only gives advice. It never blocks a print, and if ILMU fails, the rules stand.

## 11. Limitations

- **Automatic mode** has run a real print on one Bambu Lab A1 (7 Dec 2026), using an earlier version of the bridge with two fixes made on the day. The current bridge has its own form of those fixes but hasn't been on the printer yet. It hasn't been tried on an A1 mini or with an AMS, and the printer protocol comes from community documentation, not from Bambu (see [bridge/README.md](../bridge/README.md#printer-protocol)).
- **Emails** use AgentMail's free plan: 100 a day, with an AgentMail footer. Staging and live share the same AgentMail and ILMU keys. Branch sites have neither, so there emails are only logged and the check uses rules only.
- **Sign-in** is limited to Monash addresses in code (`app/src/worker/auth.ts`).
- **Tests** cover the API, scheduler, file parsing, emails, Telegram and the bridge (against a fake printer). The React screens are checked by hand.
