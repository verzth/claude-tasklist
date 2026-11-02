// Reads what Claude Code already writes on this machine: the status file of every
// running session, its transcript, and the approvals this plugin's hooks report.
// Each transcript is read once, then only what was appended since (the state per
// session is kept in memory by watch.mjs, on disk by scan.mjs), and remembered as
// tasks: one per prompt, with its task list, next-step box and last words.
//
// Sources, all local and read-only:
//   <config>/sessions/<pid>.json             status file per running session
//   <config>/projects/<slug>/<id>.jsonl      transcript
//   <config>/tasklist/live/<id>.json         approvals and progress reported by the mod
//   <config>/tasklist/settings.json          the pane's settings, shared by every session (passed through)
// Written: <config>/tasklist/cache/<id>.json, where scan.mjs keeps its place per transcript.

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const DAY = 24 * 60 * 60 * 1000
export const HISTORY_MS = DAY // how far back finished tasks are kept, unless the caller says otherwise
const HISTORY_CAP = 200 // tasks a state holds at most before trimming
// Tasks kept per session, and how far back the first read of a transcript may go, grow with the range.
const historyMax = ms => Math.min(150, 40 * Math.max(1, Math.ceil(ms / DAY)))
const backfillMax = ms => (ms > DAY ? 160 << 20 : 48 << 20)
const CHUNK = 2 << 20
const TEXT_MAX = 600
const INPUT_KEYS = 8
const PENDING_MAX = 10
const STATE_V = 6 // 3: plain replies are tasks too, and carry the line that asks; 4: and the numbered list they end with; 5: and the sessions that line links to; 6: the session's permission mode
const CACHE_STALE_MS = 2 * 24 * 60 * 60 * 1000

const PLAN_TOOL = /(^|__)update_plan$/
const WRAP_TOOL = /(^|__)wrap_up$/

export const defaultConfig = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')

export const clip = (s, n = TEXT_MAX) => {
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

/** Where a session's transcript is: the folder named after its cwd, else any project folder. */
function transcriptPath(config, session) {
  const projects = join(config, 'projects')
  const file = `${session.sessionId}.jsonl`
  const direct = join(projects, String(session.cwd ?? '').replace(/[^A-Za-z0-9]/g, '-'), file)
  if (existsSync(direct)) return direct
  try {
    for (const dir of readdirSync(projects)) {
      const p = join(projects, dir, file)
      if (existsSync(p)) return p
    }
  } catch {}
  return undefined
}

// ---------- reading a transcript, line by line ----------

const blocks = m => (Array.isArray(m?.message?.content) ? m.message.content : [])
const at = m => (m?.timestamp ? Date.parse(m.timestamp) : undefined)

/** A message the person (or another session, or a notification) sent: it starts a turn. */
export function isPrompt(m) {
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

/** One task-list call applied: a full `items` list, or `advance`, `done` and `start` updates. */
function applyPlan(items, input) {
  if (Array.isArray(input.items))
    return input.items.map(i => ({ content: clip(String(i.content ?? ''), 140), status: i.status ?? 'pending' }))
  if (!items) return null
  const next = items.map(i => ({ ...i }))
  if (input.advance) {
    const cur = next.findIndex(i => i.status === 'in_progress')
    if (cur >= 0) next[cur].status = 'completed'
    const after = next.findIndex((i, n) => n > cur && i.status === 'pending')
    if (after >= 0) next[after].status = 'in_progress'
  }
  for (const n of Array.isArray(input.done) ? input.done : []) if (next[n - 1]) next[n - 1].status = 'completed'
  if (typeof input.start === 'number' && next[input.start - 1]) {
    for (const i of next) if (i.status === 'in_progress') i.status = 'completed'
    next[input.start - 1].status = 'in_progress'
  }
  return next
}

// ---------- does a reply ask something of the person? ----------

// Wording that hands a decision or an answer back to the person, in English and Indonesian.
const ASK_WORDS = [
  /\bkeputusan\b/i,
  /\bdecide\b/i,
  /\bdecisions?\s+(for you|needed|from you|you need)\b/i,
  /\byour (decision|call|approval|go-ahead|input|answer)\b/i,
  /\bneeds? you\b/i,
  /\bneeds? your\b/i,
  /\bwaiting (on|for) you\b/i,
  /\b(let me know|please (confirm|choose|pick|decide))\b/i,
  /\b(butuh|perlu|menunggu|tunggu) (persetujuan|konfirmasi|jawaban|pilihan)\b/i,
  /\b(silakan|tolong|mohon) (pilih|konfirmasi|putuskan|jawab)\b/i,
]

const plainLine = line =>
  line
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') // [label](link) -> label
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*|__/g, '')
    .replace(/^\s*(#+|[-*•]|\d+[.)])\s*/, '')
    .trim()

/**
 * The line of a reply that asks the person something: a question in its last few lines,
 * else the first line with asking or deciding wording. Code is left out.
 */
export function askLine(text) {
  return askOf(text)?.line
}

/**
 * The asking line, and the desktop sessions it links to (`[name](#local_…)`): a reply that
 * passes on another session's ask, such as a session reporting what the one it started waits for.
 */
export function askOf(text) {
  if (typeof text !== 'string') return undefined
  const raw = text
    .replace(/```[\s\S]*?(```|$)/g, '')
    .split('\n')
    .map(l => ({ raw: l, line: plainLine(l) }))
    .filter(l => l.line)
  const found = raw.slice(-3).findLast(l => /\?[)"'”’*_]*$/.test(l.line)) ?? raw.find(l => ASK_WORDS.some(w => w.test(l.line)))
  if (!found) return undefined
  const about = [...new Set([...found.raw.matchAll(/\]\(#(local_[A-Za-z0-9-]{1,64})\)/g)].map(m => m[1]))]
  return { line: clip(found.line, 200), ...(about.length ? { about } : {}) }
}

const OPTION_MAX = 8
const AFTER_LIST_MAX = 4 // lines a reply may say after its list for the list to count as its last words

/**
 * The numbered list a reply ends with: the options or follow-ups it leaves the person, such as
 * "1. Fix the band  2. Add a test". A list followed by more than a few lines is part of the
 * explanation, not what is left to do, and is left out. Code is left out.
 */
export function optionLines(text) {
  if (typeof text !== 'string') return []
  const lines = text
    .replace(/```[\s\S]*?(```|$)/g, '')
    .split('\n')
    .filter(l => l.trim())
  let end = -1
  for (let n = lines.length - 1; n >= 0 && n >= lines.length - 1 - AFTER_LIST_MAX - 6; n--)
    if (/^\s{0,3}\d+[.)]\s+\S/.test(lines[n])) {
      end = n
      break
    }
  if (end < 0 || lines.length - 1 - end > AFTER_LIST_MAX) return []
  // Walk up the list: its items, and the lines that continue an item (indented or bulleted under it).
  const items = []
  for (let n = end; n >= 0; n--) {
    const m = /^\s{0,3}(\d+)[.)]\s+(.*)$/.exec(lines[n])
    if (m) items.unshift({ num: Number(m[1]), text: m[2] })
    else if (!/^\s{2,}\S|^\s*[-*•]\s/.test(lines[n])) break
  }
  // Only a list counted 1, 2, 3…: a stray "2024." or a single line is not a list of options.
  if (items.length < 2 || items.some((it, i) => it.num !== items[0].num + i) || items[0].num !== 1) return []
  return items
    .slice(0, OPTION_MAX)
    .map(it => clip(plainLine(it.text).replace(/:$/, ''), 160))
    .filter(Boolean)
}

const allDone = items => items?.map(i => ({ ...i, status: 'completed' })) ?? null

export const newState = (path, historyMs = HISTORY_MS) => ({ v: STATE_V, path, historyMs, offset: 0, plan: null, open: null, history: [] })

function newTurn(m) {
  const prompt = m ? promptText(m) : undefined
  return { promptAt: at(m), prompt, quiet: !!m && prompt === undefined, active: false, plan: null, planTouched: false, wrap: null, lastText: null, pending: {}, lastAt: at(m) }
}

/** A task worth remembering once its turn is over: it kept a task list, ended with a next-step box, or replied. */
function closeTurn(state) {
  const t = state.open
  state.open = null
  if (!t || !(t.wrap || t.planTouched || t.lastText)) return
  state.history.push({ promptAt: t.promptAt, prompt: t.prompt, plan: t.plan, wrap: t.wrap, lastText: t.lastText, endAt: t.wrap?.at ?? t.lastAt })
  if (state.history.length > HISTORY_CAP) state.history = state.history.slice(-HISTORY_CAP / 2)
}

export function applyLine(state, m) {
  // Each prompt line records the mode the session was in: bypassPermissions and dontAsk settle asks alone.
  if (typeof m?.permissionMode === 'string' && m.permissionMode) state.mode = m.permissionMode
  if (isPrompt(m)) {
    // Only what the person typed starts a task: a background task's notification or a
    // peer's message arrives wrapped in tags and continues the task it belongs to.
    if (promptText(m) !== undefined || !state.open) {
      closeTurn(state)
      state.open = newTurn(m)
    } else state.open.lastAt = at(m) ?? state.open.lastAt
    return
  }
  if (!state.open) state.open = newTurn(null) // the transcript was read from the middle of a turn
  const t = state.open
  const when = at(m)
  if (when) t.lastAt = when
  for (const b of blocks(m)) {
    if (m.type === 'assistant' && b.type === 'text' && b.text?.trim()) {
      const asked = askOf(b.text)
      const options = optionLines(b.text)
      t.lastText = {
        text: clip(b.text),
        at: when,
        ...(asked ? { ask: asked.line } : {}),
        ...(asked?.about ? { about: asked.about } : {}),
        ...(options.length ? { options } : {}),
      }
      t.active = true
    }
    if (m.type === 'assistant' && b.type === 'tool_use') {
      t.active = true
      const name = b.name ?? ''
      if (PLAN_TOOL.test(name)) {
        state.plan = applyPlan(state.plan, b.input ?? {})
        t.planTouched = true
        t.plan = state.plan
      } else if (WRAP_TOOL.test(name)) {
        const w = b.input ?? {}
        t.wrap = {
          recap: clip(w.recap),
          ask: clip(w.ask, 200),
          blocked: w.blocked === true,
          actions: Array.isArray(w.actions) ? w.actions.slice(0, 3).map(a => clip(a?.label ?? a?.action, 40)).filter(Boolean) : [],
          at: when,
        }
        state.plan = allDone(state.plan)
        if (t.plan) t.plan = allDone(t.plan)
      } else {
        t.pending[b.id] = { id: b.id, name, input: slimInput(b.input), at: when, agent: !!m.isSidechain }
        const ids = Object.keys(t.pending)
        if (ids.length > PENDING_MAX) delete t.pending[ids[0]]
      }
    }
    if (b.type === 'tool_result') delete t.pending[b.tool_use_id]
  }
}

/** Applies every whole line of `text`. */
export function applyText(state, text) {
  for (const line of text.split('\n')) {
    if (!line) continue
    let m
    try {
      m = JSON.parse(line)
    } catch {
      continue
    }
    applyLine(state, m)
  }
  return state
}

function readRange(path, start, end) {
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(end - start)
    readSync(fd, buf, 0, buf.length, start)
    return buf
  } finally {
    closeSync(fd)
  }
}

/** Where to start the first read: `historyMs` back, at a line start, and not too far into a huge file. */
function backfillStart(path, size, now, historyMs) {
  let start = Math.max(0, size - CHUNK)
  while (start > 0 && size - start < backfillMax(historyMs)) {
    const head = readRange(path, start, Math.min(size, start + 65536)).toString('utf8')
    const line = head.slice(head.indexOf('\n') + 1).split('\n').find(l => l.includes('"timestamp"'))
    const ts = line ? Date.parse(/"timestamp":"([^"]+)"/.exec(line)?.[1] ?? '') : NaN
    if (Number.isFinite(ts) && now - ts > historyMs) break
    start = Math.max(0, start - CHUNK)
  }
  if (start === 0) return 0
  const head = readRange(path, start, Math.min(size, start + 65536))
  const nl = head.indexOf(0x0a)
  return nl < 0 ? size : start + nl + 1
}

/** Reads what was appended to the transcript since `state.offset`; a shorter file starts over. */
export function advance(state, path, now, historyMs = HISTORY_MS) {
  // A state read for a shorter range has not seen far enough back: read again.
  const fits = state && state.v === STATE_V && state.path === path && (state.historyMs ?? HISTORY_MS) >= historyMs
  let s = fits ? state : newState(path, historyMs)
  const size = statSync(path).size
  if (size < s.offset) s = newState(path, historyMs)
  if (s.offset === 0 && size > 0) s.offset = backfillStart(path, size, now, historyMs)
  if (size > s.offset) {
    const buf = readRange(path, s.offset, size)
    const last = buf.lastIndexOf(0x0a)
    if (last >= 0) {
      applyText(s, buf.subarray(0, last + 1).toString('utf8'))
      s.offset += last + 1
    }
  }
  // Trimmed to the range the state was read for: a shorter range is filtered again in view().
  const keep = s.historyMs ?? HISTORY_MS
  s.history = s.history.filter(h => now - (h.endAt ?? h.promptAt ?? 0) < keep).slice(-historyMax(keep))
  return s
}

/** The current turn and the tasks finished before it, as the pane reads them. */
export function view(state, now = Date.now(), historyMs = state.historyMs ?? HISTORY_MS) {
  let t = state.open
  let history = state.history.filter(h => now - (h.endAt ?? h.promptAt ?? 0) < historyMs).slice(-historyMax(historyMs))
  // A turn a notification started and that left nothing behind: show the task before it.
  if (t?.quiet && !t.active && history.length) {
    const last = history.at(-1)
    history = history.slice(0, -1)
    t = { ...last, pending: {}, lastAt: last.endAt }
  }
  return {
    ...(state.mode ? { permissionMode: state.mode } : {}),
    promptAt: t?.promptAt,
    prompt: t?.prompt,
    plan: t?.planTouched || t?.plan ? t.plan : null,
    wrap: t?.wrap ?? null,
    lastText: t?.lastText ?? undefined,
    unanswered: Object.values(t?.pending ?? {}).slice(-3),
    lastAt: t?.lastAt,
    history: history.map(h => ({ promptAt: h.promptAt, prompt: h.prompt, plan: h.plan, wrap: h.wrap, lastText: h.lastText, endAt: h.endAt })),
  }
}

/** Kept for tests and simple callers: the view of a whole transcript text. */
export const readTurn = text => view(applyText(newState(''), text), Date.now(), Number.POSITIVE_INFINITY)

// ---------- the scan ----------

/** Per-session state kept on disk between one-shot scans. */
export function diskStore(config) {
  const dir = join(config, 'tasklist', 'cache')
  return {
    get: id => readJson(join(dir, `${id}.json`)),
    set: (id, state) => {
      mkdirSync(dir, { recursive: true })
      const tmp = join(dir, `.${id}.${process.pid}.tmp`)
      writeFileSync(tmp, JSON.stringify(state))
      renameSync(tmp, join(dir, `${id}.json`))
    },
    /** Drops the places kept for sessions gone for two days. */
    prune: (keep, now) => {
      try {
        for (const f of readdirSync(dir)) {
          if (!f.endsWith('.json') || keep.has(f.slice(0, -5))) continue
          const p = join(dir, f)
          if (now - statSync(p).mtimeMs > CACHE_STALE_MS) unlinkSync(p)
        }
      } catch {}
    },
  }
}

export function memoryStore() {
  const map = new Map()
  return { get: id => map.get(id), set: (id, s) => map.set(id, s), prune: keep => [...map.keys()].forEach(k => keep.has(k) || map.delete(k)) }
}

export function scan({ config = defaultConfig(), pidCheck = true, store = memoryStore(), now = Date.now(), historyMs = HISTORY_MS } = {}) {
  const dir = join(config, 'sessions')
  const sessions = []
  const errors = []
  const seen = new Set()
  let files = []
  try {
    files = readdirSync(dir).filter(f => f.endsWith('.json'))
  } catch {}
  for (const f of files) {
    const status = readJson(join(dir, f))
    if (!status?.sessionId || status.spare === true) continue
    if (pidCheck && typeof status.pid === 'number' && !isAlive(status.pid)) continue
    try {
      const path = transcriptPath(config, status)
      if (!path) continue // a session nothing was typed in yet
      seen.add(status.sessionId)
      const before = store.get(status.sessionId)
      const state = advance(before, path, now, historyMs)
      if (state !== before || state.offset !== before?.offset) store.set(status.sessionId, state)
      const live = readJson(join(config, 'tasklist', 'live', `${status.sessionId}.json`))
      sessions.push({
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
        ...view(state, now, historyMs),
        approvals: Array.isArray(live?.approvals) ? live.approvals.slice(0, 4) : [],
      })
    } catch (err) {
      errors.push(`${status.name ?? status.sessionId}: ${err?.message ?? err}`)
    }
  }
  store.prune?.(seen, now)
  // Passed through as is, so a pane follows a setting changed in another session; the mod checks it.
  const settings = readJson(join(config, 'tasklist', 'settings.json'))
  return { now, platform: process.platform, historyMs, sessions, errors, ...(settings && typeof settings === 'object' ? { settings } : {}) }
}

export function parseArgs(argv) {
  const out = { config: defaultConfig(), pidCheck: true }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config') out.config = argv[++i]
    else if (argv[i] === '--no-pid-check') out.pidCheck = false
    else if (argv[i] === '--history-hours') {
      const h = Number(argv[++i])
      if (Number.isFinite(h) && h > 0) out.historyMs = Math.min(h, 24 * 31) * 60 * 60 * 1000
    }
  }
  return out
}
