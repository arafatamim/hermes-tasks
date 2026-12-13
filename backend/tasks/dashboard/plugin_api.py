"""Tasks plugin backend.

Desktop plugins can only reach their own `/api/plugins/<id>` namespace, so the
Tasks page (desktop-plugins/tasks/plugin.js) gets the Kanban API
under `/api/plugins/tasks/*` by loading the bundled module under a private
name and including its `router` (same handlers, same DB, same auth).

It also serves suggested tasks (../suggestions.py): list, Start, Dismiss.
Start is the only path from a suggestion to a real task, and it is a click by the owner.
"""
from __future__ import annotations

import importlib.util
import sys
import time
from pathlib import Path

import hermes_cli
from fastapi import APIRouter, HTTPException, Request


def _load(name: str, path: Path, *, cache: bool):
    if cache and name in sys.modules:
        return sys.modules[name]
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:  # pragma: no cover - install layout changed
        raise ImportError(f"tasks plugin: module not found at {path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


# The bundled Kanban API keeps process state, so it is loaded once. suggestions.py keeps
# its state on disk, so it is reloaded with this module.
_kanban = _load(
    "_hermes_tasks_plugin_kanban_api",
    Path(hermes_cli.__file__).resolve().parent.parent / "plugins" / "kanban" / "dashboard" / "plugin_api.py",
    cache=True,
)
_suggestions = _load("_hermes_tasks_plugin_suggestions",
                     Path(__file__).resolve().parent.parent / "suggestions.py", cache=False)

router = APIRouter()


@router.get("/settings")
def get_settings():
    """What the page needs to know: the owner's name, for task bodies and comment authorship."""
    return {"owner": _suggestions.owner()}


@router.get("/suggestions")
def list_suggestions():
    return {"suggestions": _suggestions.pending()}


@router.post("/suggestions/{suggestion_id}/start")
def start_suggestion(suggestion_id: str, request: Request):
    try:
        s = _suggestions.claim(suggestion_id)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    task_id = None
    try:
        created = _kanban.create_task(
            _kanban.CreateTaskBody(title=s["title"], body=_suggestions.task_body(s, time.time()), assignee="default"),
            request, board=None,
        )
        task_id = (created.get("task") or {}).get("id")
        if not task_id:
            raise HTTPException(status_code=500, detail="the board did not return the new task")
        return {**created, "suggestion_id": suggestion_id}
    finally:
        _suggestions.finish_start(suggestion_id, task_id)


@router.post("/suggestions/{suggestion_id}/dismiss")
def dismiss_suggestion(suggestion_id: str):
    try:
        s = _suggestions.dismiss(suggestion_id)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    return {"dismissed": True, "id": s["id"], "blocked_days": _suggestions.DISMISS_BLOCK_DAYS}


router.include_router(_kanban.router)
