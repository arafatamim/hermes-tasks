"""Write a settled task's result back into the open thread its suggestion came from (optional).

When a task started from a suggestion with ``source.kind == "thread"`` reaches review, blocked or
done, one line goes into that thread's ``context`` in the threads file, so whatever job reads it
next builds on the result instead of re-raising it. Each (task, status) is written once.

The threads file is JSONL, one object per line with an ``id`` and a ``context`` list (other fields
are kept as-is). Path: ``threads_file`` in settings.json, default ``<HERMES_HOME>/threads.jsonl``.
If the file doesn't exist, this does nothing.

Runs on every Kanban dispatcher tick (gateway process). ``request_review`` fires no lifecycle hook,
so polling is the only way to catch "Ready for you". Read-only on the board.
"""
from __future__ import annotations

import fcntl
import json
import logging
import os
import tempfile
import time
from pathlib import Path
from typing import Callable, Optional

from . import suggestions

logger = logging.getLogger(__name__)

SETTLED = {"review": "ready for review", "blocked": "stuck, needs {owner}", "done": "resolved"}
_SUMMARY_CHARS = 280


def threads_path() -> Path:
    custom = suggestions.settings().get("threads_file")
    if isinstance(custom, str) and custom.strip():
        return Path(custom).expanduser()
    return suggestions._home() / "threads.jsonl"


def _one_line(text: str) -> str:
    line = " ".join((text or "").split())
    return line if len(line) <= _SUMMARY_CHARS else line[: _SUMMARY_CHARS - 1].rstrip() + "…"


def _append_context(thread_id: str, line: str, path: Optional[Path] = None) -> bool:
    """Append ``line`` to the thread's context; atomic rewrite. False if the thread is gone."""
    path = path or threads_path()
    if not path.exists():
        return False
    with open(path.with_suffix(".jsonl.lock"), "a+") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        rows, found = [], False
        for raw in path.read_text().splitlines():
            if not raw.strip():
                continue
            row = json.loads(raw)
            if row.get("id") == thread_id:
                found = True
                ctx = row.get("context")
                ctx = ctx if isinstance(ctx, list) else ([ctx] if ctx else [])
                if line not in ctx:
                    ctx.append(line)
                row["context"] = ctx
            rows.append(row)
        if not found:
            return False
        fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".threads.")
        with os.fdopen(fd, "w") as fh:
            fh.write("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows))
        os.replace(tmp, path)
        return True


def sync(lookup: Callable[[str], Optional[tuple[str, Optional[str]]]], *,
         now: Optional[float] = None, threads: Optional[Path] = None, store: Optional[Path] = None) -> list[str]:
    """Write back every newly settled suggestion task. ``lookup(task_id) -> (status, summary) | None``.
    Returns the lines written."""
    now = now or time.time()
    written: list[str] = []
    with suggestions._locked(store) as data:
        for s in data["suggestions"]:
            if s.get("status") != "started" or s.get("source", {}).get("kind") != "thread" or not s.get("task_id"):
                continue
            got = lookup(s["task_id"])
            if not got:
                continue
            status, summary = got
            if status not in SETTLED or s.get("written_back") == status:
                continue
            day = time.strftime("%Y-%m-%d", time.localtime(now))
            line = f"{day}: task {s['task_id']} (\"{s['title']}\") {SETTLED[status].format(owner=suggestions.owner())}"
            if summary:
                line += f": {_one_line(summary)}"
            try:
                ok = _append_context(s["source"]["ref"], line, threads)
            except (OSError, ValueError) as exc:
                logger.warning("tasks writeback: %s -> %s failed: %s", s["task_id"], s["source"]["ref"], exc)
                continue
            s["written_back"] = status  # also set when the thread is gone, so we don't retry forever
            if ok:
                written.append(line)
    return written


def board_lookup(task_id: str) -> Optional[tuple[str, Optional[str]]]:
    from hermes_cli import kanban_db
    from hermes_cli.kanban_db_connect import connect
    conn = connect()
    try:
        task = kanban_db.get_task(conn, task_id)
        if not task:
            return None
        return task.status, (task.result or kanban_db.latest_summary(conn, task_id))
    finally:
        conn.close()


def on_tick(**kw) -> None:
    """``on_kanban_dispatch_tick`` observer. Never raises."""
    if kw.get("dry_run"):
        return
    try:
        for line in sync(board_lookup):
            logger.info("tasks writeback: %s", line)
    except Exception as exc:  # pragma: no cover - observers must not break dispatch
        logger.warning("tasks writeback tick failed: %s", exc)
