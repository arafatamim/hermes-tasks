"""Tasks plugin.

- Dashboard backend for the Tasks desktop page (see dashboard/plugin_api.py).
- Agent tools for suggested tasks (see suggestions.py): scheduled runs file suggestions;
  only the owner's Start click on the Tasks page turns one into a real Kanban task.
"""
from __future__ import annotations

import json

from . import suggestions

_FACT = {
    "type": "object",
    "properties": {
        "fact": {"type": "string", "description": "One concrete fact supporting the suggestion."},
        "source": {"type": "string", "description": "Where this fact came from: URL, file path, or app item (e.g. 'Gmail: Rahim, 12 Dec, \"Invoice 42\"')."},
    },
    "required": ["fact", "source"],
}

ADD_SCHEMA = {
    "name": "tasks_add_suggestion",
    "description": (
        "File a SUGGESTED task on the user's Tasks page. This never creates a real task: they press Start "
        "to turn it into one, or dismisses it. Call tasks_suggestion_context first. At most 3 per run, "
        "strongest first. Refused if the source item is already waiting, already became a task, or was "
        "dismissed in the last 14 days. Suggestions expire after 5 days. Include no steps; the plan is "
        "made when they start it."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "title": {"type": "string", "description": "Short imperative task title, under 90 characters."},
            "why_now": {"type": "string", "description": "One line: why this is worth doing now."},
            "plan": {"type": "string", "description": "What the task will do when they press Start, 1-3 sentences. Outcome, not steps."},
            "facts": {"type": "array", "items": _FACT, "minItems": 1, "maxItems": 5,
                      "description": "A few facts, each with where it came from."},
            "source": {
                "type": "object",
                "description": "The single item this suggestion came from.",
                "properties": {
                    "kind": {"type": "string", "enum": list(suggestions.SOURCE_KINDS)},
                    "ref": {"type": "string", "description": "Stable id of the item: thread id, Gmail message/thread id, event id, issue URL, memory id, file path."},
                    "label": {"type": "string", "description": "Human-readable name of the item."},
                    "url": {"type": "string", "description": "Link to the item, if it has one."},
                },
                "required": ["kind", "ref", "label"],
            },
        },
        "required": ["title", "why_now", "plan", "facts", "source"],
    },
}

CONTEXT_SCHEMA = {
    "name": "tasks_suggestion_context",
    "description": (
        "Before filing suggested tasks: returns open Kanban tasks, suggestions already waiting, source "
        "items blocked by a dismissal, and how many suggestions this run may still file. Skip any "
        "candidate an open task or waiting suggestion already covers."
    ),
    "parameters": {"type": "object", "properties": {}},
}


def _run_id() -> str:
    try:
        from gateway.session_context import get_session_env
        return get_session_env("HERMES_SESSION_ID", "")
    except Exception:
        return ""


def _open_tasks() -> list[dict]:
    from hermes_cli import kanban_db
    from hermes_cli.kanban_db_connect import connect
    conn = connect()
    try:
        return [{"id": t.id, "title": t.title, "status": t.status}
                for t in kanban_db.list_tasks(conn) if t.status not in ("done", "archived")]
    finally:
        conn.close()


def _task_lookup(task_id: str):
    from hermes_cli import kanban_db
    from hermes_cli.kanban_db_connect import connect
    conn = connect()
    try:
        task = kanban_db.get_task(conn, task_id)
        return task.status if task else None
    finally:
        conn.close()


def _add(args, **_kw) -> str:
    try:
        record = suggestions.add(args or {}, _run_id(), task_lookup=_task_lookup)
    except ValueError as exc:
        return json.dumps({"ok": False, "refused": str(exc)})
    return json.dumps({"ok": True, "id": record["id"], "rank": record["rank"],
                       "expires": f"in 5 days unless {suggestions.owner()} starts or dismisses it"})


def _context(_args, **_kw) -> str:
    try:
        tasks = _open_tasks()
    except Exception as exc:  # the board being unreachable must not hide the rest
        tasks = [{"error": f"could not read the task board: {exc}"}]
    return json.dumps(suggestions.context(_run_id(), tasks))


def register(ctx) -> None:
    from . import writeback
    ctx.register_hook("on_kanban_dispatch_tick", writeback.on_tick)
    ctx.register_tool(name="tasks_add_suggestion", toolset="tasks", schema=ADD_SCHEMA, handler=_add,
                      description=ADD_SCHEMA["description"], emoji="💡")
    ctx.register_tool(name="tasks_suggestion_context", toolset="tasks", schema=CONTEXT_SCHEMA,
                      handler=_context, description=CONTEXT_SCHEMA["description"], emoji="💡")
