"""Tests for the bridge logic with a fake printer and a fake web app (no network).

    uv run --with pytest --with paho-mqtt --with requests pytest -q test_bridge.py
"""

from __future__ import annotations

import threading
import time
from pathlib import Path

import pytest

import bambu_bridge as bb


class FakeResponse:
    def __init__(self, data=None, content=b""):
        self._data = data or {}
        self.content = content
        self.status_code = 200

    def json(self):
        return self._data

    def raise_for_status(self):
        pass


class FakeSession:
    """Records what the bridge sends; serves queued commands and a job file."""

    def __init__(self):
        self.headers = {}
        self.posts: list[tuple[str, dict]] = []
        self.commands: list[dict] = []

    def post(self, url, json=None, timeout=None):
        self.posts.append((url.rsplit("/api/bridge", 1)[1], json))
        if url.endswith("/poll"):
            return FakeResponse({"commands": list(self.commands)})
        return FakeResponse({"ok": True})

    def get(self, url, timeout=None):
        return FakeResponse(content=b"3mf bytes")

    def results(self):
        return [b for u, b in self.posts if u.startswith("/commands/")]

    def statuses(self):
        return [b for u, b in self.posts if u == "/status"]


class FakePrinter(bb.Printer):
    """A printer that answers like an A1: a start makes it PREPARE, then RUNNING, on that file."""

    behaviour = "starts"  # or "refuses", "ignores"

    def connect(self):
        self.connected = True
        self.last_message_at = time.time()
        self.client = object()

    def publish(self, payload):
        self.seq += 1
        seq = str(self.seq)
        cmd = payload.get("print", {})
        self.sent = getattr(self, "sent", []) + [payload]
        if cmd.get("command") == "project_file":
            if self.behaviour == "refuses":
                self.replies.append({"command": "project_file", "result": "failed", "reason": "file not found", "sequence_id": seq})
            elif self.behaviour == "starts":
                self.replies.append({"command": "project_file", "result": "success", "sequence_id": seq})
                self.state.update(gcode_state="PREPARE", subtask_name=cmd["subtask_name"], mc_percent=0)
        if cmd.get("command") == "stop":
            self.state.update(gcode_state="FAILED")
        return seq


@pytest.fixture
def bridge(tmp_path, monkeypatch):
    monkeypatch.setattr(bb, "upload", lambda *a: None)
    monkeypatch.setattr(bb, "delete_remote", lambda *a: None)
    monkeypatch.setattr(bb, "make_printer", lambda p, v: FakePrinter(p["printer_id"], p["host"], p["serial"], p["access_code"]))
    cfg = {
        "api_base": "https://app.test",
        "bridge_token": "bridge_x",
        "printers": [{"printer_id": "prn_1", "host": "10.0.0.5", "serial": "03919A000001", "access_code": "12345678"}],
    }
    b = bb.Bridge(cfg, tmp_path / "state.json")
    b.session = FakeSession()
    p = b.printers["prn_1"]
    p.connect()
    p.state.update(gcode_state="FINISH", subtask_name="old_print", mc_percent=100)
    return b


def start_cmd(job="j_abc", cid="c_1"):
    return {"id": cid, "printerId": "prn_1", "jobId": job, "type": "start", "plateIndex": 1, "title": "Cube"}


def test_start_waits_for_the_printer_then_reports_success(bridge):
    bridge.handle(start_cmd())
    assert bridge.session.results() == [{"ok": True, "error": None}]
    p = bridge.printers["prn_1"]
    assert (p.job_id, p.job_running) == ("j_abc", True)
    sent = p.sent[-1]["print"]
    assert sent["url"] == "file:///sdcard/j_abc.3mf"
    assert sent["param"] == "Metadata/plate_1.gcode"
    assert sent["md5"] == ""  # blank unless send_md5 is on


def test_a_refused_print_is_reported_with_the_printers_reason(bridge):
    FakePrinter.behaviour = "refuses"
    try:
        bridge.handle(start_cmd())
    finally:
        FakePrinter.behaviour = "starts"
    [res] = bridge.session.results()
    assert res["ok"] is False and "file not found" in res["error"]
    assert bridge.printers["prn_1"].job_id is None


def test_a_print_that_never_starts_times_out(bridge, monkeypatch):
    monkeypatch.setattr(bb, "START_TIMEOUT", 1.5)
    FakePrinter.behaviour = "ignores"
    p = bridge.printers["prn_1"]
    try:
        with pytest.raises(RuntimeError, match="didn't start"):
            p.wait_for_start("j_abc.3mf", "1", timeout=1.5)
    finally:
        FakePrinter.behaviour = "starts"


def test_a_busy_printer_refuses_a_start(bridge):
    bridge.printers["prn_1"].state.update(gcode_state="RUNNING", subtask_name="someone_else")
    bridge.handle(start_cmd())
    [res] = bridge.session.results()
    assert res["ok"] is False and "busy" in res["error"] and "someone_else" in res["error"]


def test_the_same_command_is_not_run_twice(bridge, monkeypatch):
    runs = []
    monkeypatch.setattr(bridge, "handle", lambda cmd: runs.append(cmd["id"]))
    bridge.session.commands = [start_cmd()]
    bridge.poll()
    bridge.poll()
    time.sleep(0.1)
    assert runs == ["c_1"]


def test_unreachable_printers_are_left_out_of_the_poll(bridge):
    bridge.printers["prn_1"].connected = False
    bridge.poll()
    assert bridge.session.posts[-1] == ("/poll", {"printers": []})


def test_reports_follow_our_print_and_skip_the_previous_ones_end_state(bridge):
    p = bridge.printers["prn_1"]
    p.job_id, p.job_running = "j_abc", False
    bridge.report()  # still FINISH from old_print: nothing to say about our job yet
    assert bridge.session.statuses() == []
    p.state.update(gcode_state="RUNNING", subtask_name="j_abc.3mf", mc_percent=40)
    bridge.report()
    assert bridge.session.statuses()[-1] == {
        "printerId": "prn_1",
        "jobId": "j_abc",
        "state": "RUNNING",
        "progress": 40,
        "remainingMinutes": None,
        "error": None,
        "subtask": "j_abc.3mf",
    }
    p.state.update(gcode_state="FINISH", mc_percent=100)
    p.last_sent_at = 0
    bridge.report()
    assert bridge.session.statuses()[-1]["state"] == "FINISH"
    assert bridge.session.statuses()[-1]["jobId"] == "j_abc"
    assert p.job_id is None


def test_pause_reports_carry_the_error_code(bridge):
    p = bridge.printers["prn_1"]
    p.job_id, p.job_running = "j_abc", True
    p.state.update(gcode_state="PAUSE", subtask_name="j_abc.3mf", mc_percent=12, print_error=117473297, hms=[{"attr": 117440768, "code": 131076}])
    bridge.report()
    err = bridge.session.statuses()[-1]["error"]
    assert "printer error 0700_8011" in err and "HMS_0700_0100_0002_0004" in err


def test_stop_never_touches_someone_elses_print(bridge):
    p = bridge.printers["prn_1"]
    p.state.update(gcode_state="RUNNING", subtask_name="someone_else")
    bridge.handle({"id": "c_2", "printerId": "prn_1", "jobId": "j_abc", "type": "stop"})
    assert not any(s["print"]["command"] == "stop" for s in getattr(p, "sent", []))
    p.state.update(subtask_name="j_abc.3mf")
    bridge.handle({"id": "c_3", "printerId": "prn_1", "jobId": "j_abc", "type": "stop"})
    assert p.sent[-1]["print"]["command"] == "stop"


def test_a_job_cancelled_while_uploading_is_not_started(bridge, monkeypatch):
    def slow_upload(*a):
        bridge.handle({"id": "c_9", "printerId": "prn_1", "jobId": "j_abc", "type": "stop"})

    monkeypatch.setattr(bb, "upload", slow_upload)
    bridge.handle(start_cmd())
    res = [r for r in bridge.session.results() if r["ok"] is False]
    assert res and "cancelled" in res[0]["error"]
    assert not any(s["print"]["command"] == "project_file" for s in getattr(bridge.printers["prn_1"], "sent", []))


def test_the_job_survives_a_restart(bridge, tmp_path):
    bridge.handle(start_cmd())
    again = bb.Bridge(
        {"api_base": "https://app.test", "bridge_token": "x", "printers": [{"printer_id": "prn_1", "host": "h", "serial": "s", "access_code": "1"}]},
        tmp_path / "state.json",
    )
    assert (again.printers["prn_1"].job_id, again.printers["prn_1"].job_running) == ("j_abc", True)


def test_error_formatting():
    assert bb.fmt_error(0) is None
    assert bb.fmt_error(117473297) == "printer error 0700_8011"
    assert bb.fmt_hms([]) is None
