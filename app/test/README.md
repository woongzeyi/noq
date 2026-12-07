# Tests

```sh
cd app
npm test            # all tests, a few seconds
npx vp test --run test/scheduler.test.ts    # one file
```

They run inside the Workers runtime (`@cloudflare/vitest-plugin`) against a local, throwaway D1 database and R2 bucket. Nothing touches the live site, staging or any real service:

- `vitest.config.ts` turns on demo mode and gives the test Worker **fake** keys for AgentMail, Telegram and ILMU, so those code paths run.
- `setup.ts` intercepts every request the Worker makes to the outside world, answers it with a canned response, and records it in `outbound`. A test can check what would have been sent (an email, a Telegram photo, the ILMU prompt) or swap the response with `responders` to simulate a failure. A request to any other host fails the test.

| File                     | What it covers                                                                                                                                                                                                                                   |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `threemf.test.ts`        | Reading sliced `.3mf` files: time, grams, filament, printer model, plate preview, unsliced and broken files                                                                                                                                      |
| `ai.test.ts`             | The pre-print check: rule warnings, ILMU's advice, falling back to rules when ILMU fails                                                                                                                                                         |
| `notify.test.ts`         | Student emails (AgentMail, Resend, demo addresses skipped, failures) and the technician's Telegram approval message                                                                                                                              |
| `jobs.test.ts`           | Upload → approve or reject → print → collect, privacy between students, filament deduction, usage history and CSV, low-stock alert, per-student limits (uploads, submits, retries), queue order and Undo Top, withdrawing, failures and re-queue |
| `scheduler.test.ts`      | Matching (printer model, material, colour, grams left), even use, opening hours, and all four printer modes: technician prints, students print (slots, missed slots, giving a slot back), automatic through the bridge, simulated                |
| `accounts-admin.test.ts` | Magic-link sign-in (Monash addresses only), first-sign-in name, roles, technician settings, printers, spools, demo reset, the Telegram webhook (linking, Approve and Reject buttons)                                                             |
| `limit.test.ts`          | The per-student waiting limit on every path that adds a waiting print (submit, approve, declined or missed slot, retry, failed start), the running limit, and removing prints from a student's history                                           |
| `eta.test.ts`            | Estimated start and ready times: playing the queue forward over the printers, plate-clearing waits, opening hours                                                                                                                                |
| `eta-history.test.ts`    | Learning the plate-clearing wait from the lab's history of finished prints                                                                                                                                                                       |

`helpers.ts` has an API client with its own session cookie (`login("student")`), a builder for test `.3mf` files (`make3mf`, `A1_WHITE`, `MINI_BLACK`), and shortcuts that move time on through the database (`fastForward` finishes a simulated print, `expireSlot` ends a self-print slot).

Data persists between tests in the same file, so each file resets the demo in `beforeEach`.

Not covered here: the React screens (check those by hand or in a browser), real delivery by AgentMail and Telegram, and the bridge against a real printer.
