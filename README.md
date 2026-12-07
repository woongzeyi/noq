# NoQ

A print queue for a 3D printer hub's shared printers. Students upload a sliced file, a lab technician approves it with one tap, and the job goes to the right free printer. The app tracks filament as it goes, so nobody has to keep a spreadsheet.

- **Try the demo:** https://staging-noq.gweetah.workers.dev. Press **Demo** (bottom right) and sign in as a student or a lab technician. The printers are simulated and run 60× faster, so a print finishes in minutes.
- **The 3D Printer Hub's site:** https://noq.gweetah.workers.dev. Sign-in is for Monash email addresses.

![A student checking a print before sending it for approval](docs/images/student-check.png)

## Why

At our 3D Printer Hub, many students share a few Bambu Lab A1 and A1 mini printers. Before this app:

- **Nobody managed the queue.** Students turned up and hoped a printer was free.
- **Filament lived in a spreadsheet.** After every print, someone had to subtract the grams it used from that printer's spool. One forgotten entry left the record wrong for good. Fixing it meant opening each print file to look up how much filament it used.
- **The lab technician is busy.** Any minute the process asks of them has to be worth it.

NoQ keeps the technician's part to one decision: approve or reject, which they can do from a Telegram message or an email. The app handles dispatch, keeps filament up to date and tells students when to collect.

## How to use it

### For students

1. **Sign in** with your Monash email (`@student.monash.edu` or `@monash.edu`). You get a sign-in link by email. The first time, confirm your name.
2. **Slice your model in Bambu Studio** for the lab's printer (A1 or A1 mini). Then use *File → Export → Export plate sliced file*. You get a `.gcode.3mf`.
3. **New print:** drop the file in. You see a picture of the plate, the print time, the filament it needs, and a **pre-print check** with any problems worth knowing about, such as a very long print or a colour that's out of stock. Add a note for the technician if you like, then **Send for approval**.
4. **Wait for your turn.** You get an email when the print is approved, starts and finishes, with the technician's comment if they left one. **My prints** shows where you are in the queue, why a print is waiting (for example "no green PLA in stock"), and when each printer should be free.
5. **Collect it.** When it says *Ready to collect*, fetch your print and press **Collected**. The next print can't start until the plate is clear. If a technician has already taken it off the plate, you get an email saying it's waiting for you at the lab.

If a print fails, press **Print again** to put it back in the queue without a second approval. You can withdraw a print any time before it starts.

![A finished print waiting to be collected](docs/images/student-ready.png)

### For lab technicians

1. **Approve or reject.** New requests arrive on the **Approvals** page and, depending on your settings, by Telegram, by email or both. The Telegram message has the plate picture and **Approve** and **Reject** buttons; the email has the plate picture and a button that opens the request. Each request shows the pre-print check's notes, written for you. Add a comment for the student if you like (or tap a quick one such as *Needs supports* or *Please add a brim*); it goes with Approve or Reject. You can download the file too.

   ![The Approvals page, with the pre-print check's notes on each request](docs/images/tech-approvals.png)

2. **That's it, unless you want to step in.** The app gives each approved print to the free printer that has the right model, material, colour and enough filament. Among those, it picks the one used least this week. The **Queue** is first come, first served. You can move a print up (and undo it) or remove one with a reason, and the student is emailed.
3. **Printers:** add printers, load spools onto them (or add a new spool and load it in one go: pick the filament from a list, the spool size and how much is left), and choose how prints start:
   - **Automatic:** the app sends the print to the printer through a small program on a lab laptop (the bridge, see [bridge/README.md](bridge/README.md)).
   - **Technician prints:** you get a "Please start this print" message, start it yourself, and tap **I've started it**.
   - **Students print:** the student gets a time slot to start it themselves in the lab.
   - **Simulated:** a fake printer, for demos.

   One switch at the top of the page sets every printer, and each printer can still be set on its own.

   ![The Printers page: what each printer is doing, its spool and its use this week](docs/images/tech-printers.png)

4. **Filament** updates itself. A finished print subtracts its grams, and a failed one subtracts in proportion to how far it got. You get an alert when a spool runs low. If you weigh a spool, you can **Correct** it. If a finished print sits uncollected, **Email student** sends the reminder again.
5. **Usage** shows print time per printer and filament per student, plus every print. **Export CSV** gives you the spreadsheet you used to keep by hand.

   ![The Usage page](docs/images/tech-usage.png)

6. **Settings:** link Telegram, get alerts by email, or both. Choose which alerts you want (new requests always arrive) and set queue limits per student and opening hours. You can also turn the AI pre-print check on or off and decide whether "Print again" needs a new approval.

### What the app tells people

| Who | How | When |
| --- | --- | --- |
| Students | Email, with the plate picture | Approved, not approved, removed from the queue, your turn (Students print mode), printing, ready to collect, waiting at the lab, failed |
| Technicians | Telegram, email or both | New requests, prints to start by hand, finished and failed prints, low filament, printer problems, and (by email) status changes |

## In use at the 3D Printer Hub

On 7 December 2026 we ran the app at the 3D Printer Hub on a real Bambu Lab A1 in **Automatic** mode. When the technician approved a print, the bridge sent it straight to the printer.

We asked the lab technician how it compares with before:

> "The most troublesome part was making sure all the printers were okay and tracking all the filament in the spreadsheet. Students would come looking for me when I wasn't around, and it was hard for them to find me."
>
> "In total, it took me 2 or maybe 3 hours a day. With this app, it takes about 15 to 30 minutes. I don't need a spreadsheet to track my filament, because it's already tracked inside the app."
>
> "I will recommend this kind of app to other technical officers. It has really, really helped us a lot."
>
> — Lab technician at the 3D Printer Hub

## Under the hood

A Cloudflare Worker (TypeScript, D1, R2) serves a React app and the API. A Python bridge on a lab laptop talks to the printers over the local network and only ever connects out to the app. The AI pre-print check uses [ILMU](https://ilmu.ai). Emails go through AgentMail, and technicians get their alerts by Telegram, by email or both.

- [docs/DESIGN.md](docs/DESIGN.md): how it works: print modes, scheduling rules, filament tracking, the job lifecycle.
- [docs/DEVELOPING.md](docs/DEVELOPING.md): run it locally, tests, where the code is.
- [docs/DEPLOYING.md](docs/DEPLOYING.md): sites, configuration, secrets, Telegram, setting up a 3D printer hub.
- [bridge/README.md](bridge/README.md): automatic printing on Bambu Lab printers.

Originally developed for the **ILMUcode: Jom Bina Hackathon 2026** by Woong Ze Yi, Iun Cia Lhek, Jing Wen Wee and Joelton Lai.
