// Tasks renders Kanban work using the Portal Routines page patterns. Modeled after Claude Duet's Tasks view.
// Runs in both the Hermes desktop app and the Hermes web app (same loader, same desktop-plugins/ folder).

import {
  Button,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EmptyState,
  Tabs,
  TabsList,
  TabsTrigger,
  Textarea,
  captureGatewayFileDownload,
  Codicon,
  host,
  ROUTES_AREA,
  SIDEBAR_NAV_AREA,
  STATUSBAR_AREAS,
  Streamdown,
  Tip,
  useMutation,
  useQuery,
  useQueryClient
} from '@hermes/plugin-sdk'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

const ID = 'tasks'
const BOARD_KEY = ['tasks-plugin', 'board']
const SUGGESTIONS_KEY = ['tasks-plugin', 'suggestions']
const taskKey = id => ['tasks-plugin', 'task', id]
const isSuggestion = id => typeof id === 'string' && id.startsWith('sug_')

let rest = null
// Owner's name for task bodies and comment authorship; from <HERMES_HOME>/tasks/settings.json via /settings.
let owner = 'the user'
const author = () => (owner === 'the user' ? 'User' : owner)
const api = (path, opts) => (rest ? rest(path, opts) : Promise.reject(new Error('Tasks API not ready')))
const enc = encodeURIComponent

// ── settled tasks: seen state + open-from-anywhere ────────────────────────────

// A task "settles" when it lands where it needs the owner (review, blocked) or resolves (done).
const SETTLED = ['review', 'blocked', 'done']
const settledAt = t => t.completed_at || t.last_heartbeat_at || t.started_at || t.created_at || 0
const SEEN_KEY = 'hermes.tasks.seen.v1'

// { since, ids: { [taskId]: settledAt seen } }. `since` = first run, so old tasks never read as new.
function loadSeen() {
  try {
    const v = JSON.parse(localStorage.getItem(SEEN_KEY) || 'null')
    if (v && typeof v.since === 'number' && v.ids) return v
  } catch { /* fall through */ }
  const fresh = { since: Date.now() / 1000, ids: {} }
  try { localStorage.setItem(SEEN_KEY, JSON.stringify(fresh)) } catch { /* ignore */ }
  return fresh
}
let seen = loadSeen()
const seenListeners = new Set()
const isUnseen = t => SETTLED.includes(t.status) && settledAt(t) > seen.since && settledAt(t) > (seen.ids[t.id] || 0)
function markSeen(t) {
  if (!t || !isUnseen(t)) return
  seen = { ...seen, ids: { ...seen.ids, [t.id]: settledAt(t) } }
  try { localStorage.setItem(SEEN_KEY, JSON.stringify(seen)) } catch { /* ignore */ }
  seenListeners.forEach(fn => fn())
}
function useSeenVersion() {
  const [, bump] = useState(0)
  useEffect(() => {
    const fn = () => bump(n => n + 1)
    seenListeners.add(fn)
    return () => { seenListeners.delete(fn) }
  }, [])
}

let pendingOpen = null
const openListeners = new Set()
function openTaskAnywhere(id) {
  pendingOpen = id
  openListeners.forEach(fn => fn(id))
  host.navigate('/tasks')
}

// ── model ─────────────────────────────────────────────────────────────────────

// `todo` only arises from "Not done" (cards are created ready), so it reads as
// waiting on you, not as queued work.
const GROUPS = [
  { key: 'need', label: 'Needs you', statuses: ['review', 'todo'] },
  { key: 'stopped', label: 'Stopped', statuses: ['blocked'] },
  { key: 'working', label: 'Working', statuses: ['running', 'ready', 'triage'] },
  { key: 'scheduled', label: 'Scheduled', statuses: ['scheduled'] },
  { key: 'done', label: 'Resolved', statuses: ['done'] }
]

// `suggested` is not a board status: it shows suggestions filed by scheduled runs.
const TABS = [
  { key: 'all', label: 'All', groups: ['suggested', 'need', 'stopped', 'working', 'scheduled', 'done'],
    empty: ['No tasks yet', 'Add a task above to get started.'] },
  { key: 'scheduled', label: 'Scheduled', groups: ['scheduled'],
    empty: ['Nothing scheduled', 'Tasks waiting for a start time show up here.'] },
  { key: 'suggested', label: 'Suggested', groups: ['suggested'],
    empty: ['No suggestions', 'Scheduled jobs that use the tasks_add_suggestion tool file them here.'] }
]

const STATE_LABEL = {
  review: 'Ready for you',
  todo: 'Reopened',
  blocked: 'Stopped',
  scheduled: 'Scheduled',
  running: 'Working',
  ready: 'Queued',
  triage: 'Queued',
  done: 'Resolved',
  archived: 'Archived'
}

const groupOf = status => GROUPS.find(g => g.statuses.includes(status))?.key ?? 'working'
const RESOLVED_LIMIT = 10

// ── helpers ───────────────────────────────────────────────────────────────────

function ago(ts, short = false) {
  if (!ts) return ''
  const s = Math.max(0, Date.now() / 1000 - ts)
  const v = s < 60 ? null : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : s < 604800 ? `${Math.floor(s / 86400)}d` : null
  if (v) return short ? v : `${v} ago`
  if (s < 60) return short ? 'now' : 'just now'
  return new Date(ts * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
}

const lastActivity = t => t.completed_at || t.last_heartbeat_at || t.started_at || t.created_at

// "Today 3:00 PM", "Tomorrow 9:30 AM", "Mon 15 Dec, 9:30 AM".
function startsAt(ts) {
  if (!ts) return 'No start time set'
  if (ts <= Date.now() / 1000) return 'Starting soon'
  const d = new Date(ts * 1000)
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  const day = new Date(); day.setHours(0, 0, 0, 0)
  const diff = Math.round((new Date(d).setHours(0, 0, 0, 0) - day) / 86400000)
  if (diff === 0) return `Today ${time}`
  if (diff === 1) return `Tomorrow ${time}`
  return `${d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })}, ${time}`
}

function expiresIn(ts) {
  const s = ts - Date.now() / 1000
  if (s <= 0) return 'Expired'
  if (s < 3600) return 'Expires within the hour'
  if (s < 86400) return `Expires in ${Math.ceil(s / 3600)}h`
  const d = Math.ceil(s / 86400)
  return `Expires in ${d} day${d === 1 ? '' : 's'}`
}

const SOURCE_LABEL = {
  goal: 'Goal', thread: 'Open thread', memory: 'Saved memory', gmail: 'Gmail', calendar: 'Calendar',
  google_tasks: 'Google Tasks', github: 'GitHub', chat: 'Chat', other: 'Source'
}
const firstLine = s => (s || '').split('\n').map(l => l.replace(/^[#>*\-\s]+/, '').trim()).find(Boolean) ?? ''

function section(body, name) {
  const re = new RegExp(`^##\\s*${name}[^\\n]*\\n([\\s\\S]*?)(?=^##\\s|(?![\\s\\S]))`, 'm')
  return (body || '').match(re)?.[1]?.trim() ?? ''
}

const firstParagraph = md => (md || '').split(/\n\s*\n/).map(p => p.trim()).find(Boolean) ?? ''

// Checklist steps from the newest comment that has one: [{ done, text }].
function stepsFrom(comments) {
  for (const c of comments) {
    const items = [...(c.body || '').matchAll(/^\s*[-*]\s*\[( |x|X)\]\s+(.+)$/gm)].map(m => ({ done: m[1] !== ' ', text: m[2].trim() }))
    if (items.length) return { items, comment: c }
  }
  return { items: [], comment: null }
}

const bytes = n => (n == null ? '' : n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`)
const toastError = err => host.notify({ kind: 'error', message: err?.message || String(err) })

function quickTaskBody(text) {
  const quoted = text.split('\n').map(l => `> ${l}`).join('\n')
  const date = new Date().toISOString().slice(0, 10)
  return [
    '## Goal',
    text,
    '',
    `## Requested by ${owner}`,
    quoted,
    `> (${date}, typed into the Tasks page)`,
    '',
    '## Finish',
    '- Use the `kanban_*` tools for the board; the `hermes kanban` CLI is fenced inside workers by design.',
    '- Keep a checklist in comments (`kanban_comment`) as you go.',
    '- Put the findings in the review summary and comments. Write a file only when the task calls for one; pass it in `artifacts`.',
    '- Done → `kanban_request_review` with a 1-2 sentence summary (first line = the headline). Stuck on something only ' + owner + ' can do → `kanban_block` with the exact question. Never `kanban_complete`.',
    `- Never send, buy, delete or post in ${owner === 'the user' ? 'their' : owner + '’s'} name; draft it and ask in the review summary.`
  ].join('\n')
}

// ── styles (theme variables only) ─────────────────────────────────────────────

// Portal page primitives are not SDK exports. Use the host's existing markup and styles.
const CSS = `
.tasks-stage { --tasks-card-inset:1rem; height:100%; min-height:0; overflow:hidden; container:tasks / inline-size; }
.tasks-layout { height:100%; display:grid; grid-template-columns:clamp(19rem, 36%, 26rem) minmax(0, 1fr); }
.tasks-pane { min-height:0; min-width:0; overflow:auto; overscroll-behavior:contain; scrollbar-gutter:stable; }
.tasks-list-pane { border-inline-end:1px solid var(--ui-stroke-tertiary); }
.tasks-content { box-sizing:border-box; max-width:53rem; margin-inline:auto; padding:clamp(1.5rem, 2.5cqi, 2rem) clamp(1.25rem, 3cqi, 2rem) 2.5rem; }
.tasks-list-pane .tasks-content { padding-inline:1.25rem; }
.tasks-detail-placeholder { min-height:100%; display:grid; place-items:center; padding:1.5rem; }
.tasks-stack { display:grid; grid-template-columns:minmax(0, 1fr); gap:1.25rem; }
.tasks-groups { display:grid; grid-template-columns:minmax(0, 1fr); gap:.625rem; }
.tasks-stage [hidden] { display:none; }
.tasks-stage .portal-page-header { margin-block-end:1.125rem; }
.tasks-stage :is(h1, .portal-page-header-description) { overflow-wrap:anywhere; }
.tasks-stage .portal-page-header-name { flex-wrap:wrap; }
.tasks-detail-pane .portal-page-header { margin-block-end:0; }
.tasks-detail-meta { display:flex; align-items:center; flex-wrap:wrap; gap:.25rem .75rem; margin-block-start:.5rem; }
.tasks-stage .tasks-back { display:none; }
.tasks-form { display:flex; align-items:flex-end; gap:.75rem; }
.tasks-form textarea { flex:1; min-width:0; min-height:2.5rem; max-height:10rem; resize:none; }
.tasks-row { display:flex; width:100%; min-height:3.25rem; align-items:center; justify-content:space-between; gap:.625rem; padding:.5rem 0; text-align:start; cursor:pointer; }
.tasks-row + .tasks-row { border-block-start:1px solid var(--ui-stroke-tertiary); }
.tasks-stage :is(.tasks-row, .tasks-disclosure-trigger):focus-visible { outline:2px solid var(--ui-accent); outline-offset:-2px; border-radius:var(--portal-radius-control, .375rem); }
.tasks-stage .tasks-row[aria-current='true']::before { background:var(--ui-row-active-background); }
:root:not([data-shell='portal']) .tasks-row[aria-current='true'] { background:var(--ui-row-active-background); }
.tasks-row-copy { display:grid; gap:.15rem; min-width:0; }
.tasks-row-title { font-weight:var(--portal-weight-semibold, 600); }
.tasks-row-copy > span, .tasks-file-name { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
.tasks-new-dot { display:inline-block; width:.5rem; height:.5rem; margin-inline-end:.4rem; border-radius:50%; background:var(--ui-accent); vertical-align:.1em; }
.tasks-meta { color:var(--ui-text-tertiary); font-size:var(--portal-type-meta-size, .8125rem); line-height:1.45; }
.tasks-row-end, .tasks-actions { display:flex; align-items:center; flex-wrap:wrap; gap:.5rem; }
.tasks-row-end { flex-shrink:0; color:var(--ui-text-tertiary); }
.tasks-row[aria-current='true'] .tasks-row-end { color:var(--ui-accent); }
.tasks-prose { min-width:0; overflow-wrap:anywhere; }
.tasks-prose pre { max-width:100%; overflow:auto; }
.tasks-stage .tasks-disclosure > .tasks-disclosure-trigger { display:flex; list-style:none; flex-wrap:nowrap; align-items:center; justify-content:flex-start; gap:.5rem; min-height:2.25rem; margin:0; padding:.375rem var(--tasks-card-inset); cursor:pointer; border-radius:var(--portal-radius-control, .375rem); }
.tasks-disclosure-trigger::-webkit-details-marker { display:none; }
.tasks-disclosure-trigger:hover { background:var(--portal-surface-row-hover, var(--ui-row-active-background)); }
.tasks-disclosure-icon { display:inline-flex; flex:none; color:var(--ui-text-tertiary); }
.tasks-disclosure[open] > summary .tasks-disclosure-icon { transform:rotate(90deg); }
.tasks-disclosure-trigger h2 { flex:1; margin:0; }
.tasks-stage .tasks-disclosure > .portal-card { margin:.25rem 0 0; padding:.75rem var(--tasks-card-inset); background:var(--ui-bg-card); border-radius:var(--portal-radius-settings-card, .75rem); }
.tasks-stage .tasks-list-pane .tasks-disclosure > .portal-card { --portal-settings-inset:var(--tasks-card-inset); --portal-card-pad-block:.25rem; padding-block:var(--portal-card-pad-block); }
.tasks-prose > :first-child, .tasks-prose > :first-child > :first-child { margin-block-start:0; }
.tasks-prose > :last-child, .tasks-prose > :last-child > :last-child { margin-block-end:0; }
.tasks-more { margin-block:.375rem .125rem; }
.tasks-file-name { flex:1; min-width:0; }
.tasks-file { display:flex; justify-content:flex-start; width:100%; min-width:0; }
.tasks-step { display:flex; align-items:baseline; gap:.5rem; padding-block:.25rem; }
.tasks-step > :last-child { min-width:0; overflow-wrap:anywhere; }
.tasks-facts { display:grid; gap:.625rem; margin:0; padding:0; list-style:none; }
.tasks-facts li { display:grid; gap:.125rem; min-width:0; overflow-wrap:anywhere; }
.tasks-source { display:grid; gap:.125rem; min-width:0; overflow-wrap:anywhere; }
.tasks-source a { display:inline-flex; align-items:center; gap:.25rem; color:var(--ui-accent); text-decoration:none; }
.tasks-source a:hover { text-decoration:underline; }
@container tasks (width >= 46rem) {
  .tasks-row-end time { display:none; }
}
@container tasks (width < 46rem) {
  .tasks-layout { grid-template-columns:minmax(0, 1fr); }
  .tasks-list-pane { border-inline-end:0; }
  .tasks-stage .tasks-back { display:inline-flex; justify-self:start; margin-block-end:.75rem; }
  .tasks-layout[data-selected] .tasks-list-pane,
  .tasks-layout:not([data-selected]) .tasks-detail-pane { display:none; }
}
@container tasks (width < 30rem) {
  .tasks-layout { --tasks-card-inset:.75rem; }
  .tasks-content, .tasks-list-pane .tasks-content { padding-inline:1rem; }
  .tasks-row-end time { display:none; }
}
@container tasks (width < 23rem) {
  .tasks-form { gap:.5rem; }
  .tasks-row-end .status-label { max-width:5rem; overflow:hidden; text-overflow:ellipsis; }
}
`

function PageHeader({ title, description, badge, back, actions, meta, headingRef }) {
  const heading = jsx('h1', { ref: headingRef, tabIndex: headingRef ? -1 : undefined, children: title })
  return jsx('header', {
    className: 'portal-page-header',
    children: jsxs('div', {
      className: 'portal-page-header-block',
      children: [
        back ? jsxs(Button, { className: 'tasks-back', size: 'inline', variant: 'textStrong', onClick: back, 'aria-label': 'Back to task list', children: [jsx(Codicon, { name: 'arrow-left', 'aria-hidden': true }), 'Back'] }) : null,
        jsxs('div', { className: 'portal-page-header-title', children: [
          badge ? jsxs('div', { className: 'portal-page-header-name', children: [heading, badge] }) : heading,
          description ? jsx('div', { className: 'portal-page-header-description', children: description }) : null,
          actions ? jsx('div', { className: 'portal-page-header-actions tasks-actions', children: actions }) : null
        ] }),
        meta ? jsx('div', { className: 'tasks-meta tasks-detail-meta', children: meta }) : null
      ]
    })
  })
}

function Disclosure({ title, count, initiallyOpen = true, hidden, children }) {
  return jsxs('details', { className: 'tasks-disclosure', open: initiallyOpen, hidden, children: [
    jsxs('summary', { className: 'portal-section-head tasks-disclosure-trigger', children: [
      jsx('h2', { children: title }),
      count == null ? null : jsx('span', { className: 'portal-section-meta', children: count }),
      jsx('span', { className: 'tasks-disclosure-icon', 'aria-hidden': true, children: jsx(Codicon, { name: 'chevron-right', size: '.875rem' }) })
    ] }),
    jsx('div', { className: 'portal-card', 'data-slot': 'portal-card', children })
  ] })
}

function Status({ status }) {
  const tone = ['review', 'todo', 'blocked'].includes(status) ? 'warn' : status === 'running' ? 'ok' : 'neutral'
  return jsx('span', { className: 'status-label', 'data-tone': tone, children: STATE_LABEL[status] || status })
}

const Style = () => jsx('style', { children: CSS })

// Auto-growing plain textarea (Enter sends, Shift+Enter newline).
function GrowArea({ value, onChange, onSubmit, placeholder, disabled }) {
  const ref = useRef(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }, [value])
  return jsx(Textarea, {
    ref,
    rows: 1,
    value,
    placeholder,
    'aria-label': placeholder,
    disabled,
    onChange: e => onChange(e.target.value),
    onKeyDown: e => {
      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent?.isComposing) {
        e.preventDefault()
        if (value.trim() && !disabled) onSubmit(value.trim())
      }
    }
  })
}

// ── data ──────────────────────────────────────────────────────────────────────

const useBoard = () => useQuery({ queryKey: BOARD_KEY, queryFn: () => api('/board'), refetchInterval: 5000 })
const useSuggestions = () => useQuery({ queryKey: SUGGESTIONS_KEY, queryFn: () => api('/suggestions'), refetchInterval: 30000 })

function useTask(id) {
  return useQuery({
    enabled: !!id,
    queryKey: taskKey(id),
    queryFn: async () => {
      const download = captureGatewayFileDownload()
      const detail = await api(`/tasks/${enc(id)}`)
      return { ...detail, download }
    },
    refetchInterval: 5000
  })
}

function useActions(id, task) {
  const qc = useQueryClient()
  const refresh = () => {
    qc.invalidateQueries({ queryKey: BOARD_KEY })
    if (id) qc.invalidateQueries({ queryKey: taskKey(id) })
  }
  const patch = (tid, body) => api(`/tasks/${enc(tid)}`, { method: 'PATCH', body })

  const markDone = useMutation({
    // The board refuses `done` without evidence; a card that never summarised gets a note.
    mutationFn: t => patch(t.id, t.latest_summary || t.result ? { status: 'done' } : { status: 'done', summary: `Marked done by ${author()}.` }),
    onSuccess: refresh,
    onError: toastError
  })
  const notDone = useMutation({ mutationFn: t => patch(t.id, { status: 'todo' }), onSuccess: refresh, onError: toastError })
  const archive = useMutation({ mutationFn: t => patch(t.id, { status: 'archived' }), onSuccess: refresh, onError: toastError })
  const remove = useMutation({
    mutationFn: async t => {
      if (t.status === 'running') throw new Error('This task is running. Wait for it to finish before deleting it.')
      await api(`/tasks/${enc(t.id)}`, { method: 'DELETE' })
    },
    onSuccess: async (_, t) => {
      await qc.cancelQueries({ queryKey: BOARD_KEY })
      qc.setQueryData(BOARD_KEY, board => board && ({ ...board, columns: board.columns.map(col => ({
        ...col, tasks: col.tasks.filter(card => card.id !== t.id)
      })) }))
      void qc.invalidateQueries({ queryKey: BOARD_KEY })
    }
  })
  const reply = useMutation({
    mutationFn: async text => {
      await api(`/tasks/${enc(task.id)}/comments`, { method: 'POST', body: { body: text, author: author() } })
      if (!['running', 'ready'].includes(task.status)) await patch(task.id, { status: 'ready' })
    },
    onSuccess: refresh,
    onError: toastError
  })
  return { markDone, notDone, archive, remove, reply, busy: markDone.isPending || notDone.isPending || archive.isPending || remove.isPending || reply.isPending }
}

// ── list ──────────────────────────────────────────────────────────────────────

function cardLine(t) {
  const g = groupOf(t.status)
  if (g === 'done') return 'Resolved'
  if (t.status === 'running') return firstLine(t.latest_summary) || 'Working on it…'
  if (g === 'working') return 'Queued for a worker'
  if (t.status === 'todo') return 'Reopened'
  if (g === 'scheduled') return `Starts ${startsAt(t.scheduled_until).replace(/^(Today|Tomorrow)/, m => m.toLowerCase())}`
  if (g === 'stopped') return firstLine(t.latest_summary) || firstLine(t.last_failure_error) || 'Stopped'
  return firstLine(t.latest_summary) || STATE_LABEL[t.status]
}

function Group({ group, tasks, selected, onSelect, hidden }) {
  useSeenVersion()
  const [all, setAll] = useState(false)
  if (!tasks.length) return null
  const limited = group.key === 'done' && !all
  const shown = limited ? tasks.filter((task, i) => i < RESOLVED_LIMIT || task.id === selected) : tasks
  const fresh = tasks.filter(isUnseen).length
  return jsx(Disclosure, {
    title: group.label, count: fresh ? `${tasks.length} · ${fresh} new` : tasks.length,
    initiallyOpen: group.key !== 'done' || fresh > 0, hidden, children: [
    ...shown.map(t => jsxs('button', {
      className: 'tasks-row portal-row-bleed-hover',
      type: 'button',
      'aria-current': t.id === selected ? 'true' : undefined,
      onClick: event => onSelect(t.id, event.currentTarget),
      children: [
        jsxs('span', { className: 'tasks-row-copy', children: [
          jsxs('span', { className: 'tasks-row-title', children: [
            isUnseen(t) ? jsx('span', { className: 'tasks-new-dot', title: 'New', children: jsx('span', { className: 'sr-only', children: 'New: ' }) }) : null,
            t.title
          ] }),
          jsx('span', { className: 'tasks-meta', children: cardLine(t) })
        ] }),
        jsxs('span', { className: 'tasks-row-end', children: [
          ['review', 'blocked', 'running'].includes(t.status) ? jsx(Status, { status: t.status }) : null,
          group.key !== 'scheduled' && lastActivity(t) ? jsx('time', { className: 'tasks-meta', dateTime: new Date(lastActivity(t) * 1000).toISOString(), children: ago(lastActivity(t), true) }) : null,
          jsx(Codicon, { name: 'chevron-right', 'aria-hidden': true })
        ] })
      ]
    }, t.id)),
    shown.length < tasks.length ? jsx(Button, { className: 'tasks-more', variant: 'ghost', size: 'sm', onClick: () => setAll(true), children: `Show ${tasks.length - shown.length} more` }, 'more') : null
  ] })
}

function AddTask({ onCreated }) {
  const qc = useQueryClient()
  const [text, setText] = useState('')
  const create = useMutation({
    mutationFn: t => api('/tasks', { method: 'POST', body: { title: firstLine(t).slice(0, 90) || 'New task', body: quickTaskBody(t), assignee: 'default' } }),
    onSuccess: res => {
      setText('')
      qc.invalidateQueries({ queryKey: BOARD_KEY })
      const id = res?.task?.id || res?.id
      if (id) onCreated(id)
    },
    onError: toastError
  })
  return jsxs('div', {
    className: 'tasks-form',
    children: [
      jsx(GrowArea, { value: text, onChange: setText, onSubmit: t => create.mutate(t), placeholder: 'Describe a task', disabled: create.isPending }),
      jsxs(Button, { disabled: !text.trim() || create.isPending, onClick: () => create.mutate(text.trim()), children: [jsx(Codicon, { name: 'add' }), 'New task'] })
    ]
  })
}

// ── suggestions ───────────────────────────────────────────────────────────────

function SuggestedGroup({ suggestions, selected, onSelect, hidden }) {
  if (!suggestions.length) return null
  return jsx(Disclosure, { title: 'Suggested', count: suggestions.length, hidden, children: suggestions.map(s => jsxs('button', {
    className: 'tasks-row portal-row-bleed-hover',
    type: 'button',
    'aria-current': s.id === selected ? 'true' : undefined,
    onClick: event => onSelect(s.id, event.currentTarget),
    children: [
      jsxs('span', { className: 'tasks-row-copy', children: [
        jsx('span', { className: 'tasks-row-title', children: s.title }),
        jsx('span', { className: 'tasks-meta', children: s.why_now })
      ] }),
      jsxs('span', { className: 'tasks-row-end', children: [
        jsx(Codicon, { name: 'lightbulb', 'aria-hidden': true }),
        jsx('span', { className: 'sr-only', children: 'Suggested' }),
        jsx(Codicon, { name: 'chevron-right', 'aria-hidden': true })
      ] })
    ]
  }, s.id)) })
}

function SuggestionDetail({ suggestion: s, loading, onClose, onStarted }) {
  const qc = useQueryClient()
  const refresh = () => Promise.all([
    qc.invalidateQueries({ queryKey: SUGGESTIONS_KEY }),
    qc.invalidateQueries({ queryKey: BOARD_KEY })
  ])
  const [extra, setExtra] = useState('')
  const start = useMutation({
    mutationFn: async () => {
      const res = await api(`/suggestions/${enc(s.id)}/start`, { method: 'POST' })
      // The start endpoint takes no body, so extra notes go in as a comment on the new task.
      const note = extra.trim()
      const tid = res?.task?.id
      if (note && tid) {
        try { await api(`/tasks/${enc(tid)}/comments`, { method: 'POST', body: { body: note, author: author() } }) }
        catch (e) { toastError(e) }
      }
      return res
    },
    onSuccess: async res => {
      await refresh()
      const id = res?.task?.id
      if (id) onStarted(id)
    },
    onError: err => { toastError(err); void refresh() }
  })
  const dismiss = useMutation({
    mutationFn: () => api(`/suggestions/${enc(s.id)}/dismiss`, { method: 'POST' }),
    onSuccess: async () => {
      host.notify({ kind: 'info', message: 'Dismissed. This item won’t be suggested again for 14 days.' })
      onClose()
      await refresh()
    },
    onError: err => { toastError(err); void refresh() }
  })

  if (!s) return jsxs('div', { children: [
    jsx(PageHeader, { title: 'Suggestion', back: onClose }),
    jsx(EmptyState, { title: loading ? 'Loading…' : 'This suggestion is gone', description: loading ? undefined : 'It was started, dismissed, or expired.' })
  ] })

  const busy = start.isPending || dismiss.isPending
  const src = s.source || {}
  return jsxs('div', { className: 'tasks-stack', children: [
    jsx(PageHeader, {
      title: s.title,
      description: s.why_now,
      badge: jsx('span', { className: 'status-label', 'data-tone': 'neutral', children: 'Suggested' }),
      back: onClose,
      meta: [
        jsx('span', { children: `Suggested ${ago(s.created_at)}` }, 'created'),
        jsx('span', { children: expiresIn(s.expires_at) }, 'expires')
      ],
      actions: jsxs('div', { className: 'tasks-actions', children: [
        jsx(Button, { disabled: busy, onClick: () => start.mutate(), children: start.isPending ? 'Starting…' : 'Start' }),
        jsx(Button, { variant: 'secondary', disabled: busy, onClick: () => dismiss.mutate(), children: 'Dismiss' })
      ] })
    }),
    jsx(Disclosure, { title: 'What it will do', children: jsxs('div', { className: 'tasks-prose', children: [
      jsx('p', { children: s.plan }),
      jsx('p', { className: 'tasks-meta', children: 'Starting it creates a task that re-reads the sources below before doing anything.' })
    ] }) }),
    jsx(Textarea, {
      rows: 3,
      value: extra,
      placeholder: 'Additional notes for the worker (optional)',
      'aria-label': 'Additional notes for the worker',
      disabled: busy,
      onChange: e => setExtra(e.target.value)
    }),
    jsx(Disclosure, { title: 'Facts', count: s.facts.length, children: jsx('ul', { className: 'tasks-facts', children: s.facts.map((f, i) => jsxs('li', { children: [
      jsx('span', { children: f.fact }),
      jsx('span', { className: 'tasks-meta', children: f.source })
    ] }, i)) }) }),
    jsx(Disclosure, { title: 'Came from', children: jsxs('div', { className: 'tasks-source', children: [
      jsx('span', { className: 'tasks-meta', children: SOURCE_LABEL[src.kind] || 'Source' }),
      src.url
        ? jsxs('a', { href: src.url, target: '_blank', rel: 'noreferrer', children: [src.label, jsx(Codicon, { name: 'link-external', 'aria-hidden': true })] })
        : jsx('span', { children: src.label })
    ] }) })
  ] })
}

// ── detail ────────────────────────────────────────────────────────────────────

function Steps({ items }) {
  if (!items.length) return null
  const done = items.filter(step => step.done).length
  return jsx(Disclosure, { title: 'Steps', count: `${done} of ${items.length} done`, children: jsx('ul', { children: items.map((step, i) => jsxs('li', {
    className: 'tasks-step', children: [jsx(Codicon, { name: step.done ? 'check' : 'circle-outline', 'aria-hidden': true }), jsx('span', { className: 'sr-only', children: step.done ? 'Complete: ' : 'Pending: ' }), jsx('span', { children: step.text })]
  }, i)) }) })
}

function Detail({ id, onClose }) {
  const { data, error, isLoading } = useTask(id)
  const t = data?.task
  const act = useActions(id, t)
  const [reply, setReply] = useState('')
  const [deleteOpen, setDeleteOpen] = useState(false)
  // Opening a settled task clears its "new" mark (row dot, group count, status bar).
  useEffect(() => { if (t) markSeen(t) }, [t?.id, t?.status, t?.completed_at])

  if (!t) return jsxs('div', { children: [jsx(PageHeader, { title: 'Task', back: onClose }), jsx(EmptyState, { title: isLoading ? 'Loading…' : 'Could not load task', description: error?.message })] })

  const g = groupOf(t.status)
  const comments = [...(data.comments || [])].sort((a, b) => (b.created_at || 0) - (a.created_at || 0))
  const { items, comment: stepsComment } = stepsFrom(comments)
  const files = data.attachments || []
  const goal = firstParagraph(section(t.body, 'Goal')) || firstParagraph(t.body)
  const summary = t.result || t.latest_summary || ''
  const note = comments.find(c => c !== stepsComment && c.author !== author())
  const update = summary || (t.status === 'blocked' && t.last_failure_error) || note?.body || ''
  const isDone = g === 'done'
  const canDone = g === 'need' || g === 'stopped'
  const send = text => act.reply.mutate(text, { onSuccess: () => setReply('') })
  const activity = lastActivity(t)

  return jsxs('div', { className: 'tasks-stack', children: [
    jsx(PageHeader, {
      title: t.title,
      description: goal && goal !== t.title ? goal : undefined,
      badge: jsx(Status, { status: t.status }),
      back: onClose,
      meta: activity || t.session_id || g === 'scheduled' ? [
        g === 'scheduled' ? jsx('span', { children: `Starts ${startsAt(t.scheduled_until).replace(/^(Today|Tomorrow)/, m => m.toLowerCase())}` }, 'starts') : null,
        activity ? jsx('span', { children: `Updated ${ago(activity)}` }, 'updated') : null,
        t.session_id ? jsxs(Button, {
          variant: 'textStrong', size: 'inline',
          onClick: () => host.openSession(t.session_id).catch(toastError),
          children: [jsx(Codicon, { name: 'comment-discussion', 'aria-hidden': true }), 'Open original chat']
        }, 'original-chat') : null
      ] : undefined,
      actions: jsxs('div', { className: 'tasks-actions', children: [
        canDone ? jsx(Button, { disabled: act.busy, onClick: () => act.markDone.mutate(t), children: 'Mark done' }) : null,
        isDone ? jsx(Button, { variant: 'secondary', disabled: act.busy, onClick: () => act.notDone.mutate(t), children: 'Not done' }) : null,
        isDone ? jsx(Button, { variant: 'secondary', disabled: act.busy, onClick: () => act.archive.mutate(t, { onSuccess: onClose }), children: 'Archive' }) : null,
        jsxs(DropdownMenu, { children: [
          jsx(DropdownMenuTrigger, { asChild: true, children: jsx(Button, {
            variant: 'ghost', size: 'icon', disabled: act.busy, 'aria-label': 'Task actions',
            children: jsx(Codicon, { name: 'ellipsis', 'aria-hidden': true })
          }) }),
          jsx(DropdownMenuContent, { align: 'end', children: jsxs(DropdownMenuItem, {
            variant: 'destructive', disabled: t.status === 'running', onSelect: () => setDeleteOpen(true),
            children: [jsx(Codicon, { name: 'trash', 'aria-hidden': true }), t.status === 'running' ? 'Delete task (running)' : 'Delete task']
          }) })
        ] })
      ] })
    }),
    jsx(ConfirmDialog, {
      open: deleteOpen, onClose: () => setDeleteOpen(false),
      onConfirm: async () => { await act.remove.mutateAsync(t); onClose() },
      title: 'Delete task?', description: `“${t.title}” will be permanently deleted.${t.session_id ? ' The original chat won’t be deleted.' : ''}`,
      confirmLabel: 'Delete task', busyLabel: 'Deleting…', destructive: true
    }),
    update || g === 'working' ? jsx(Disclosure, { title: 'Latest update', children: jsx('div', { className: 'tasks-prose', children: update ? jsx(Streamdown, { children: update }) : cardLine(t) }) }) : null,
    jsx(Steps, { items }),
    files.length ? jsx(Disclosure, { title: 'Files', count: files.length, children: files.map(f => jsxs(Button, {
      variant: 'ghost', className: 'tasks-file', disabled: !f.stored_path,
      onClick: async () => { try { await data.download(f.stored_path, f.filename) } catch (e) { toastError(e) } },
      children: [jsx(Codicon, { name: 'file', 'aria-hidden': true }), jsx('span', { className: 'tasks-file-name', title: f.filename, children: f.filename }), jsx('span', { className: 'tasks-meta', children: bytes(f.size) }), jsx(Codicon, { name: 'cloud-download', 'aria-hidden': true })]
    }, f.id)) }) : null,
    t.body ? jsx(Disclosure, { title: 'Task brief', initiallyOpen: false, children: jsx('div', { className: 'tasks-prose', children: jsx(Streamdown, { children: t.body }) }) }) : null,
    t.status !== 'archived' ? jsx(Disclosure, { title: 'Follow-up', children: jsxs('div', { className: 'tasks-form', children: [
      jsx(GrowArea, { value: reply, onChange: setReply, onSubmit: send, placeholder: g === 'working' ? 'Add a note for the worker' : 'Reply to task', disabled: act.busy }),
      jsx(Button, { disabled: !reply.trim() || act.busy, onClick: () => send(reply.trim()), children: 'Send' })
    ] }) }) : null
  ] })
}

// ── page ──────────────────────────────────────────────────────────────────────

function TasksPage() {
  const { data, error, isLoading } = useBoard()
  const sugg = useSuggestions()
  const suggestions = sugg.data?.suggestions || []
  const [selected, setSelected] = useState(() => { const id = pendingOpen; pendingOpen = null; return id })
  const [tab, setTab] = useState('all')
  // "Open" on a settle alert, while this page is already mounted.
  useEffect(() => {
    const fn = id => { pendingOpen = null; setTab('all'); setSelected(id) }
    openListeners.add(fn)
    return () => { openListeners.delete(fn) }
  }, [])

  const groups = useMemo(() => {
    const out = Object.fromEntries(GROUPS.map(g => [g.key, []]))
    for (const col of data?.columns || [])
      for (const t of col.tasks || []) {
        const g = GROUPS.find(x => x.statuses.includes(t.status))
        if (g) out[g.key].push(t)
      }
    for (const k of Object.keys(out)) out[k].sort((a, b) => (lastActivity(b) || 0) - (lastActivity(a) || 0))
    out.scheduled.sort((a, b) => (a.scheduled_until || Infinity) - (b.scheduled_until || Infinity)) // soonest first
    return out
  }, [data])

  const currentTab = TABS.find(x => x.key === tab)
  const visible = currentTab.groups
  const showSuggested = visible.includes('suggested')
  const shownCount = visible.reduce((n, k) => n + (k === 'suggested' ? suggestions.length : groups[k].length), 0)
  const onlySuggestions = tab === 'suggested'
  const loading = onlySuggestions ? sugg.isLoading : isLoading
  const failure = onlySuggestions ? (sugg.error && !sugg.data ? sugg.error : null) : (error && !data ? error : null)
  const listPane = useRef(null)
  const detailPane = useRef(null)
  const listHeading = useRef(null)
  const returnTarget = useRef(null)
  const openTask = (id, trigger) => {
    if (selected === id) return
    returnTarget.current = trigger ?? listHeading.current
    setSelected(id)
  }
  useLayoutEffect(() => {
    if (selected) {
      detailPane.current.scrollTop = 0
      if (!listPane.current.getClientRects().length || !listPane.current.contains(document.activeElement)) {
        detailPane.current.focus({ preventScroll: true })
      }
    } else if (returnTarget.current) {
      const trigger = returnTarget.current
      const target = [trigger, trigger.closest('details')?.querySelector('summary'), listHeading.current]
        .find(el => el?.getClientRects().length)
      target?.focus({ preventScroll: true })
      returnTarget.current = null
    }
  }, [selected])

  return jsxs('div', { className: 'tasks-stage page-stage', 'data-page-surface': '', children: [
    jsx(Style, {}),
    jsxs('div', { className: 'tasks-layout', 'data-selected': selected ? '' : undefined, children: [
      jsx('section', { className: 'tasks-pane tasks-list-pane', 'aria-label': 'Task list', 'data-scrolls': '', ref: listPane, children: jsxs('div', { className: 'tasks-content', children: [
        jsx(PageHeader, { title: 'Tasks', headingRef: listHeading, description: 'Track work Hermes is doing and review what’s ready.', actions: jsx(NotifyButton, {}) }),
        jsxs('div', { className: 'tasks-stack', children: [
          jsx(AddTask, { onCreated: openTask }),
          jsx(Tabs, { value: tab, onValueChange: setTab, children: jsx(TabsList, { 'aria-label': 'Filter tasks', children: TABS.map(x => jsx(TabsTrigger, { value: x.key, children: x.label }, x.key)) }) }),
          loading ? jsx(EmptyState, { title: onlySuggestions ? 'Loading suggestions…' : 'Loading tasks…' })
            : failure ? jsx(EmptyState, { title: onlySuggestions ? 'Could not load suggestions' : 'Could not reach the task board', description: failure.message })
              : null,
          jsxs('div', { className: 'tasks-groups', hidden: !shownCount, children: [
            jsx(SuggestedGroup, { suggestions, selected, onSelect: openTask, hidden: !showSuggested }, 'suggested'),
            ...GROUPS.map(g => jsx(Group, { group: g, tasks: groups[g.key], selected, onSelect: openTask, hidden: !visible.includes(g.key) }, g.key))
          ] }),
          !loading && !failure && !shownCount ? jsx(EmptyState, { title: currentTab.empty[0], description: currentTab.empty[1] }) : null
        ] })
      ] }) }),
      jsx('main', { className: 'tasks-pane tasks-detail-pane', 'aria-label': 'Task details', 'data-scrolls': '', ref: detailPane, tabIndex: -1, children: selected
        ? jsx('div', { className: 'tasks-content', children: isSuggestion(selected)
          ? jsx(SuggestionDetail, {
            suggestion: suggestions.find(s => s.id === selected), loading: sugg.isLoading,
            onClose: () => setSelected(id => id === selected ? null : id),
            onStarted: id => { setTab('all'); setSelected(id) }
          }, selected)
          : jsx(Detail, { id: selected, onClose: () => setSelected(id => id === selected ? null : id) }, selected) })
        : jsx('div', { className: 'tasks-detail-placeholder', children: jsx(EmptyState, { title: 'Select a task', description: 'Pick a task to see its details and updates.' }) })
      })
    ] })
  ] })
}

// ── settle alerts (status bar: always mounted) ────────────────────────────────

const SETTLE_COPY = {
  review: { kind: 'success', title: 'Task ready for you', os: 'Ready for you' },
  done: { kind: 'success', title: 'Task resolved', os: 'Resolved' },
  blocked: { kind: 'warning', title: 'Task needs you', os: 'Needs you' }
}

function announce(t) {
  const copy = SETTLE_COPY[t.status]
  const meta = firstLine(t.latest_summary) || firstLine(t.last_failure_error) || undefined
  host.notify({
    id: `tasks-settled-${t.id}`, kind: copy.kind, title: copy.title, message: t.title, meta,
    durationMs: 12000, action: { label: 'Open', onClick: () => openTaskAnywhere(t.id) }
  })
  // Also tell the OS when Hermes isn't the focused window.
  try {
    if (!document.hasFocus() && typeof Notification !== 'undefined' && Notification.permission !== 'denied') {
      const n = new Notification(`${copy.os}: ${t.title}`, { body: meta || '', tag: `tasks-${t.id}` })
      n.onclick = () => { window.focus(); openTaskAnywhere(t.id) }
    }
  } catch { /* OS notifications unavailable */ }
}

// Browsers (the web app) only allow notifications after the user clicks to allow them. The button
// shows only while permission is undecided, so it disappears once allowed or blocked.
function NotifyButton() {
  const [perm, setPerm] = useState(() => (typeof Notification === 'undefined' ? 'unsupported' : Notification.permission))
  if (perm !== 'default') return null
  return jsx(Tip, {
    label: 'Get a system notification when a task finishes, even in another tab',
    children: jsxs(Button, {
      variant: 'secondary', size: 'sm',
      onClick: async () => { try { setPerm(await Notification.requestPermission()) } catch { setPerm('denied') } },
      children: [jsx(Codicon, { name: 'bell', 'aria-hidden': true }), 'Turn on notifications']
    })
  })
}

// Watches the board and announces tasks that move into review/blocked/done while the app runs.
// The first poll only records a baseline, so opening the app never replays old results.
function useSettleAlerts(data) {
  const prev = useRef(null)
  useEffect(() => {
    if (!data) return
    const now = new Map()
    for (const col of data.columns || []) for (const t of col.tasks || []) now.set(t.id, t)
    if (prev.current) {
      for (const [id, t] of now) {
        const before = prev.current.get(id)
        if (before && before !== t.status && SETTLED.includes(t.status) && isUnseen(t)) announce(t)
      }
    }
    prev.current = new Map([...now].map(([id, t]) => [id, t.status]))
  }, [data])
}

// Status bar: what's waiting on you, plus results you haven't opened yet.
function NeedsYouChip() {
  useSeenVersion()
  const { data } = useQuery({ queryKey: BOARD_KEY, queryFn: () => api('/board'), refetchInterval: 15000 })
  useSettleAlerts(data)
  let need = 0, fresh = 0
  for (const col of data?.columns || []) for (const t of col.tasks || []) {
    if (['review', 'blocked', 'todo'].includes(t.status)) need++
    else if (t.status === 'done' && isUnseen(t)) fresh++
  }
  if (!need && !fresh) return null
  const label = [need ? `${need} for you` : null, fresh ? `${fresh} done` : null].filter(Boolean).join(' · ')
  return jsx(Tip, {
    label: fresh ? 'Tasks waiting on you, and results you haven’t opened' : 'Tasks waiting on you',
    children: jsxs(Button, {
      variant: 'ghost', size: 'inline',
      onClick: () => host.navigate('/tasks'),
      children: [jsx(Codicon, { name: fresh && !need ? 'check-all' : 'checklist', size: '0.8rem' }), label]
    })
  })
}

export default {
  id: ID,
  name: 'Tasks',
  description: 'Tasks over the Kanban board: what needs you, what is scheduled, and what Hermes suggests.',
  register(ctx) {
    rest = ctx.rest
    api('/settings').then(r => { if (r?.owner) owner = r.owner }).catch(() => {})
    ctx.onDispose?.(() => {
      rest = null
    })
    ctx.registerMany([
      { id: 'page', area: ROUTES_AREA, data: { path: '/tasks' }, render: () => jsx(TasksPage, {}) },
      { id: 'nav', area: SIDEBAR_NAV_AREA, order: 45, data: { codicon: 'checklist', label: 'Tasks', path: '/tasks' } },
      { id: 'chip', area: STATUSBAR_AREAS.right, order: 79, render: () => jsx(NeedsYouChip, {}) }
    ])
  }
}
