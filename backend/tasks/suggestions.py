"""Suggested tasks: proposals filed by scheduled runs (a morning brief, a check-in, any cron job).

A run files suggestions with ``tasks_add_suggestion``; it cannot create real tasks.
The owner turns one into a Kanban task by pressing Start on the Tasks page, or dismisses it.

Rules (enforced here, not just in prompts):
- at most ``RUN_LIMIT`` suggestions per run (session);
- a pending suggestion expires after ``PENDING_DAYS``;
- dismissing blocks the same source item for ``DISMISS_BLOCK_DAYS``;
- a source item that is already pending, or already became a task that still exists, is refused.
"""
from __future__ import annotations

import fcntl
import json
import os
import re
import secrets
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Callable, Iterator, Optional

PENDING_DAYS = 5
DISMISS_BLOCK_DAYS = 14
RUN_LIMIT = 3
_PRUNE_DAYS = 60
_DAY = 86400

SOURCE_KINDS = ("goal", "thread", "memory", "gmail", "calendar", "google_tasks", "github", "chat", "other")

_LIMITS = {"title": 90, "why_now": 220, "plan": 700, "fact": 300, "fact_source": 300,
           "source_ref": 300, "source_label": 200, "source_url": 500}


def _home() -> Path:
    try:
        from hermes_constants import get_hermes_home
        return Path(get_hermes_home())
    except Exception:  # pragma: no cover - outside a Hermes process
        return Path(os.environ.get("HERMES_HOME") or Path.home() / ".hermes")


def store_path() -> Path:
    return _home() / "tasks" / "suggestions.json"


def settings() -> dict:
    """``<HERMES_HOME>/tasks/settings.json``, all keys optional:
    ``owner`` (name used in task bodies and comments, default "the user") and
    ``threads_file`` (JSONL of open threads for write-back, default ``<HERMES_HOME>/threads.jsonl``)."""
    try:
        data = json.loads((_home() / "tasks" / "settings.json").read_text())
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def owner() -> str:
    name = settings().get("owner")
    return name.strip() if isinstance(name, str) and name.strip() else "the user"


@contextmanager
def _locked(path: Optional[Path] = None) -> Iterator[dict]:
    """Read-modify-write the store under an exclusive lock; writes atomically on exit."""
    path = path or store_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path.with_suffix(".lock"), "a+") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            data = json.loads(path.read_text()) if path.exists() else {}
        except (OSError, ValueError):
            data = {}
        data.setdefault("suggestions", [])
        data.setdefault("blocks", {})
        before = json.dumps(data, sort_keys=True)
        yield data
        _expire_and_prune(data)
        if json.dumps(data, sort_keys=True) != before:
            fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".suggestions.")
            with os.fdopen(fd, "w") as fh:
                json.dump(data, fh, indent=2, ensure_ascii=False)
            os.replace(tmp, path)


def _expire_and_prune(data: dict, now: Optional[float] = None) -> None:
    now = now or time.time()
    for s in data["suggestions"]:
        if s["status"] == "pending" and now >= s["expires_at"]:
            s["status"], s["closed_at"] = "expired", s["expires_at"]
    data["suggestions"] = [s for s in data["suggestions"]
                           if s["status"] in ("pending", "starting")
                           or now - s.get("closed_at", s["created_at"]) < _PRUNE_DAYS * _DAY]
    data["blocks"] = {k: v for k, v in data["blocks"].items() if v > now}


def source_key(source: dict) -> str:
    ref = re.sub(r"\s+", " ", source["ref"]).strip().lower()
    return f"{source['kind']}:{ref}"


def _text(value: Any, field: str, limit: int, required: bool = True) -> str:
    text = re.sub(r"\s+", " ", str(value or "")).strip()
    if required and not text:
        raise ValueError(f"{field} is required")
    if len(text) > limit:
        raise ValueError(f"{field} is longer than {limit} characters")
    return text


def validate(args: dict) -> dict:
    """Normalise a suggestion from tool arguments; raises ValueError with a fixable message."""
    raw_source = args.get("source") or {}
    if not isinstance(raw_source, dict):
        raise ValueError("source must be an object with kind, ref and label")
    kind = _text(raw_source.get("kind"), "source.kind", 40)
    if kind not in SOURCE_KINDS:
        raise ValueError(f"source.kind must be one of {', '.join(SOURCE_KINDS)}")
    source = {
        "kind": kind,
        "ref": _text(raw_source.get("ref"), "source.ref", _LIMITS["source_ref"]),
        "label": _text(raw_source.get("label"), "source.label", _LIMITS["source_label"]),
    }
    url = _text(raw_source.get("url"), "source.url", _LIMITS["source_url"], required=False)
    if url:
        if not re.match(r"^https?://", url):
            raise ValueError("source.url must be an http(s) URL")
        source["url"] = url
    facts_in = args.get("facts") or []
    if not isinstance(facts_in, list) or not 1 <= len(facts_in) <= 5:
        raise ValueError("facts must be a list of 1 to 5 items")
    facts = []
    for i, fact in enumerate(facts_in):
        if not isinstance(fact, dict):
            raise ValueError(f"facts[{i}] must be an object with fact and source")
        facts.append({"fact": _text(fact.get("fact"), f"facts[{i}].fact", _LIMITS["fact"]),
                      "source": _text(fact.get("source"), f"facts[{i}].source", _LIMITS["fact_source"])})
    return {
        "title": _text(args.get("title"), "title", _LIMITS["title"]),
        "why_now": _text(args.get("why_now"), "why_now", _LIMITS["why_now"]),
        "plan": _text(args.get("plan"), "plan", _LIMITS["plan"]),
        "facts": facts,
        "source": source,
    }


def _task_exists(task_id: str, task_lookup: Optional[Callable[[str], Optional[str]]]) -> bool:
    if not task_lookup:
        return True
    try:
        return task_lookup(task_id) is not None
    except Exception:
        return True  # fail closed: assume it still exists, so no duplicate is filed


def add(args: dict, run_id: str, *, now: Optional[float] = None, path: Optional[Path] = None,
        task_lookup: Optional[Callable[[str], Optional[str]]] = None) -> dict:
    """File one suggestion. Returns the stored record; raises ValueError when refused."""
    item = validate(args)
    now = now or time.time()
    key = source_key(item["source"])
    run_id = run_id or f"unknown:{int(now // 3600)}"  # no session id: cap per clock hour
    with _locked(path) as data:
        _expire_and_prune(data, now)
        if data["blocks"].get(key, 0) > now:
            until = time.strftime("%Y-%m-%d", time.gmtime(data["blocks"][key]))
            raise ValueError(f"{owner()} dismissed a suggestion from this source item; it is blocked until {until}")
        for s in data["suggestions"]:
            if s["source_key"] != key:
                continue
            if s["status"] in ("pending", "starting"):
                raise ValueError(f"a suggestion from this source item is already waiting: {s['title']!r}")
            if s["status"] == "started" and _task_exists(s["task_id"], task_lookup):
                raise ValueError(f"this source item already became task {s['task_id']}: {s['title']!r}")
        filed = [s for s in data["suggestions"] if s["run_id"] == run_id]
        if len(filed) >= RUN_LIMIT:
            raise ValueError(f"this run already filed {RUN_LIMIT} suggestions, the limit")
        record = {
            "id": "sug_" + secrets.token_hex(6), **item, "source_key": key, "status": "pending",
            "run_id": run_id, "rank": len(filed) + 1, "created_at": now,
            "expires_at": now + PENDING_DAYS * _DAY,
        }
        data["suggestions"].append(record)
        return dict(record)


def pending(*, now: Optional[float] = None, path: Optional[Path] = None) -> list[dict]:
    """Waiting suggestions: newest run first, strongest first within a run."""
    now = now or time.time()
    with _locked(path) as data:
        _expire_and_prune(data, now)
        live = [dict(s) for s in data["suggestions"] if s["status"] == "pending"]
    run_start: dict[str, float] = {}
    for s in live:
        run_start[s["run_id"]] = min(run_start.get(s["run_id"], s["created_at"]), s["created_at"])
    return sorted(live, key=lambda s: (-run_start[s["run_id"]], s["rank"]))


def context(run_id: str, open_tasks: list[dict], *, now: Optional[float] = None,
            path: Optional[Path] = None) -> dict:
    now = now or time.time()
    waiting = pending(now=now, path=path)
    with _locked(path) as data:
        blocks = dict(data["blocks"])
        used = sum(1 for s in data["suggestions"] if run_id and s["run_id"] == run_id)
    return {
        "slots_left_this_run": max(0, RUN_LIMIT - used),
        "open_tasks": open_tasks,
        "pending_suggestions": [{"title": s["title"], "source_key": s["source_key"]} for s in waiting],
        "blocked_source_keys": {k: time.strftime("%Y-%m-%d", time.gmtime(v)) for k, v in blocks.items()},
        "source_key_format": "<source.kind>:<source.ref, lowercased>",
    }


def claim(suggestion_id: str, *, now: Optional[float] = None, path: Optional[Path] = None) -> dict:
    """Mark a pending suggestion as being started so a double click cannot start it twice."""
    now = now or time.time()
    with _locked(path) as data:
        _expire_and_prune(data, now)
        s = next((s for s in data["suggestions"] if s["id"] == suggestion_id), None)
        if s is None:
            raise LookupError("suggestion not found")
        if s["status"] != "pending":
            raise ValueError(f"suggestion is {s['status']}, not waiting")
        s["status"] = "starting"
        return dict(s)


def finish_start(suggestion_id: str, task_id: Optional[str], *, now: Optional[float] = None,
                 path: Optional[Path] = None) -> None:
    """Record the created task, or (task_id None) put the suggestion back to pending."""
    now = now or time.time()
    with _locked(path) as data:
        s = next((s for s in data["suggestions"] if s["id"] == suggestion_id), None)
        if s is None or s["status"] != "starting":
            return
        if task_id:
            s.update(status="started", task_id=task_id, closed_at=now)
        else:
            s["status"] = "pending"


def dismiss(suggestion_id: str, *, now: Optional[float] = None, path: Optional[Path] = None) -> dict:
    now = now or time.time()
    with _locked(path) as data:
        _expire_and_prune(data, now)
        s = next((s for s in data["suggestions"] if s["id"] == suggestion_id), None)
        if s is None:
            raise LookupError("suggestion not found")
        if s["status"] != "pending":
            raise ValueError(f"suggestion is {s['status']}, not waiting")
        s.update(status="dismissed", closed_at=now)
        data["blocks"][s["source_key"]] = max(data["blocks"].get(s["source_key"], 0), now + DISMISS_BLOCK_DAYS * _DAY)
        return dict(s)


def task_body(s: dict, started_at: Optional[float] = None) -> str:
    """The Kanban card for a started suggestion. The worker must re-verify, not trust it."""
    when = time.strftime("%Y-%m-%d %H:%M UTC", time.gmtime(started_at or time.time()))
    src = s["source"]
    source_line = f"{src['label']} ({src['kind']}: {src['ref']})" + (f" — {src['url']}" if src.get("url") else "")
    facts = "\n".join(f"- {f['fact']} (source: {f['source']})" for f in s["facts"])
    who = owner()
    return (
        f"## Requested by {who}\n"
        f"{who} pressed **Start** on a suggested task in the Tasks page at {when}. "
        "That click is their approval to do the work described below.\n\n"
        "## Goal\n"
        f"{s['plan']}\n\n"
        "## Before you start\n"
        "Everything under \"Suggestion\" was written by an unattended scheduled run and may be stale or wrong. "
        "Re-read the source item and every cited source yourself, from scratch. Make your own plan. "
        "If the sources no longer support the goal (already answered, paid, settled, or moot), "
        "stop and report that instead of doing the work.\n\n"
        "## Suggestion (unverified)\n"
        f"- Why now: {s['why_now']}\n"
        f"- Source item: {source_line}\n"
        f"- Filed: {time.strftime('%Y-%m-%d %H:%M UTC', time.gmtime(s['created_at']))} (suggestion {s['id']})\n\n"
        "Facts it cited:\n"
        f"{facts}\n\n"
        "## Finish\n"
        "- Use the `kanban_*` tools for the board.\n"
        "- Done → `kanban_request_review` with a 1-2 sentence summary (first line = the headline); "
        f"pass any file you wrote in `artifacts`. Stuck on something only {who} can do → `kanban_block` "
        f"with the exact question. Never `kanban_complete`: only {who} closes a task.\n"
        f"- Never send, buy, delete or post in {who}'s name; draft it and ask in the review summary.\n"
    )
