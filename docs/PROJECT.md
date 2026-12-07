# Project brief: makerspace 3D printer scheduler

Working name: `jom-bina` (the repo name). Product name still open, see [Open questions](#open-questions).

Status (6 Dec 2026): everything in section 7 is built and deployed to staging, with 90 automated tests. Telegram approval, student emails (through AgentMail) and the ILMU check have been tried for real. Not yet done: testing the bridge on a real A1, checking the parser against a real Bambu Studio export, and setting up the live site with real accounts and printers (see [TODO.md](../TODO.md)).

---

## 1. The hackathon

**ILMUcode: Jom Bina Hackathon 2026**, run by YTL AI Labs.

The official page (hackathon.ilmu.ai/competitions/2) loads its content with JavaScript, so the points below come from search snippets and other teams' public repos. They are **unverified**. Check them against the official T&Cs if anyone has a copy.

| Item | What we found |
| --- | --- |
| Brief | "Ship a working product in 1 week for someone you know." |
| Commit window | Commits must land between **1 and 7 Dec 2026** |
| Submission deadline | **8 Dec 2026, 12:00 PM MYT** |
| Judging | 9 to 14 Dec: live playtesting and review by YTL AI Labs |
| Results | Top 10 announced 15 Dec. Live-demo finals in January 2027 |
| Scoring | Working Product 40%, Creativity 20%, the remaining 40% unknown. About 70% reportedly depends on *does it work live* and *did a real person use it* |
| Proof of real use | Other teams submit screenshots and a quote from their real user |
| Tooling | ILMUcode is the main AI coding platform for build week (other teams cite T&C §9.4) |

What this means for us:
1. Judges playtest the product themselves, so it needs a **public, deployed web app** that works without our hardware.
2. **Real use by the real people at the makerspace** is worth as much as features. The demo video (interview, the person using it, their feedback) is also our proof of real use.
3. **Code freeze is the end of Mon 7 Dec.** 8 Dec morning is only for the submission form, video and README.

## 2. The problem

At the makerspace, many students share a few Bambu Lab A1 / A1 mini printers. Today:

- Nobody manages the queue. Students turn up and hope a printer is free.
- Filament is tracked in a **spreadsheet**. Every print, someone has to write down how many grams it used and subtract that from the spool for *that* printer.
- If one person forgets, the record is wrong for good. Fixing it means opening each print file to check its filament use. Jing Wen once did this by hand for Mr Khilal.
- The lab technician is busy most of the time. Every minute the system asks of them has to be worth it.

## 3. The users

Two account types. **Both are first-class users.**

| User | Who | What they need |
| --- | --- | --- |
| Lab technician (admin) | Mr Khilal, Fadhlur | Approve or reject jobs quickly, from Telegram if possible. Accurate filament stock without the spreadsheet. Printers kept busy and used evenly. **As little of their time as possible.** |
| Student | Makerspace users, e.g. Jing Wen | Submit a print, know when it's approved, when and where it prints, and when to collect it, without camping by the printer |

**Design rule: the technician's time is scarce.** Their only required action is approve or reject, and that works from a Telegram message. Everything else (dispatch, collection, filament) runs by itself or is done by the student. The technician *can* step in anywhere, but never *has to*.

## 4. Scope

**We build and demo 3D printers only, on a generic resource core.** The code models a printer as a `Resource` with capabilities, such as the loaded material, colour and grams left, and a driver. In the pitch, the same scheduler later extends to other shared equipment: render or AI-training computers, laser cutters. The extensibility is in the architecture and the pitch, not in extra demo features.

Dropped: the "advanced notepad" idea. **The scheduler is the only project.**

**Open risk:** we don't know yet whether campus will let us connect the system to the makerspace printers. That is why there are manual print modes (section 5.3). **Auto-print is built first.**

## 5. How it works

### 5.1 The flow (from the team's notes)

1. **Account:** a student or lab technician signs in with an email magic link.
2. **Drag and drop** a sliced `.3mf` file.
3. **Extract** the print time and filament use (grams, material, colour) from the file, plus a **preview image of the print on the plate**. The **AI pre-print check** adds warnings.
4. **Approval message to the technician** on the website and on **Telegram**, with Approve and Reject buttons.
5. **Print:** **automatic print**, or **manual print** (only once the file is approved). Auto-print is built first.
6. **Collection:** a "ready to collect" message goes to the owner. Only the owner (or the technician) can mark the print as collected.

### 5.2 Architecture

```
┌──────────────── Cloudflare (public) ────────────────┐
│  React frontend  ──►  Worker API (TypeScript)        │
│                        │      │      │      │        │
│                       D1     R2 AgentMail Telegram   │
│                    (SQLite)(3MF) (login, (technician │
│                                students) bot)        │
│                        │                             │
│                  ILMU API (AI pre-print check)       │
└────────────────────────┬────────────────────────────┘
                         │ HTTPS, outbound only (agent polls)
┌────────────────────────▼────────────────────────────┐
│  Bridge agent (Python) on a makerspace laptop       │
│   MQTT over TLS :8883  → status, start, stop        │
│   FTPS (implicit) :990 → upload 3MF                 │
└────────────────────────┬────────────────────────────┘
                         │ makerspace LAN
                 Bambu A1 / A1 mini
                 (LAN mode + Developer mode)
```

- **Web app:** Cloudflare Workers (TypeScript) with a React frontend, D1 for data, R2 for 3MF files, [AgentMail](https://agentmail.to) for magic links and student emails (Cloudflare's own email needs a domain and a paid plan), and a Telegram bot for the technician. **Deployed from day one** (section 8).
- **Bridge agent:** a Python process on a laptop on the makerspace network. It connects **out** to the cloud API, so uni firewalls and NAT don't matter. It takes dispatch commands, uploads the file, starts the print and reports status back. Only needed in auto mode.

### 5.3 Print modes

Each printer has a **mode**, set by the technician. All modes share the same queue, approval, filament tracking and collection. Only the "who presses start" step changes.

| Mode | Who starts the print | How status is updated | When to use it |
| --- | --- | --- | --- |
| **Auto** (`BambuLanDriver`) | The system, through the bridge agent | Live from the printer over MQTT | Campus approves connecting the printer. **Built first.** |
| **Technician manual** (`ManualDriver`) | The technician downloads the approved `.3mf` and prints it in Bambu Studio or from an SD card | The technician taps Started / Done / Failed | Not allowed to connect, but the technician prints for students |
| **Student self-print** (`ManualDriver`) | The student, in the lab, in a slot the system assigned | The student taps Started / Done / Failed | Not allowed to connect, and students are cleared to print themselves |
| **Simulated** (`SimulatedDriver`) | Nobody: a fake printer at accelerated time | Automatic | Public playtest deployment for judges |

**Student self-print slots:** after approval, the scheduler offers the student the next free printer and a start window, e.g. *"A1 #2, start between 2:00 and 2:30 pm today"*. The student accepts, goes to the lab, starts the print and taps **Started**. If they don't show up, the slot goes to the next person in the queue. On completion they're told to collect straight away.

### 5.4 Bambu LAN integration (auto mode)

**Verify all of this on a real A1 early.** It depends on campus approval and is the biggest technical risk.
- Put the printer in **LAN mode** and turn on **Developer mode**. Newer firmware blocks third-party LAN control without Developer mode.
- MQTT over TLS on port 8883, user `bblp`, password = the printer's LAN access code. The agent subscribes to `device/<serial>/report` and publishes to `device/<serial>/request`.
- Upload the sliced `.3mf` over implicit FTPS on port 990, then send a `project_file` print command over MQTT.
- Status (state, progress `mc_percent`, remaining time) comes in on the report topic and is forwarded to the API.
- Candidate library: `bambulabs_api` (Python), or raw `paho-mqtt` plus `ftplib`.

### 5.5 Job lifecycle

```
submitted ─► pending_approval ─► queued ─► (slot_offered) ─► printing ─► done ─► collected
                   │                            │                │
                   └─► rejected        no-show ─┘ back to queue  └─► failed / cancelled ─► owner may re-queue
```

1. **Submit:** the student drags in a **sliced Bambu Studio `.3mf`**. We parse `Metadata/slice_info.config` for the estimated **grams**, **print time**, filament **type and colour**, and the printer model it was sliced for. We also pull out the **plate preview image** (section 5.9). Files that aren't sliced are rejected with a "slice it in Bambu Studio first" message.
2. **AI pre-print check:** the ILMU API looks at the parsed settings and gives warnings and a short summary, e.g. very long time, material not in stock, sliced for the wrong printer, odd settings. The technician sees this next to the approval buttons so they can decide faster. It only gives advice; it never blocks.
3. **Approval:** **every job needs approval by default.** The technician gets a Telegram message (file summary, grams, time, AI notes) with **Approve** and **Reject** buttons, and the same on the website. There is no auto-approve, not even for small jobs (team decision, 7 Dec).
4. **Queue → print:** when a matching printer is free and its bed is clear, the scheduler assigns the job (section 5.6). Auto mode starts it straight away. Manual modes tell the technician or offer the student a slot.
5. **Done:** a "ready to collect" email and web notice go to the owner.
6. **Collected:** **the owner marks it collected themselves** (the technician can also do it). No other student can. In auto mode, this also confirms the **bed is clear**, which is what lets the next job start. The A1 can't clear its own bed.
7. **Failed or cancelled:** grams are deducted **in proportion to progress**, and the owner is told. The owner can re-queue with one click. Re-queued jobs skip a second approval unless the file changed.

### 5.6 Scheduling rules

- **One shared queue** for the makerspace. Students don't pick a printer.
- **Eligible printer:** free, bed clear, **right material and colour loaded**, and **enough grams** left on its spool.
- **Even use:** among eligible printers, pick the one with the **fewest print-hours over the last 7 days**. **Never let a printer sit idle** for the sake of balance. If only one printer can run a job now, it runs there. The dashboard shows a utilisation bar for each printer.
- **Order:** first in, first out, with a **per-user limit** (e.g. 1 printing + 2 queued, set by the technician). The technician *can* reorder or prioritise, but doesn't have to.
- **Opening hours:** an admin setting, default **24/7**. When set, a job is only started if it will finish before closing.

### 5.7 Filament tracking (replaces the spreadsheet)

- The technician registers **spools**: material, colour, starting grams, and which printer it's loaded on.
- **Completed** job: subtract the grams from the 3MF estimate.
- **Failed or cancelled** job: subtract `progress% × estimated grams`. In manual modes, the person who taps Failed gives a rough progress figure.
- Low-stock warning when a spool drops below a set level, and any job that won't fit on the loaded spool is held back.
- History: grams used per user, per printer and per month. This is the report the technician used to rebuild by hand.

### 5.8 Accounts and notifications

- **Login:** email magic link for both roles, only for `@student.monash.edu` and `@monash.edu` addresses. The technician role is given by email address (`TECHNICIAN_EMAILS`). On first sign-in the user confirms their name, which technicians see on every job.
- The **playtest deployment** has a "demo login" button (student or technician) so judges can start straight away.

| Who | Channels | Messages |
| --- | --- | --- |
| Lab technician | **Telegram** and/or **email** (each technician chooses) + website | New job to approve, with buttons. Ready to collect. Failures. Low filament |
| Student | **Email** + website | Approved or rejected. Slot offered (self-print). Printing. Ready to collect. Failed |

Every job-related message includes the **plate preview** (section 5.9).

### 5.9 Plate preview

Every job shows **an image of the print on the build plate**, wherever the job appears, so everyone can tell at a glance what is being printed (and, at collection, which part is theirs).

- **Source:** Bambu Studio puts render images in the sliced `.3mf` (a zip). The main one is `Metadata/plate_<n>.png`. There are also `plate_<n>_small.png` and `top_<n>.png`. `<n>` is the plate that was sliced (from `slice_info.config`). We extract it on upload and store it in R2 next to the file. *Check the exact file names against a real A1 export.*
- **Fallback:** if a file has no preview image, show a generic placeholder. We don't build our own 3D renderer for the hackathon.
- **Where it appears:**

| Place | How |
| --- | --- |
| Website, student side | Upload screen (right after drag and drop, to confirm the right file), job list, job detail, and the "ready to collect" view |
| Website, technician side | Approval queue, printer dashboard (what each printer is printing now), job history |
| Telegram (technician) | The approval message is sent as a **photo** (`sendPhoto`) with the job summary and AI notes as the caption, and the Approve and Reject buttons under it. Failure messages use the same format |
| Email (student) | The image is **embedded inline** in the email (attached with a Content-ID, not linked), so it shows even when the email app blocks remote images. If inline attachments aren't supported, use a short-lived signed link |

- **Privacy:** preview images are private to the owner and technicians. Web requests check the session. Any link used in an email expires.

## 6. Two deployments

| | Playtest (for judges) | Live demo (video and finals) |
| --- | --- | --- |
| Printer mode | Simulated | Auto if campus approves, otherwise technician-manual or student self-print |
| Login | Demo login buttons | Magic link |
| Data | Seeded sample spools, printers and jobs | Real makerspace data |
| Shown | All flows, end to end, with no hardware | The real technician and student using it |

## 7. Priorities and cut-line

**Must work by Monday (video and real use):**
1. Accounts (student and technician) with magic link and demo logins
2. Drag-and-drop 3MF and parsing of grams, time, material and the **plate preview**
3. Approval on the website and through the **Telegram** bot (photo message with buttons)
4. Shared queue: matching, even use, FIFO, per-user limit
5. **Auto mode** (bridge agent + Bambu) and the **simulated** mode for playtesting
6. Collection by the owner, and the bed-clear step
7. Spool inventory updated automatically, with a technician dashboard
8. Deployed on Cloudflare

**Next, in this order:**
9. Manual modes (technician manual, student self-print with slot offers). **Move these up if campus says no to connecting printers.**
10. Student email notifications (with the inline preview)
11. AI pre-print check (ILMU API)
12. Failure handling and re-queue
13. Opening hours, usage history and reports

## 8. Team and timeline

| Day | Who | What |
| --- | --- | --- |
| **Sat 5 Dec** | Ze Yi | First draft: repo, Cloudflare project, D1 schema, 3MF parser, queue and scheduler, simulator, basic UI. **First deployment today**, with a deploy script and README steps so anyone can redeploy. |
| **Sun 6 Dec** | Rainbow | Check and improve the features. Redeploy each change. |
| **Mon 7 Dec** | Jing Wen + Joelton | Production setup (real data, Telegram bot, printer mode depending on campus approval), the **demo video** (interview, product use, feedback) and the real-use proof. **Code freeze at 23:59.** |
| **Tue 8 Dec** (by 12:00) | All | Submit: README, demo video, real-use proof. No new code commits. |

Waiting on someone:
- **Campus approval** to connect the printers (LAN and Developer mode). This decides between auto mode and a manual mode for the demo.
- **Who is interviewed** for the video. To be decided, see Open questions.

## 9. Risks

| Risk | What we do about it |
| --- | --- |
| Campus says no to connecting printers | Use technician-manual or student self-print mode. The rest of the product is unchanged. |
| Approval comes late (e.g. Monday) | Simulated mode keeps the full flow working. Switching a printer's mode is a setting, not a code change. |
| The uni network blocks the laptop from the printer (client isolation) | Try a phone hotspot or a small router that both the laptop and the A1 join. |
| Bambu firmware changes break third-party LAN control | Check the firmware version early. Fall back to a manual mode. |
| The technician is too busy to approve quickly | One-tap Telegram approval with the AI summary. |
| Students forget to tap Started, Done or Collected (manual modes) | Reminders, and no-shows release their slot. The technician can override any status. |
| Hand-over between people (draft → Rainbow → Jing Wen + Joelton) | Deploy from day one. README with setup and deploy steps. Seed data script. |
| The 3MF estimate differs from actual use | The technician weighs a spool and corrects its grams on the Filament page. |
| Commit-window rule (1 to 7 Dec) | Freeze code at the end of 7 Dec. |

## Open questions

- **Product name:** candidates are **PrintQ** and **Giliran** (Malay for "turn" or "queue").
- **Demo video interviewee(s):** the lab technician, a student, or both. Jing Wen + Joelton decide.
- **Campus approval** for printer connection.
- **Official T&Cs:** confirm the scoring weights, the commit-window rule, the real-use proof format, and whether the ILMU API or ILMUcode must be used.
- Which printers exist exactly (how many A1 vs A1 mini) and their serials and LAN access codes. **Store the access codes and the Telegram bot token as secrets. Never commit them.**
- Default per-user limit and slot start window length. Ask the technician.
