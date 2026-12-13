"""Backend rules: suggestion lifecycle, settings, and thread write-back. No Hermes needed."""
import json
import sys
import time
from pathlib import Path

import pytest

import importlib.util  # noqa: E402

# The repo root is the plugin package; load it as `tasks` like Hermes does.
_root = Path(__file__).resolve().parents[1]
_spec = importlib.util.spec_from_file_location("tasks", _root / "__init__.py", submodule_search_locations=[str(_root)])
_pkg = importlib.util.module_from_spec(_spec)
sys.modules["tasks"] = _pkg
_spec.loader.exec_module(_pkg)

from tasks import suggestions as sg  # noqa: E402
from tasks import writeback as wb  # noqa: E402

DAY = 86400
T = time.time()  # the store prunes against the real clock on every write


def args(ref="t-1", kind="thread", title="Prep test rides"):
    return {"title": title, "why_now": "Prices are flat.", "plan": "Find dealers and write a checklist.",
            "facts": [{"fact": "Velax costs 247,000", "source": "dealer site"}],
            "source": {"kind": kind, "ref": ref, "label": "Which scooter to buy"}}


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    monkeypatch.setattr(sg, "_home", lambda: tmp_path)
    return tmp_path


def test_add_dedupes_and_caps_per_run(home):
    sg.add(args("a"), "run1", now=T + 1000)
    with pytest.raises(ValueError, match="already waiting"):
        sg.add(args("A "), "run1", now=T + 1001)  # same source key: case/space-insensitive
    sg.add(args("b"), "run1", now=T + 1002)
    sg.add(args("c"), "run1", now=T + 1003)
    with pytest.raises(ValueError, match="limit"):
        sg.add(args("d"), "run1", now=T + 1004)
    sg.add(args("d"), "run2", now=T + 1005)
    assert [s["source"]["ref"] for s in sg.pending(now=T + 1006)] == ["d", "a", "b", "c"]


def test_expiry_and_dismiss_block(home):
    s = sg.add(args("x"), "r", now=T + 0)
    assert sg.pending(now=T + 5 * DAY + 1) == []  # expired after 5 days
    s = sg.add(args("y"), "r2", now=T + 10 * DAY)
    sg.dismiss(s["id"], now=T + 10 * DAY)
    with pytest.raises(ValueError, match="dismissed"):
        sg.add(args("y"), "r3", now=T + 23 * DAY)
    sg.add(args("y"), "r4", now=T + 25 * DAY)  # block lifted after 14 days


def test_start_flow_and_task_dedupe(home):
    s = sg.add(args("z"), "r", now=T + 0)
    sg.claim(s["id"], now=T + 1)
    with pytest.raises(ValueError):
        sg.claim(s["id"], now=T + 2)  # double click
    sg.finish_start(s["id"], "t_1", now=T + 3)
    with pytest.raises(ValueError, match="already became task"):
        sg.add(args("z"), "r2", now=T + 4, task_lookup=lambda t: "running")
    sg.add(args("z"), "r3", now=T + 5, task_lookup=lambda t: None)  # task deleted: may suggest again


def test_owner_setting(home):
    s = sg.add(args("o"), "r", now=T + 0)
    assert "## Requested by the user" in sg.task_body(s, 0)
    (home / "tasks" / "settings.json").write_text(json.dumps({"owner": "Sam"}))
    body = sg.task_body(s, 0)
    assert "## Requested by Sam" in body and "only Sam closes a task" in body


def test_writeback(home):
    threads = home / "threads.jsonl"
    threads.write_text(json.dumps({"id": "t-1", "context": ["old"]}) + "\n" + json.dumps({"id": "t-2"}) + "\n")
    s = sg.add(args("t-1"), "r", now=T + 0)
    sg.claim(s["id"]); sg.finish_start(s["id"], "t_9")
    assert wb.sync(lambda t: ("running", None)) == []
    lines = wb.sync(lambda t: ("review", "Brief written.\nDetails"), now=T + 100)
    assert len(lines) == 1 and lines[0].endswith('ready for review: Brief written. Details')
    assert wb.sync(lambda t: ("review", "x")) == []  # once per status
    assert len(wb.sync(lambda t: ("blocked", "Need a phone number"))) == 1
    rows = [json.loads(l) for l in threads.read_text().splitlines()]
    assert rows[0]["context"][0] == "old" and len(rows[0]["context"]) == 3 and "stuck, needs the user" in rows[0]["context"][2]
    assert rows[1] == {"id": "t-2"}


def test_writeback_without_threads_file_is_noop(home):
    s = sg.add(args("t-1"), "r", now=T + 0)
    sg.claim(s["id"]); sg.finish_start(s["id"], "t_9")
    assert wb.sync(lambda t: ("done", "ok")) == []
    assert not (home / "threads.jsonl").exists()
