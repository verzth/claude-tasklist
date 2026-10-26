#!/usr/bin/env node
// Reads what Claude Code already writes on this machine and prints one JSON line:
// every live session with its current turn (task list, next-step box, unanswered
// tool calls) and any approval its own copy of the mod reported.
//
// Sources, all local and read-only:
//   <config>/sessions/<pid>.json             status file per running session
//   <config>/projects/<slug>/<id>.jsonl      transcript (only its tail is read)
//   <config>/tasklist/live/<id>.json         approvals reported by the mod (hooks/register.tsx)
//
// Usage: node scan.mjs [--config <dir>] [--no-pid-check]
// <config> defaults to $CLAUDE_CONFIG_DIR, else ~/.claude.

import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const FIRST_WINDOW = 1 << 20 // 1 MiB of transcript tail; most turns fit
const LAST_WINDOW = 8 << 20 // read further back only when the turn started earlier
const TEXT_MAX = 600
const INPUT_KEYS = 8

const PLAN_TOOL = /(^|__)update_plan$/
const WRAP_TOOL = /(^|__)wrap_up$/

function args(argv) {
  const out = { config: process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), pidCheck: true }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config') out.config = argv[++i]
    else if (argv[i] === '--no-pid-check') out.pidCheck = false
  }
  return out
}

const clip = (s, n = TEXT_MAX) => {
  if (typeof s !== 'string') return undefined
  const t = s.trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM' // alive, owned by someone else
  }
}

/** The last `size` bytes of a file, cut to whole lines. */
function tail(path, size) {
  const fd = openSync(path, 'r')
  try {
    const total = fstatSync(fd).size
    const start = Math.max(0, total - size)
    const buf = Buffer.alloc(total - start)
    readSync(fd, buf, 0, buf.length, start)
    let text = buf.toString('utf8')
    if (start > 0) text = text.slice(text.indexOf('\n') + 1)
    return { text, whole: start === 0 }
  } finally {
    closeSync(fd)
  }
}

/** Where a session's transcript is: the folder named after its cwd, else any project folder. */
function transcriptPath(config, session) {
  const projects = join(config, 'projects')
  const file = `${session.sessionId}.jsonl`
  const slug = String(session.cwd ?? '').replace(/[^A-Za-z0-9]/g, '-')
  const direct = join(projects, slug, file)
  if (existsSync(direct)) return direct
  try {
    for (const dir of readdirSync(projects)) {
      const p = join(projects, dir, file)
      if (existsSync(p)) return p
    }
  } catch {}
  return undefined
}

const blocks = m => (Array.isArray(m?.message?.content) ? m.message.content : [])

/** A message the person (or another session, or a notification) sent: it starts a turn. */
function isPrompt(m) {
  if (m.type !== 'user' || m.isMeta || m.isCompactSummary || m.toolUseResult !== undefined) return false
  const c = m.message?.content
  if (typeof c === 'string') return c.trim() !== ''
  return Array.isArray(c) && c.some(b => b.type === 'text') && !c.some(b => b.type === 'tool_result')
}

function promptText(m) {
  const c = m.message?.content
  const text = typeof c === 'string' ? c : blocks(m).find(b => b.type === 'text')?.text
  // Notifications and slash commands arrive wrapped in tags; they are not something the person typed.
  if (!text || text.trimStart().startsWith('<')) return undefined
  return clip(text.replace(/\s+/g, ' '), 200)
}

/** Only the short string and number fields, so the output stays small. */
function slimInput(input) {
  if (!input || typeof input !== 'object') return {}
  const out = {}
  for (const [k, v] of Object.entries(input).slice(0, 24)) {
    if (Object.keys(out).length >= INPUT_KEYS) break
    if (typeof v === 'string') out[k] = clip(v, 400)
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v
    else if (k === 'questions' && Array.isArray(v))
      out.questions = v.slice(0, 4).map(q => ({
        question: clip(q?.question, 300),
        header: clip(q?.header, 40),
        options: Array.isArray(q?.options) ? q.options.slice(0, 6).map(o => clip(o?.label, 60)) : [],
      }))
  }
  return out
}

/** Replays task-list calls: a full `items` list, then `advance`, `done` and `start` updates. */
function replayPlan(calls) {
  let items = null
  for (const input of calls) {
    if (Array.isArray(input.items)) {
      items = input.items.map(i => ({ content: clip(String(i.content ?? ''), 140), status: i.status ?? 'pending' }))
      continue
    }
    if (!items) continue
    if (input.advance) {
      const cur = items.findIndex(i => i.status === 'in_progress')
      if (cur >= 0) items[cur].status = 'completed'
      const next = items.findIndex((i, n) => n > cur && i.status === 'pending')
      if (next >= 0) items[next].status = 'in_progress'
    }
    for (const n of Array.isArray(input.done) ? input.done : []) if (items[n - 1]) items[n - 1].status = 'completed'
    if (typeof input.start === 'number' && items[input.start - 1]) {
      for (const i of items) if (i.status === 'in_progress') i.status = 'completed'
      items[input.start - 1].status = 'in_progress'
    }
  }
  return items
}

/** The current turn, read from the end of the transcript. */
export function readTurn(text, whole) {
  const lines = text.split('\n')
  const msgs = []
  for (const line of lines) {
    if (!line) continue
    try {
      msgs.push(JSON.parse(line))
    } catch {}
  }
  const starts = []
  for (let i = msgs.length - 1; i >= 0 && starts.length < 4; i--) if (isPrompt(msgs[i])) starts.push(i)
  if (!starts.length && !whole) return undefined // the turn began before this window
  let start = starts[0] ?? -1
  // A turn a notification started and that left nothing behind: show the one before it.
  for (let k = 0; k + 1 < starts.length; k++) {
    const i = starts[k]
    const quiet = promptText(msgs[i]) === undefined && !msgs.slice(i + 1).some(m => m.type === 'assistant' && blocks(m).some(b => (b.type === 'text' && b.text?.trim()) || b.type === 'tool_use'))
    if (!quiet || i !== start) break
    start = starts[k + 1]
  }
  const turn = msgs.slice(start + 1)
  const at = m => (m?.timestamp ? Date.parse(m.timestamp) : undefined)

  // Task list: replay from the last full list, wherever it was; shown only when this turn touched it.
  const planCalls = []
  let planInTurn = false
  msgs.forEach((m, idx) => {
    if (m.type !== 'assistant') return
    for (const b of blocks(m))
      if (b.type === 'tool_use' && PLAN_TOOL.test(b.name ?? '')) {
        planCalls.push(b.input ?? {})
        if (idx > start) planInTurn = true
      }
  })
  const fullAt = planCalls.map(c => Array.isArray(c.items)).lastIndexOf(true)
  let plan = planInTurn && fullAt >= 0 ? replayPlan(planCalls.slice(fullAt)) : null

  let wrap = null
  let lastText
  const pending = new Map()
  for (const m of turn) {
    for (const b of blocks(m)) {
      if (m.type === 'assistant' && b.type === 'text' && b.text?.trim()) lastText = { text: clip(b.text), at: at(m) }
      if (m.type === 'assistant' && b.type === 'tool_use') {
        if (WRAP_TOOL.test(b.name ?? '')) {
          const w = b.input ?? {}
          wrap = {
            recap: clip(w.recap),
            ask: clip(w.ask, 200),
            blocked: w.blocked === true,
            actions: Array.isArray(w.actions) ? w.actions.slice(0, 3).map(a => clip(a?.label ?? a?.action, 40)).filter(Boolean) : [],
            at: at(m),
          }
          if (plan) plan = plan.map(i => ({ ...i, status: 'completed' }))
        } else pending.set(b.id, { id: b.id, name: b.name, input: slimInput(b.input), at: at(m), agent: !!m.isSidechain })
      }
      if (b.type === 'tool_result') pending.delete(b.tool_use_id)
    }
  }
  const prompt = start >= 0 ? msgs[start] : undefined
  const lastAt = at(msgs.findLast(m => m.timestamp))
  return {
    promptAt: at(prompt),
    prompt: prompt ? promptText(prompt) : undefined,
    plan,
    wrap,
    lastText,
    unanswered: [...pending.values()].slice(-3),
    lastAt,
  }
}

function scanSession(config, status) {
  const path = transcriptPath(config, status)
  if (!path) return undefined // a session nothing was typed in yet
  let turn
  for (const size of [FIRST_WINDOW, LAST_WINDOW]) {
    const { text, whole } = tail(path, size)
    turn = readTurn(text, whole)
    if (turn || whole) break
  }
  if (!turn) {
    // A turn longer than the window: read the window as the turn so far.
    const { text } = tail(path, LAST_WINDOW)
    turn = readTurn(text, true)
  }
  const live = readJson(join(config, 'tasklist', 'live', `${status.sessionId}.json`))
  return {
    sessionId: status.sessionId,
    transcript: path,
    hostSessionId: typeof status.hostSessionId === 'string' ? status.hostSessionId : undefined,
    pid: status.pid,
    name: clip(status.name, 120),
    cwd: status.cwd,
    entrypoint: status.entrypoint,
    status: status.status ?? 'idle',
    waitingFor: clip(status.waitingFor, 120),
    statusAt: status.statusUpdatedAt ?? status.updatedAt,
    startedAt: status.startedAt,
    ...turn,
    approvals: Array.isArray(live?.approvals) ? live.approvals.slice(0, 4) : [],
  }
}

export function scan(opts) {
  const dir = join(opts.config, 'sessions')
  const sessions = []
  const errors = []
  let files = []
  try {
    files = readdirSync(dir).filter(f => f.endsWith('.json'))
  } catch {}
  for (const f of files) {
    const status = readJson(join(dir, f))
    if (!status?.sessionId || status.spare === true) continue
    if (opts.pidCheck && typeof status.pid === 'number' && !isAlive(status.pid)) continue
    try {
      const s = scanSession(opts.config, status)
      if (s) sessions.push(s)
    } catch (err) {
      errors.push(`${status.name ?? status.sessionId}: ${err?.message ?? err}`)
    }
  }
  return { now: Date.now(), platform: process.platform, sessions, errors }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(`${JSON.stringify(scan(args(process.argv.slice(2))))}\n`)
}
