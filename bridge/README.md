# Bridge agent

Sends approved jobs to Bambu Lab printers on the makerspace network and reports their progress back to the web app. Only needed for printers in **Automatic** mode.

It runs on any laptop (or a Raspberry Pi) on the same network as the printers. It only makes outbound HTTPS requests to the web app, so the uni firewall doesn't need any changes.

## Before you start (needs the lab technician)

On each printer's screen:
1. Turn on **LAN-only mode** and **Developer mode** (Settings → Network / General, depending on firmware). Newer firmware refuses third-party control without Developer mode.
2. Note the **IP address**, **serial number** and **access code**.

If the uni Wi-Fi isolates devices from each other (the laptop can't `ping` the printer), put the laptop and the printer on a phone hotspot or a small router instead.

## Run

```sh
cd bridge
cp config.example.toml config.toml   # fill it in; config.toml is git-ignored
uv run bambu_bridge.py config.toml
```

`uv` installs the two dependencies (`paho-mqtt`, `requests`) in its own cache. Without uv: `pip install paho-mqtt requests` in a virtualenv, then `python bambu_bridge.py config.toml`.

- `bridge_token`: web app → **Settings → Bridge laptops → Create bridge token**.
- `printer_id`: web app → **Printers → (printer) → Settings**.

Leave it running. Its log shows each job being downloaded, uploaded and started. If the bridge stops checking in for 2 minutes, the web app stops sending jobs to its printers and shows a warning on the printer card.

## What it does

1. Polls `POST /api/bridge/poll` every 3 s for commands.
2. **start**: downloads the `.3mf`, uploads it to the printer over implicit FTPS (port 990, user `bblp`), then publishes a `project_file` command on MQTT (port 8883, topic `device/<serial>/request`) to print `Metadata/plate_<n>.gcode`.
3. Reads `device/<serial>/report` and posts the state (`PREPARE`, `RUNNING`, `FINISH`, `FAILED`) and `mc_percent` to `POST /api/bridge/status`. The web app turns that into Printing / Ready to collect / Failed, deducts the filament, and emails the student.
4. **stop**: publishes a `stop` command.

If a start fails (printer busy, upload error), the job goes back in the queue and the printer is taken out of rotation until the technician puts it back.

## To verify on the real A1 (not tested on hardware yet)

These details come from community documentation (OpenBambuAPI, `bambulabs_api`), not from Bambu:
- The `url` format for the print command: `file:///sdcard/<name>` (some firmware wants `ftp://<name>`).
- Whether the A1 needs `use_ams: false` and an empty `ams_mapping` when it has no AMS (it should).
- That FTPS uploads land where the print command looks for them (the root of the SD card).
- The names of the files inside a real sliced export (`Metadata/slice_info.config`, `Metadata/plate_1.png`, `Metadata/plate_1.gcode`).

Test with a small print (a calibration cube) the first time, with someone standing at the printer.
