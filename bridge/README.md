# Bridge agent

Sends approved jobs to Bambu Lab printers on the 3D Printer Hub's network and reports their progress back to the web app. Only needed for printers in **Automatic** mode.

It runs on any laptop (or a Raspberry Pi) on the same network as the printers. It only makes outbound HTTPS requests to the web app, so the uni firewall doesn't need any changes.

## Setting up

Do these in order the first time, and whenever a printer is added. Each step says what to do when it fails.

**1. On each printer's screen** (needs the lab technician)
- Insert a **microSD card** (FAT32 or exFAT). LAN printing uploads the file to it; without one nothing prints.
- Turn on **LAN-only mode**, then **Developer mode** (Settings → WLAN / General, depending on firmware). Since the 2025 firmware, without Developer mode the printer only lets third-party software watch, not start prints.
- Write down the **IP address**, **serial number** and **access code** (same screen). The access code changes whenever LAN-only mode is toggled.
- Close **Bambu Studio / Bambu Handy** on anything connected to the printer over LAN: the printer allows only a few connections at once.

**2. On the laptop**
```sh
cd bridge
cp config.example.toml config.toml     # fill it in: one [[printers]] block per printer
uv run bambu_bridge.py config.toml --check
```
`--check` tests the web app token and, for each printer: ports 8883 (MQTT) and 990 (FTPS), the printer login, its live state, and that the SD card can be written. Every FAIL comes with a hint. The usual ones:
- *ports closed*: the uni Wi-Fi blocks device-to-device traffic. Put the laptop and printers on a phone hotspot or a small router.
- *MQTT login refused*: wrong access code, or LAN-only / Developer mode is off.
- *logged in but no reports*: wrong serial number (it's case-sensitive).
- *SD card not writable*: no card, or it's full.

**3. One test print, without the web app** (someone standing at the printer)
```sh
uv run bambu_bridge.py config.toml --test-print cube.gcode.3mf --printer prn_...
```
Slice a small calibration cube for that printer in Bambu Studio and export it with **File → Export → Export plate sliced file** (the samples in `app/public/samples` are not real G-code). If it doesn't start, the error says why (the printer's reason, or its error code). The defaults worked on the 3D Printer Hub's A1 (see [Printer protocol](#printer-protocol)); if a different printer or firmware refuses, try these, one at a time, in that printer's block of `config.toml`:
1. `url_template = "ftp://{name}"`
2. `ams_mapping = [0]`
3. `send_md5 = true`

Add `--verbose` to see every message the printer sends.

**4. In the web app**
- **Settings → Bridge laptops**: create a token and put it in `config.toml`.
- Start the bridge: `uv run bambu_bridge.py config.toml`. Leave it running, and keep the laptop awake (no sleep when the lid closes).
- **Printers**: once the bridge has checked in, set the printer to **Automatic** (or use **How prints start** to switch every printer).
- Submit and approve a small print. The bridge log shows it being downloaded, uploaded and started; the print's page shows Printing with progress.
- **Settings → Telegram alerts → Printer problems** should be on: it tells you when a printer pauses, can't start a print, or its bridge laptop goes quiet mid-print.

## What it does

1. Polls `POST /api/bridge/poll` every 3 s, listing only the printers it can actually reach; the web app sends jobs only to those. Each command is handed out once (again after 10 minutes if the bridge never answered).
2. **start**: checks the printer is idle, downloads the `.3mf`, uploads it over implicit FTPS (port 990, user `bblp`) to the SD card as `<job id>.3mf`, checks the size, and publishes `project_file` on MQTT (port 8883, topic `device/<serial>/request`) for `Metadata/plate_<n>.gcode`. It then **waits until the printer shows it has started** (up to 3 minutes) before telling the web app. A refusal or a timeout puts the job back in the queue, takes the printer out of rotation, and alerts the technicians with the reason.
3. Reads `device/<serial>/report` and posts the state (`PREPARE`, `RUNNING`, `PAUSE`, `FINISH`, `FAILED`), `mc_percent`, error codes and the print's name to `POST /api/bridge/status`. The web app turns that into Printing / Ready to collect / Failed, deducts the filament, and emails the student. A pause is noted on the print and sent to the technicians.
4. **stop**: only if the printer is on that job, never someone else's print started from the screen. A job cancelled while it's still uploading is not started.
5. When a print ends, deletes its file from the SD card.
6. Remembers which job each printer is on in `bridge-state.json`, so a restart picks up where it left off.

## Tests

```sh
uv run --with pytest --with paho-mqtt --with requests pytest -q test_bridge.py
```
These use a fake printer. The real-hardware parts (MQTT over TLS, FTPS) are exercised by `--check` and `--test-print`.

## Printer protocol

The protocol comes from community documentation (OpenBambuAPI, `bambulabs_api`), not from Bambu.

On 7 Dec 2026 an approved print went from the web app to the 3D Printer Hub's Bambu Lab A1 (firmware 01.09) with the default settings; only the printer's details had to be filled in. That run used an earlier version of the bridge with two fixes made on the day: skip the TLS shutdown after an FTPS upload (the A1 never answers it, so the upload hung), and handle each command only once. This version has its own form of both (`storbinary_bambu`, and the web app hands each command out once), but hasn't been run on the printer itself yet.

Not tried yet: the A1 mini, printers with an AMS, and other firmware versions. The settings in step 3 cover the parts known to vary:
- the `url` format of the print command (`file:///sdcard/<name>`; some firmware wants `ftp://<name>`)
- `use_ams: false` with an empty `ams_mapping` on a printer without an AMS
- whether the printer reports our file name as `subtask_name` (the bridge doesn't depend on it, but uses it to recognise our print after a restart)
