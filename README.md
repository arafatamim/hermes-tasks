# hermes-tasks

A **Tasks** page for [Hermes Agent](https://hermes-agent.nousresearch.com), for both the **desktop
app** and the **web app**. It's modeled after the Tasks view in Claude Duet and built on Hermes'
Kanban board. It shows what needs you, what's running and what's scheduled. It also lets your
scheduled jobs **suggest** work without starting any of it.

![The Tasks page: suggested tasks, a task waiting for review, and a scheduled task's details](docs/screenshot.png)

## What it does

- **One list for long-running work.** Tasks are grouped into Suggested, Needs you, Stopped, Working,
  Scheduled and Resolved. Tabs: **All**, **Scheduled**, **Suggested**.
- **Task details:** the latest update, checklist steps, files, the task brief, and a follow-up box.
  Actions are Mark done, Not done, Archive and Delete. **Open original chat** appears when the task
  came from a chat.
- **Add a task** from the page. It's queued for the default profile and told to finish in
  *Ready for you*, so it never marks itself done.
- **You hear when a task settles.** You get a toast with an **Open** button, plus a system
  notification when Hermes isn't the active window. In the web app, click **Turn on notifications**
  on the page once to allow them in your browser. Unopened results show a dot, a "new" count on
  their section, and a counter in the status bar.
- **Suggested tasks.** Any agent session, typically a cron job like a morning brief, can file
  suggestions with the `tasks_add_suggestion` tool. A suggestion is only a proposal. **Start** turns it
  into a real task, and the worker re-checks every cited source before doing anything. **Dismiss**
  blocks that source item for 14 days. These limits are enforced by the tool, not by prompts:
  - at most 3 suggestions per run
  - a suggestion waits at most 5 days
  - no duplicate of something already waiting or already started
- **Thread write-back (optional).** If you keep a JSONL file of open threads, a task started from a
  thread's suggestion appends one dated result line to that thread when it settles. Your next job
  then builds on the result instead of raising it again.

## Requirements

- Hermes Agent with Kanban (`hermes kanban init`)
- The Hermes desktop app, or the web app (`webapp.enabled: true`). Both load the page from the same
  `<HERMES_HOME>/desktop-plugins/` folder, so one install covers both.

## Install

```sh
hermes plugins install arafatamim/hermes-tasks --enable
```

Then send `/restart` to restart the gateway. The page is copied into place the next time either app
looks for plugins: **Rescan** in Capabilities → Plugins, an app restart, or a web app reload. It
appears in the sidebar as **Tasks**. Update
with `hermes plugins update tasks`; remove with `hermes plugins remove tasks`.

It's one package with two halves:

| Part | Role |
|---|---|
| `plugin.yaml`, `__init__.py`, `suggestions.py`, `writeback.py` | Agent half: the two suggestion tools, and the write-back on each dispatcher tick. |
| `dashboard/plugin_api.py` | Re-mounts the Kanban REST API under `/api/plugins/tasks` and serves suggestions. Desktop plugins can only call their own `/api/plugins/<id>` routes. |
| `desktop/plugin.js` | UI half, used by both apps: the page, the status bar counter and the alerts. |

To work on it, link a checkout instead: `ln -s ~/src/hermes-tasks ~/.hermes/plugins/tasks`.

## Settings

`<HERMES_HOME>/tasks/settings.json`. Every key is optional.

```json
{ "owner": "Sam", "threads_file": "~/.hermes/threads.jsonl" }
```

Create it by hand; the plugin only reads it.

- `owner` is the name used in task bodies ("Requested by Sam") and on your comments.
  Default: "the user".
- `threads_file` is the file for write-back. Default: `<HERMES_HOME>/threads.jsonl`. Each line is a
  JSON object with an `id` and a `context` list; other fields are left alone. If the file doesn't
  exist, write-back does nothing.

## Using suggestions from a cron job

Add something like this to a job's prompt:

> Call `tasks_suggestion_context`, then file 0–3 suggestions with `tasks_add_suggestion` for work
> Hermes could do for me. Give each a stable `source.ref`, such as a thread id, an email thread id or an
> issue URL, so dismissals and dedupe work. Don't mention them in your message.

Agents get both tools wherever the `tasks` toolset is enabled. They can't create real tasks.

## Hearing back in chat

To have tasks created from a chat report back to that chat, turn on Hermes' built-in option:

```sh
hermes config set kanban.auto_subscribe_on_create true
```

## Limits

- Alerts only fire while the desktop app or a web app tab is open. Changes that happen while it's closed show up as
  "new" markers instead.
- A task can be scheduled for later from the CLI (`hermes kanban schedule <id> --until <ISO time>`)
  or by a worker. The page shows scheduled tasks but has no time picker yet.
- The page uses the host's own components and CSS variables, so major app redesigns may need
  updates.
- Not affiliated with Anthropic; Claude Duet is only the design reference.

## Tests

```sh
cd tests && pytest
```

## License

MIT
