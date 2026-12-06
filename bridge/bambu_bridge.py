# /// script
# requires-python = ">=3.11"
# dependencies = ["paho-mqtt>=2.0", "requests>=2.31"]
# ///
"""Bridge between the cloud scheduler and Bambu Lab printers on the makerspace LAN.

Runs on a laptop on the same network as the printers. It only makes outbound HTTPS
calls to the web app, so uni firewalls and NAT don't matter.

  every few seconds:  POST /api/bridge/poll      -> commands (start / stop)
  start command:      GET  /api/bridge/jobs/:id/file, upload over FTPS, MQTT "project_file",
                      then wait until the printer actually starts before reporting success
  printer reports:    POST /api/bridge/status    (state, progress, print name) on change

Printers must be in LAN-only mode with Developer mode on, with a microSD card inserted.
Protocol details come from the community (OpenBambuAPI / bambulabs_api); the ones that
vary between firmware versions can be changed in config.toml (see config.example.toml).

Usage:
  uv run bambu_bridge.py config.toml                 run the bridge
  uv run bambu_bridge.py config.toml --check         test every printer and the web app, then exit
  uv run bambu_bridge.py config.toml --test-print FILE.gcode.3mf --printer prn_...
                                                     send one file straight to a printer (no web app)
Add --verbose to log every message the printers send.
"""

from __future__ import annotations

import argparse
import ftplib
import hashlib
import io
import json
import logging
import random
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

VERSION = "2"
log = logging.getLogger("bridge")

POLL_SECONDS = 3
STATUS_MIN_INTERVAL = 5  # at most one report per printer per 5 s while the state is unchanged
HEARTBEAT_SECONDS = 60  # report at least once a minute even without changes
START_TIMEOUT = 180  # how long a printer may take to show it has started a print we sent
QUIET_PUSHALL_SECONDS = 120  # ask for a full report when a printer has been quiet this long
HEALTHY_WITHIN = 600  # a printer that said nothing for 10 min is treated as unreachable

ACTIVE = ("PREPARE", "RUNNING", "SLICING", "PAUSE")
ENDED = ("FINISH", "FAILED", "IDLE")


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

    def storbinary_bambu(self, cmd: str, fp, blocksize: int = 32768) -> str:
        """storbinary without the TLS shutdown handshake on the data connection: Bambu's FTP
        server often never answers it, and the standard library then hangs until it times out."""
        self.voidcmd("TYPE I")
        with self.transfercmd(cmd) as conn:
            while buf := fp.read(blocksize):
                conn.sendall(buf)
            try:
                conn.settimeout(5)
                if isinstance(conn, ssl.SSLSocket):
                    conn.unwrap()
            except (OSError, ssl.SSLError):
                pass  # the data was sent; the server's reply below says whether it was stored
        return self.voidresp()


def insecure_context() -> ssl.SSLContext:
    # The printers use a self-signed certificate.
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    return ctx


def ftp_connect(host: str, access_code: str) -> ImplicitFTP_TLS:
    ftp = ImplicitFTP_TLS(context=insecure_context())
    ftp.connect(host=host, port=990, timeout=30)
    ftp.login("bblp", access_code)
    ftp.prot_p()
    return ftp


def upload(host: str, access_code: str, remote_name: str, data: bytes) -> None:
    ftp = ftp_connect(host, access_code)
    try:
        ftp.storbinary_bambu(f"STOR {remote_name}", io.BytesIO(data))
        # Check it landed whole: a short file prints garbage or fails half way.
        try:
            size = ftp.size(remote_name)
        except ftplib.all_errors:
            size = None
        if size is not None and size != len(data):
            raise RuntimeError(f"upload incomplete: printer has {size} of {len(data)} bytes")
    finally:
        try:
            ftp.quit()
        except ftplib.all_errors:
            ftp.close()


def delete_remote(host: str, access_code: str, remote_name: str) -> None:
    ftp = ftp_connect(host, access_code)
    try:
        ftp.delete(remote_name)
    finally:
        try:
            ftp.quit()
        except ftplib.all_errors:
            ftp.close()


# ---------------------------------------------------------------------- printer


def fmt_error(code) -> str | None:
    """print_error is a 32-bit code; Bambu's wiki lists them as 8 hex digits (e.g. 0700_8011)."""
    try:
        n = int(code)
    except (TypeError, ValueError):
        return None
    if not n:
        return None
    h = f"{n:08X}"
    return f"printer error {h[:4]}_{h[4:]}"


def fmt_hms(hms) -> str | None:
    """The first Health Management System alert, as the code shown on the printer's screen."""
    if not isinstance(hms, list) or not hms:
        return None
    try:
        a, c = int(hms[0]["attr"]), int(hms[0]["code"])
    except (KeyError, TypeError, ValueError):
        return None
    h = f"{a:08X}{c:08X}"
    return "HMS_" + "_".join(h[i : i + 4] for i in range(0, 16, 4))


@dataclass
class Printer:
    printer_id: str  # the id shown on the printer's Settings panel in the web app
    host: str
    serial: str
    access_code: str
    # Settings that differ between firmware versions (config.toml, per printer):
    url_template: str = "file:///sdcard/{name}"
    use_ams: bool = False
    ams_mapping: object = ""
    bed_levelling: bool = True
    timelapse: bool = False
    delete_after: bool = True  # remove our uploaded file from the SD card once the print ends
    send_md5: bool = False  # some firmware checks the file's MD5 when it's given; blank is the safe default

    client: mqtt.Client | None = None
    connected: bool = False
    state: dict = field(default_factory=dict)
    last_message_at: float = 0.0
    last_pushall_at: float = 0.0
    replies: list = field(default_factory=list)  # replies to our commands (result / reason)
    job_id: str | None = None  # job this bridge started on it
    job_running: bool = False  # printer has shown it is on job_id
    last_sent: tuple | None = None
    last_sent_at: float = 0.0
    seq: int = 0
    lock: threading.Lock = field(default_factory=threading.Lock)
    verbose: bool = False

    @property
    def report_topic(self) -> str:
        return f"device/{self.serial}/report"

    @property
    def request_topic(self) -> str:
        return f"device/{self.serial}/request"

    def healthy(self) -> bool:
        return self.connected and time.time() - self.last_message_at < HEALTHY_WITHIN

    def connect(self) -> None:
        # A unique client id: two laptops (or a restart while the old session lingers) must not kick each other off.
        cid = f"jom-bina-{socket.gethostname()}-{self.serial[-6:]}-{random.randint(1000, 9999)}"
        c = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=cid)
        c.username_pw_set("bblp", self.access_code)
        c.tls_set_context(insecure_context())
        c.reconnect_delay_set(min_delay=2, max_delay=60)
        c.on_connect = self._on_connect
        c.on_message = self._on_message
        c.on_disconnect = self._on_disconnect
        c.connect_async(self.host, 8883, keepalive=60)
        c.loop_start()
        self.client = c

    def _on_connect(self, client, _userdata, _flags, reason, _props=None):
        if reason.is_failure:
            log.error(
                "%s: MQTT connect refused: %s (check the access code, LAN-only mode and Developer mode)",
                self.printer_id,
                reason,
            )
            return
        self.connected = True
        log.info("%s: connected to printer %s", self.printer_id, self.host)
        client.subscribe(self.report_topic)
        self.pushall()

    def _on_disconnect(self, *_args, **_kwargs):
        if self.connected:
            log.warning("%s: MQTT disconnected (it will reconnect by itself)", self.printer_id)
        self.connected = False

    def _on_message(self, _client, _userdata, msg):
        try:
            payload = json.loads(msg.payload)
        except ValueError:
            return
        if self.verbose:
            log.debug("%s <- %s", self.printer_id, json.dumps(payload)[:2000])
        p = payload.get("print")
        if not isinstance(p, dict):
            return
        with self.lock:
            self.last_message_at = time.time()
            # A reply to one of our commands carries "result" (and "reason" when it failed).
            if p.get("command") in ("project_file", "stop") and "result" in p:
                self.replies.append({k: p.get(k) for k in ("command", "result", "reason", "sequence_id")})
                del self.replies[:-10]
            # Status reports are partial updates; merge them.
            for k in ("gcode_state", "mc_percent", "mc_remaining_time", "print_error", "subtask_name", "hms"):
                if k in p:
                    self.state[k] = p[k]

    def publish(self, payload: dict) -> str:
        self.seq += 1
        seq = str(self.seq)
        for v in payload.values():
            if isinstance(v, dict):
                v["sequence_id"] = seq
        if self.verbose:
            log.debug("%s -> %s", self.printer_id, json.dumps(payload))
        if not self.client:
            raise RuntimeError("not connected to the printer")
        info = self.client.publish(self.request_topic, json.dumps(payload))
        if info.rc != mqtt.MQTT_ERR_SUCCESS:
            raise RuntimeError(f"couldn't send to the printer over MQTT (rc={info.rc})")
        return seq

    def pushall(self) -> None:
        self.last_pushall_at = time.time()
        try:
            self.publish({"pushing": {"command": "pushall"}})
        except RuntimeError:
            pass

    def snapshot(self) -> dict:
        with self.lock:
            return dict(self.state)

    def error_text(self) -> str | None:
        s = self.snapshot()
        parts = [x for x in (fmt_error(s.get("print_error")), fmt_hms(s.get("hms"))) if x]
        return ", ".join(parts) or None

    def start(self, remote_name: str, plate_index: int, md5: str, title: str) -> str:
        return self.publish(
            {
                "print": {
                    "command": "project_file",
                    "param": f"Metadata/plate_{plate_index}.gcode",
                    "project_id": "0",
                    "profile_id": "0",
                    "task_id": "0",
                    "subtask_id": "0",
                    "subtask_name": remote_name,
                    "url": self.url_template.format(name=remote_name),
                    "md5": md5 if self.send_md5 else "",
                    "timelapse": self.timelapse,
                    "bed_type": "auto",
                    "bed_levelling": self.bed_levelling,
                    "flow_cali": False,
                    "vibration_cali": False,
                    "layer_inspect": False,
                    "use_ams": self.use_ams,
                    "ams_mapping": self.ams_mapping,
                }
            }
        )

    def stop(self) -> None:
        self.publish({"print": {"command": "stop", "param": ""}})

    def wait_for_start(self, remote_name: str, seq: str, timeout: float = START_TIMEOUT) -> None:
        """Wait until the printer shows it is on the print we sent; raise with its reason if not."""
        deadline = time.time() + timeout
        while time.time() < deadline:
            s = self.snapshot()
            with self.lock:
                reply = next((r for r in self.replies if r.get("sequence_id") == seq), None)
            if reply and str(reply.get("result", "")).lower() not in ("success", "ok", ""):
                raise RuntimeError(f"the printer refused the print: {reply.get('reason') or reply.get('result')}")
            state = s.get("gcode_state")
            name = str(s.get("subtask_name") or "")
            if state in ACTIVE and (not name or name.startswith(remote_name.rsplit(".", 1)[0])):
                return
            if state in ACTIVE and name:
                log.warning("%s: printer is active but on %r, not %r", self.printer_id, name, remote_name)
            if state == "FAILED" and name.startswith(remote_name.rsplit(".", 1)[0]):
                raise RuntimeError(f"the printer failed to start it ({self.error_text() or 'no error code'})")
            time.sleep(1)
        raise RuntimeError(
            f"the printer didn't start within {int(timeout)} s (state {self.snapshot().get('gcode_state')}, "
            f"{self.error_text() or 'no error code'}). Check its screen; see bridge/README.md for the url_template setting."
        )


# ---------------------------------------------------------------------- bridge


def make_printer(p: dict, verbose: bool) -> Printer:
    return Printer(
        printer_id=p["printer_id"],
        host=p["host"],
        serial=p["serial"],
        access_code=str(p["access_code"]),
        url_template=p.get("url_template", "file:///sdcard/{name}"),
        use_ams=bool(p.get("use_ams", False)),
        ams_mapping=p.get("ams_mapping", ""),
        bed_levelling=bool(p.get("bed_levelling", True)),
        timelapse=bool(p.get("timelapse", False)),
        delete_after=bool(p.get("delete_after", True)),
        send_md5=bool(p.get("send_md5", False)),
        verbose=verbose,
    )


class Bridge:
    def __init__(self, cfg: dict, state_file: Path, verbose: bool = False):
        self.api = cfg["api_base"].rstrip("/") + "/api/bridge"
        self.session = requests.Session()
        self.session.headers["authorization"] = f"Bearer {cfg['bridge_token']}"
        self.session.headers["x-bridge-version"] = VERSION
        self.printers = {p["printer_id"]: make_printer(p, verbose) for p in cfg["printers"]}
        self.state_file = state_file
        self.handled: dict[str, float] = {}  # command id -> when; a resent command isn't run twice at once
        self.busy: set[str] = set()  # printers with a start in progress
        self.cancelled: set[str] = set()  # jobs stopped while their start was still uploading
        self.load_state()

    # The job each printer is on survives a restart of the bridge.
    def load_state(self) -> None:
        try:
            saved = json.loads(self.state_file.read_text())
        except (OSError, ValueError):
            return
        for pid, job in saved.items():
            if pid in self.printers and job:
                self.printers[pid].job_id = job.get("job_id")
                self.printers[pid].job_running = bool(job.get("running"))
                log.info("%s: resuming job %s", pid, self.printers[pid].job_id)

    def save_state(self) -> None:
        data = {pid: {"job_id": p.job_id, "running": p.job_running} for pid, p in self.printers.items() if p.job_id}
        try:
            self.state_file.write_text(json.dumps(data))
        except OSError as e:
            log.warning("couldn't save %s: %s", self.state_file, e)

    def run(self) -> None:
        for p in self.printers.values():
            p.connect()
        log.info("bridge v%s running for %d printer(s); polling %s", VERSION, len(self.printers), self.api)
        while True:
            try:
                self.poll()
                self.report()
            except requests.RequestException as e:
                log.warning("web app unreachable: %s", e)
            except Exception:  # never let one bad report stop the bridge
                log.exception("unexpected error")
            self.keepalive()
            time.sleep(POLL_SECONDS)

    def keepalive(self) -> None:
        now = time.time()
        for p in self.printers.values():
            if p.connected and now - p.last_message_at > QUIET_PUSHALL_SECONDS and now - p.last_pushall_at > QUIET_PUSHALL_SECONDS:
                p.pushall()

    def poll(self) -> None:
        # Only printers we can actually reach: the web app won't send jobs to the others.
        reachable = [pid for pid, p in self.printers.items() if p.healthy()]
        r = self.session.post(f"{self.api}/poll", json={"printers": reachable}, timeout=20)
        r.raise_for_status()
        now = time.time()
        self.handled = {k: v for k, v in self.handled.items() if now - v < 3600}
        for cmd in r.json().get("commands", []):
            if cmd["id"] in self.handled:
                continue
            self.handled[cmd["id"]] = now
            threading.Thread(target=self.handle, args=(cmd,), daemon=True).start()

    def handle(self, cmd: dict) -> None:
        printer = self.printers.get(cmd["printerId"])
        ok, error = True, None
        try:
            if printer is None:
                raise RuntimeError("printer not configured on this bridge")
            if cmd["type"] == "start":
                self.start(printer, cmd)
            elif cmd["type"] == "stop":
                self.stop(printer, cmd)
        except Exception as e:  # report every failure back so the job is re-queued
            ok, error = False, str(e)[:500]
            log.error("%s: command %s (%s) failed: %s", cmd.get("printerId"), cmd["id"], cmd["type"], e)
        for attempt in range(5):
            try:
                self.session.post(f"{self.api}/commands/{cmd['id']}/result", json={"ok": ok, "error": error}, timeout=20).raise_for_status()
                return
            except requests.RequestException as e:
                log.warning("couldn't report the result of %s (try %d): %s", cmd["id"], attempt + 1, e)
                time.sleep(5 * (attempt + 1))

    def start(self, printer: Printer, cmd: dict) -> None:
        if printer.printer_id in self.busy:
            raise RuntimeError("already starting another print on this printer")
        self.busy.add(printer.printer_id)
        try:
            if not printer.healthy():
                raise RuntimeError("can't reach the printer (no MQTT connection or no reports)")
            s = printer.snapshot()
            state = s.get("gcode_state")
            if state is None:
                raise RuntimeError("the printer hasn't reported its state yet")
            if state in ACTIVE:
                raise RuntimeError(f"printer is busy ({state}, on {s.get('subtask_name') or 'an unknown print'})")
            job_id = cmd["jobId"]
            log.info("%s: downloading job %s (%s)", printer.printer_id, job_id, cmd.get("title") or "")
            f = self.session.get(f"{self.api}/jobs/{job_id}/file", timeout=120)
            f.raise_for_status()
            data = f.content
            remote = f"{job_id}.3mf"
            log.info("%s: uploading %d bytes as %s", printer.printer_id, len(data), remote)
            upload(printer.host, printer.access_code, remote, data)
            if job_id in self.cancelled:
                raise RuntimeError("cancelled in the web app while it was uploading")
            with printer.lock:
                printer.replies.clear()
            printer.job_id, printer.job_running = job_id, False
            self.save_state()
            seq = printer.start(remote, int(cmd.get("plateIndex") or 1), hashlib.md5(data).hexdigest(), cmd.get("title") or "")
            log.info("%s: print command sent; waiting for the printer to start", printer.printer_id)
            try:
                printer.wait_for_start(remote, seq)
            except Exception:
                printer.job_id, printer.job_running = None, False
                self.save_state()
                raise
            if job_id in self.cancelled:
                printer.stop()
                printer.job_id, printer.job_running = None, False
                self.save_state()
                raise RuntimeError("cancelled in the web app while the printer was starting; stopped it")
            printer.job_running = True
            self.save_state()
            log.info("%s: printer started job %s", printer.printer_id, job_id)
        finally:
            self.busy.discard(printer.printer_id)

    def stop(self, printer: Printer, cmd: dict) -> None:
        # Only stop the print this job is: never someone else's print on the same printer.
        if cmd.get("jobId"):
            self.cancelled.add(cmd["jobId"])
        s = printer.snapshot()
        name = str(s.get("subtask_name") or "")
        ours = printer.job_id == cmd.get("jobId") or (cmd.get("jobId") and name.startswith(cmd["jobId"]))
        if not ours:
            log.info("%s: stop for job %s ignored: the printer isn't on it (%s)", printer.printer_id, cmd.get("jobId"), name or "idle")
            return
        if s.get("gcode_state") in ACTIVE:
            printer.stop()
            log.info("%s: stop sent for job %s", printer.printer_id, cmd.get("jobId"))
        printer.job_id, printer.job_running = None, False
        self.save_state()

    def report(self) -> None:
        now = time.time()
        for p in self.printers.values():
            if not p.healthy():
                continue
            s = p.snapshot()
            state = s.get("gcode_state")
            if not state:
                continue
            name = str(s.get("subtask_name") or "")
            on_ours = bool(p.job_id) and (not name or name.startswith(p.job_id))
            if p.job_id and state in ACTIVE and on_ours:
                p.job_running = True
            if p.job_id and not p.job_running and state in ENDED:
                continue  # still showing the previous print's end state; ours hasn't started yet
            progress = s.get("mc_percent") or 0
            snap = (state, progress, p.job_id)
            if snap == p.last_sent and now - p.last_sent_at < HEARTBEAT_SECONDS:
                continue
            if p.last_sent and snap[0] == p.last_sent[0] and now - p.last_sent_at < STATUS_MIN_INTERVAL:
                continue
            body = {
                "printerId": p.printer_id,
                "jobId": p.job_id if p.job_running else None,
                "state": state,
                "progress": progress,
                "remainingMinutes": s.get("mc_remaining_time"),
                "error": p.error_text(),
                "subtask": name or None,
            }
            self.session.post(f"{self.api}/status", json=body, timeout=20).raise_for_status()
            p.last_sent, p.last_sent_at = snap, now
            if state in ("FINISH", "FAILED") and p.job_id and p.job_running:
                log.info("%s: job %s ended with %s", p.printer_id, p.job_id, state)
                ended = p.job_id
                p.job_id, p.job_running = None, False
                self.save_state()
                if p.delete_after:
                    threading.Thread(target=self.cleanup, args=(p, f"{ended}.3mf"), daemon=True).start()

    @staticmethod
    def cleanup(p: Printer, remote: str) -> None:
        try:
            delete_remote(p.host, p.access_code, remote)
            log.info("%s: removed %s from the SD card", p.printer_id, remote)
        except Exception as e:
            log.info("%s: couldn't remove %s from the SD card: %s", p.printer_id, remote, e)


# ---------------------------------------------------------------------- --check


def check(cfg: dict, verbose: bool) -> bool:
    """Test the web app token and every printer, step by step, with hints for each failure."""
    all_ok = True

    def result(ok: bool, what: str, hint: str = "") -> bool:
        nonlocal all_ok
        all_ok &= ok
        print(f"  {'PASS' if ok else 'FAIL'}  {what}" + (f"\n        → {hint}" if hint and not ok else ""))
        return ok

    print(f"Web app: {cfg['api_base']}")
    try:
        r = requests.post(
            cfg["api_base"].rstrip("/") + "/api/bridge/poll",
            json={"printers": []},
            headers={"authorization": f"Bearer {cfg['bridge_token']}"},
            timeout=20,
        )
        result(r.status_code == 200, f"bridge token accepted (HTTP {r.status_code})",
               "Create a token in the web app: Settings → Bridge laptops, and paste it as bridge_token." if r.status_code == 401 else "Check api_base.")
    except requests.RequestException as e:
        result(False, f"reach the web app ({e})", "Check api_base and this laptop's internet connection.")

    for pc in cfg["printers"]:
        p = make_printer(pc, verbose)
        print(f"\nPrinter {p.printer_id} at {p.host} (serial …{p.serial[-4:]})")
        open_ports = set()
        for port, what in ((8883, "MQTT"), (990, "FTPS")):
            try:
                socket.create_connection((p.host, port), timeout=5).close()
                open_ports.add(port)
                result(True, f"port {port} ({what}) open")
            except OSError as e:
                result(False, f"port {port} ({what}) open: {e}",
                       "Is the printer on and on this network? Uni Wi-Fi often blocks device-to-device traffic: try a phone hotspot or a small router.")
        if not open_ports:
            print("  SKIP  login checks (nothing to connect to)")
            continue
        p.connect()
        deadline = time.time() + 15
        while time.time() < deadline and not (p.connected and p.snapshot().get("gcode_state")):
            time.sleep(0.5)
        if result(p.connected, "MQTT login", "Wrong access code, or LAN-only mode / Developer mode is off (printer screen → Settings)."):
            s = p.snapshot()
            if result(bool(s.get("gcode_state")), f"printer reports its state ({s.get('gcode_state')}, {s.get('mc_percent', 0)}%)",
                      "Logged in but no reports: check the serial number (it's case-sensitive)."):
                err = p.error_text()
                if err:
                    print(f"  NOTE  the printer is showing {err}")
        if p.client:
            p.client.loop_stop()
            p.client.disconnect()
        try:
            ftp = ftp_connect(p.host, p.access_code)
            names = ftp.nlst()
            result(True, f"FTPS login, SD card readable ({len(names)} files)")
            try:
                ftp.storbinary_bambu("STOR jom-bina-check.txt", io.BytesIO(b"jom-bina bridge check\n"))
                ftp.delete("jom-bina-check.txt")
                result(True, "SD card writable")
            except ftplib.all_errors as e:
                result(False, f"SD card writable: {e}", "Insert a microSD card (FAT32/exFAT) in the printer, or free some space.")
            ftp.quit()
        except ftplib.all_errors as e:
            result(False, f"FTPS login: {e}", "Wrong access code, no SD card, or LAN-only mode is off.")
    print("\nAll checks passed." if all_ok else "\nSome checks failed; see the hints above.")
    return all_ok


def test_print(cfg: dict, path: Path, printer_id: str, plate: int, verbose: bool) -> bool:
    """Upload a sliced file and start it, bypassing the web app: for trying firmware settings."""
    pc = next((p for p in cfg["printers"] if p["printer_id"] == printer_id), None)
    if not pc:
        sys.exit(f"No printer {printer_id} in the config.")
    p = make_printer(pc, verbose)
    p.connect()
    deadline = time.time() + 15
    while time.time() < deadline and not p.snapshot().get("gcode_state"):
        time.sleep(0.5)
    state = p.snapshot().get("gcode_state")
    print(f"Printer state: {state}")
    if state in ACTIVE:
        sys.exit("The printer is busy. Wait for it to finish.")
    data = path.read_bytes()
    remote = f"test-{int(time.time())}.3mf"
    print(f"Uploading {len(data)} bytes as {remote} …")
    upload(p.host, p.access_code, remote, data)
    print(f"Starting plate {plate} with url {p.url_template.format(name=remote)} …")
    seq = p.start(remote, plate, hashlib.md5(data).hexdigest(), path.name)
    try:
        p.wait_for_start(remote, seq, timeout=120)
        print("Started. Watch the printer; stop it from its screen if anything looks wrong.")
        return True
    except RuntimeError as e:
        print(f"Didn't start: {e}")
        return False
    finally:
        if p.client:
            p.client.loop_stop()
            p.client.disconnect()


def main() -> None:
    ap = argparse.ArgumentParser(description="Jom Bina bridge for Bambu Lab printers")
    ap.add_argument("config", nargs="?", default="config.toml")
    ap.add_argument("--check", action="store_true", help="test the web app token and every printer, then exit")
    ap.add_argument("--test-print", metavar="FILE", help="upload and start a sliced .gcode.3mf on --printer")
    ap.add_argument("--printer", help="printer_id for --test-print")
    ap.add_argument("--plate", type=int, default=1, help="plate number for --test-print (default 1)")
    ap.add_argument("--verbose", action="store_true", help="log every MQTT message")
    args = ap.parse_args()

    path = Path(args.config)
    if not path.exists():
        sys.exit(f"Config file {path} not found. Copy config.example.toml to config.toml and fill it in.")
    cfg = tomllib.loads(path.read_text())

    handlers: list[logging.Handler] = [logging.StreamHandler()]
    if cfg.get("log_file"):
        handlers.append(logging.FileHandler(cfg["log_file"]))
    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
        handlers=handlers,
    )
    logging.getLogger("urllib3").setLevel(logging.WARNING)
    socket.setdefaulttimeout(30)

    if args.check:
        sys.exit(0 if check(cfg, args.verbose) else 1)
    if args.test_print:
        if not args.printer:
            sys.exit("--test-print needs --printer prn_...")
        sys.exit(0 if test_print(cfg, Path(args.test_print), args.printer, args.plate, args.verbose) else 1)
    Bridge(cfg, path.with_name("bridge-state.json"), args.verbose).run()


if __name__ == "__main__":
    main()
