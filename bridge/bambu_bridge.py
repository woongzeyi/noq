# /// script
# requires-python = ">=3.11"
# dependencies = ["paho-mqtt>=2.0", "requests>=2.31"]
# ///
"""Bridge between the cloud scheduler and Bambu Lab printers on the makerspace LAN.

Runs on a laptop on the same network as the printers. It only makes outbound HTTPS
calls to the web app, so uni firewalls and NAT don't matter.

  every few seconds:  POST /api/bridge/poll      -> commands (start / stop)
  start command:      GET  /api/bridge/jobs/:id/file, upload over FTPS, MQTT "project_file"
  printer reports:    POST /api/bridge/status    (state, progress) on change, at most every 5 s

Printers must be in LAN mode with Developer mode on (Settings on the printer screen).
Protocol details come from the community (OpenBambuAPI / bambulabs_api) and must be
checked against the real A1 firmware: see bridge/README.md.

Usage:  uv run bambu_bridge.py config.toml
"""

from __future__ import annotations

import ftplib
import json
import logging
import socket
import ssl
import sys
import threading
import time
import tomllib
from dataclasses import dataclass, field
from pathlib import Path

import paho.mqtt.client as mqtt
import requests

log = logging.getLogger("bridge")

POLL_SECONDS = 3
STATUS_MIN_INTERVAL = 5


# ---------------------------------------------------------------------- FTPS


class ImplicitFTP_TLS(ftplib.FTP_TLS):
    """Bambu printers use implicit FTPS on port 990 and require TLS session reuse
    on the data connection."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._sock = None

    @property
    def sock(self):
        return self._sock

    @sock.setter
    def sock(self, value):
        if value is not None and not isinstance(value, ssl.SSLSocket):
            value = self.context.wrap_socket(value)
        self._sock = value

    def ntransfercmd(self, cmd, rest=None):
        conn, size = ftplib.FTP.ntransfercmd(self, cmd, rest)
        if self._prot_p:
            conn = self.context.wrap_socket(conn, server_hostname=self.host, session=self.sock.session)
        return conn, size


def insecure_context() -> ssl.SSLContext:
    # The printers use a self-signed certificate.
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    return ctx


def upload(host: str, access_code: str, remote_name: str, data: bytes) -> None:
    ftp = ImplicitFTP_TLS(context=insecure_context())
    ftp.connect(host=host, port=990, timeout=30)
    ftp.login("bblp", access_code)
    ftp.prot_p()
    import io

    ftp.storbinary(f"STOR {remote_name}", io.BytesIO(data))
    ftp.quit()


# ---------------------------------------------------------------------- printer


@dataclass
class Printer:
    printer_id: str  # the id shown on the printer's Settings panel in the web app
    host: str
    serial: str
    access_code: str
    client: mqtt.Client | None = None
    state: dict = field(default_factory=dict)
    job_id: str | None = None  # job this bridge started on it
    job_running: bool = False  # printer has reported PREPARE/RUNNING for job_id
    last_sent: tuple | None = None
    last_sent_at: float = 0.0
    lock: threading.Lock = field(default_factory=threading.Lock)

    @property
    def report_topic(self) -> str:
        return f"device/{self.serial}/report"

    @property
    def request_topic(self) -> str:
        return f"device/{self.serial}/request"

    def connect(self) -> None:
        c = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=f"jom-bina-{self.serial}")
        c.username_pw_set("bblp", self.access_code)
        c.tls_set_context(insecure_context())
        c.on_connect = self._on_connect
        c.on_message = self._on_message
        c.on_disconnect = lambda *_a, **_k: log.warning("%s: MQTT disconnected", self.printer_id)
        c.connect_async(self.host, 8883, keepalive=60)
        c.loop_start()
        self.client = c

    def _on_connect(self, client, _userdata, _flags, reason, _props=None):
        if reason.is_failure:
            log.error("%s: MQTT connect failed: %s (check LAN mode, Developer mode, access code)", self.printer_id, reason)
            return
        log.info("%s: connected to printer %s", self.printer_id, self.host)
        client.subscribe(self.report_topic)
        self.publish({"pushing": {"sequence_id": "0", "command": "pushall"}})

    def _on_message(self, _client, _userdata, msg):
        try:
            payload = json.loads(msg.payload)
        except ValueError:
            return
        p = payload.get("print")
        if not isinstance(p, dict):
            return
        with self.lock:
            # Reports are partial updates; merge them.
            self.state.update({k: v for k, v in p.items() if k in ("gcode_state", "mc_percent", "mc_remaining_time", "print_error", "subtask_name")})

    def publish(self, payload: dict) -> None:
        if self.client:
            self.client.publish(self.request_topic, json.dumps(payload))

    def start(self, remote_name: str, plate_index: int) -> None:
        self.publish(
            {
                "print": {
                    "sequence_id": "0",
                    "command": "project_file",
                    "param": f"Metadata/plate_{plate_index}.gcode",
                    "project_id": "0",
                    "profile_id": "0",
                    "task_id": "0",
                    "subtask_id": "0",
                    "subtask_name": remote_name,
                    "url": f"file:///sdcard/{remote_name}",
                    "md5": "",
                    "timelapse": False,
                    "bed_type": "auto",
                    "bed_levelling": True,
                    "flow_cali": False,
                    "vibration_cali": False,
                    "layer_inspect": False,
                    "use_ams": False,
                    "ams_mapping": "",
                }
            }
        )

    def stop(self) -> None:
        self.publish({"print": {"sequence_id": "0", "command": "stop", "param": ""}})


# ---------------------------------------------------------------------- bridge


class Bridge:
    def __init__(self, cfg: dict):
        self.api = cfg["api_base"].rstrip("/") + "/api/bridge"
        self.session = requests.Session()
        self.session.headers["authorization"] = f"Bearer {cfg['bridge_token']}"
        self.printers = {
            p["printer_id"]: Printer(p["printer_id"], p["host"], p["serial"], p["access_code"]) for p in cfg["printers"]
        }

    def run(self) -> None:
        for p in self.printers.values():
            p.connect()
        log.info("bridge running for %d printer(s); polling %s", len(self.printers), self.api)
        while True:
            try:
                self.poll()
                self.report()
            except requests.RequestException as e:
                log.warning("API unreachable: %s", e)
            time.sleep(POLL_SECONDS)

    def poll(self) -> None:
        r = self.session.post(f"{self.api}/poll", json={"printers": list(self.printers)}, timeout=20)
        r.raise_for_status()
        for cmd in r.json().get("commands", []):
            threading.Thread(target=self.handle, args=(cmd,), daemon=True).start()

    def handle(self, cmd: dict) -> None:
        printer = self.printers.get(cmd["printerId"])
        ok, error = True, None
        try:
            if printer is None:
                raise RuntimeError("printer not configured on this bridge")
            if cmd["type"] == "start":
                state = printer.state.get("gcode_state")
                if state in ("RUNNING", "PREPARE", "PAUSE"):
                    raise RuntimeError(f"printer is busy ({state})")
                log.info("%s: downloading job %s", printer.printer_id, cmd["jobId"])
                f = self.session.get(f"{self.api}/jobs/{cmd['jobId']}/file", timeout=120)
                f.raise_for_status()
                remote = f"{cmd['jobId']}.3mf"
                log.info("%s: uploading %d bytes", printer.printer_id, len(f.content))
                upload(printer.host, printer.access_code, remote, f.content)
                printer.job_id = cmd["jobId"]
                printer.job_running = False
                printer.start(remote, int(cmd.get("plateIndex") or 1))
                log.info("%s: print command sent", printer.printer_id)
            elif cmd["type"] == "stop":
                printer.stop()
                printer.job_id = None
        except Exception as e:  # report every failure back so the job is re-queued
            ok, error = False, str(e)
            log.error("command %s failed: %s", cmd["id"], e)
        self.session.post(f"{self.api}/commands/{cmd['id']}/result", json={"ok": ok, "error": error}, timeout=20)

    def report(self) -> None:
        now = time.time()
        for p in self.printers.values():
            with p.lock:
                state = p.state.get("gcode_state")
                progress = p.state.get("mc_percent") or 0
                remaining = p.state.get("mc_remaining_time")
                error = p.state.get("print_error")
            if not state:
                continue
            if p.job_id and state in ("PREPARE", "RUNNING", "SLICING"):
                p.job_running = True
            if p.job_id and not p.job_running and state in ("FINISH", "FAILED", "IDLE"):
                # Still showing the previous print's end state; the new job hasn't started yet.
                continue
            snapshot = (state, progress, p.job_id)
            if snapshot == p.last_sent and now - p.last_sent_at < 60:
                continue  # heartbeat once a minute even without changes
            if snapshot[0] == (p.last_sent or (None,))[0] and now - p.last_sent_at < STATUS_MIN_INTERVAL:
                continue
            body = {
                "printerId": p.printer_id,
                "jobId": p.job_id,
                "state": state,
                "progress": progress,
                "remainingMinutes": remaining,
                "error": f"printer error {error}" if error else None,
            }
            self.session.post(f"{self.api}/status", json=body, timeout=20).raise_for_status()
            p.last_sent, p.last_sent_at = snapshot, now
            if state in ("FINISH", "FAILED", "IDLE") and p.job_id:
                log.info("%s: job %s ended with %s", p.printer_id, p.job_id, state)
                p.job_id = None
                p.job_running = False


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    path = Path(sys.argv[1] if len(sys.argv) > 1 else "config.toml")
    if not path.exists():
        sys.exit(f"Config file {path} not found. Copy config.example.toml to config.toml and fill it in.")
    cfg = tomllib.loads(path.read_text())
    socket.setdefaulttimeout(30)
    Bridge(cfg).run()


if __name__ == "__main__":
    main()
