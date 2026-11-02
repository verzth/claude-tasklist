// Turns the scan into the items the pane draws. Pure functions, no engine calls.

import type { Item, Kind, LaterEntry, LiveApproval, Notify, PlanItem, Prefs, ReplyText, ScannedSession, Shared, ToolUse } from '../types'

const HOUR = 60 * 60 * 1000
/** The ranges Done recently cycles through, in hours. */
export const HISTORY_CHOICES = [6, 24, 72, 168]
export const historyLabel = (h: number) => (h < 48 ? `${h} h` : `${Math.round(h / 24)} days`)
export const nextHistory = (h: number) => HISTORY_CHOICES[(HISTORY_CHOICES.indexOf(h) + 1) % HISTORY_CHOICES.length] ?? 24
const ATTENTION: Kind[] = ['approval', 'decision', 'blocked']

export const DEFAULT_PREFS: Prefs = { ignored: {}, clearedAt: 0, showIgnored: false, expanded: {}, folded: {}, notify: 'all', historyHours: 24, later: [] }

// ---------- settings shared by every session ----------

export const sharedOf = (p: Prefs): Shared => ({ ignored: p.ignored, clearedAt: p.clearedAt, notify: p.notify, historyHours: p.historyHours, later: p.later })

const DAY = 24 * HOUR
/** Later entries kept at most; entries marked done are kept as long as Done recently can reach. */
export const LATER_MAX = 100
export const pruneLater = (later: LaterEntry[], now: number) =>
  later.filter(l => l.doneAt === undefined || now - l.doneAt < 7 * DAY).slice(-LATER_MAX)

/** The id of a listed option: the same text from the same session is the same entry. */
export function laterId(sessionId: string, text: string): string {
  let h = 5381
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0
  return `${sessionId}:${h.toString(36)}`
}

export const sameShared = (a: Prefs, b: Prefs) =>
  a.clearedAt === b.clearedAt &&
  a.notify === b.notify &&
  a.historyHours === b.historyHours &&
  JSON.stringify(a.later) === JSON.stringify(b.later) &&
  JSON.stringify(Object.entries(a.ignored).sort()) === JSON.stringify(Object.entries(b.ignored).sort())

/** The shared settings file, checked field by field: anything malformed is left out. */
export function readShared(raw: unknown): (Partial<Shared> & { updatedAt: number }) | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  if (typeof r.updatedAt !== 'number' || !Number.isFinite(r.updatedAt)) return undefined
  const out: Partial<Shared> & { updatedAt: number } = { updatedAt: r.updatedAt }
  if (r.ignored && typeof r.ignored === 'object' && !Array.isArray(r.ignored))
    out.ignored = Object.fromEntries(Object.entries(r.ignored as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string'))
  if (typeof r.clearedAt === 'number' && Number.isFinite(r.clearedAt)) out.clearedAt = r.clearedAt
  if (r.notify === 'all' || r.notify === 'important' || r.notify === 'off') out.notify = r.notify
  if (typeof r.historyHours === 'number' && HISTORY_CHOICES.includes(r.historyHours)) out.historyHours = r.historyHours
  if (Array.isArray(r.later)) out.later = r.later.filter(isLaterEntry).slice(-LATER_MAX)
  return out
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const isOptStr = (v: unknown) => v === undefined || typeof v === 'string'
function isLaterEntry(v: unknown): v is LaterEntry {
  if (!v || typeof v !== 'object') return false
  const l = v as Record<string, unknown>
  return (
    typeof l.id === 'string' &&
    typeof l.text === 'string' &&
    typeof l.sessionId === 'string' &&
    typeof l.name === 'string' &&
    isNum(l.at) &&
    isOptStr(l.cwd) &&
    isOptStr(l.hostSessionId) &&
    (l.doneAt === undefined || isNum(l.doneAt))
  )
}

const firstLine = (s: unknown, n = 160) => {
  if (typeof s !== 'string') return undefined
  const line = s.trim().split('\n')[0] ?? ''
  return line.length > n ? `${line.slice(0, n - 1)}…` : line
}

/** `mcp__server__tool_name` -> `server · tool name` */
export function toolLabel(tool: string): string {
  const m = /^mcp__(.+?)__(.+)$/.exec(tool)
  if (!m?.[1] || !m[2]) return tool
  const server = m[1].replace(/^plugin[_-]|^[0-9a-f]{8}-[0-9a-f-]{27}$/, '') || 'connector'
  return `${server} · ${m[2].replace(/_/g, ' ')}`
}

/** A one-line "what it wants to do" and, where the tool gives one, why. */
export function describeTool(tool: string, input: Record<string, unknown>): { title: string; body: string } {
  const why = firstLine(input.description, 240)
  switch (tool) {
    case 'Bash':
    case 'PowerShell':
      return { title: `Allow: ${firstLine(input.command) ?? 'a shell command'}`, body: why ?? 'Claude wants to run a shell command.' }
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'NotebookEdit':
      return { title: `Allow: ${tool === 'Write' ? 'write' : 'edit'} ${shortPath(String(input.file_path ?? input.notebook_path ?? ''))}`, body: why ?? 'Claude wants to change a file.' }
    case 'Read':
      return { title: `Allow: read ${shortPath(String(input.file_path ?? ''))}`, body: why ?? 'Claude wants to read a file outside the allowed folders.' }
    case 'WebFetch':
      return { title: `Allow: fetch ${firstLine(input.url) ?? 'a web page'}`, body: why ?? 'Claude wants to fetch a web page.' }
    case 'ExitPlanMode':
      return { title: 'Approve the plan', body: firstLine(input.plan, 240)?.replace(/^#+\s*/, '') ?? 'Claude has a plan ready for review.' }
    default: {
      const arg = Object.entries(input).find(([k, v]) => typeof v === 'string' && k !== 'description')?.[1]
      return { title: `Allow: ${toolLabel(tool)}${arg ? ` · ${firstLine(arg, 80)}` : ''}`, body: why ?? `Claude wants to use ${toolLabel(tool)}.` }
    }
  }
}

export function shortPath(p: string | undefined, home?: string): string {
  if (!p) return ''
  if (home && (p === home || p.startsWith(`${home}/`))) return `~${p.slice(home.length)}`
  return p.replace(/^\/(Users|home)\/[^/]+(?=\/|$)/, '~')
}

const isQuestion = (t: ToolUse) => t.name === 'AskUserQuestion'
const isPlanApproval = (t: ToolUse) => t.name === 'ExitPlanMode'

function questionItem(t: ToolUse): Pick<Item, 'title' | 'body' | 'options'> {
  const qs = (t.input.questions as { question?: string; header?: string; options?: string[] }[] | undefined) ?? []
  const q = qs[0]
  return {
    title: q?.question ?? 'Claude has a question for you',
    body: qs.length > 1 ? `${qs.length} questions in this prompt.` : q?.header,
    options: q?.options?.filter(Boolean) ?? [],
  }
}

/** Modes in which an ask reaches nobody: bypassPermissions allows the call, dontAsk refuses it. */
const NOBODY_ASKED = new Set(['bypassPermissions', 'dontAsk'])

/**
 * Approvals still open: the newest first; ones from before this turn are stale, and none
 * while the session's mode settles its asks alone (an ask the host answered by itself).
 */
function openApprovals(s: ScannedSession): LiveApproval[] {
  if (NOBODY_ASKED.has(s.permissionMode ?? '')) return []
  return s.approvals.filter(a => a.at >= (s.promptAt ?? 0)).sort((a, b) => b.at - a.at)
}

const isOwnBookkeeping = (t: ToolUse) => /(^|__)(update_plan|wrap_up)$/.test(t.name)

/** The tool call a working session has in flight, in a few words: "Bash · pnpm test". */
export function describeActivity(unanswered: ToolUse[] | undefined): string | undefined {
  const t = [...(unanswered ?? [])].reverse().find(u => !isQuestion(u) && !isPlanApproval(u) && !isOwnBookkeeping(u))
  if (!t) return undefined
  const i = t.input
  const what =
    firstLine(i.description, 80) ??
    firstLine(i.command, 80) ??
    (typeof i.file_path === 'string' ? shortPath(i.file_path) : undefined) ??
    firstLine(i.url, 80) ??
    firstLine(i.pattern, 60) ??
    firstLine(i.prompt, 60)
  const name = t.name === 'Agent' || t.name === 'Task' ? 'Subagent' : toolLabel(t.name)
  return what ? `${name} · ${what}` : name
}

/** `[label](link)` -> label */
const unlink = (s: string | undefined) => s?.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')

/** A reply as a card's body: its opening, on one line, without the line already shown as the title. */
function replyBody(text: string | undefined, ask: string, listed?: boolean): string | undefined {
  const flat = (text ?? '')
    .split('\n')
    .map(l => l.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\*\*|`/g, '').trim())
    .filter(l => l && l.replace(/^(#+|[-*•]|\d+[.)])\s*/, '') !== ask && !(listed && /^\d+[.)]\s/.test(l)))
    .join(' · ')
  return flat ? (flat.length > 240 ? `${flat.slice(0, 239)}…` : flat) : undefined
}

/**
 * An ask a session passed on from another one it links to, such as the session it started,
 * is settled once that session moved on: the person answered it there, or it shows its own card.
 */
function passedOnAndSettled(reply: ReplyText, find: ((hostId: string) => ScannedSession | undefined) | undefined, selfId: string): boolean {
  if (!reply.about?.length || !find) return false
  return reply.about.some(id => {
    const other = find(id)
    if (!other) return false
    if ((other.promptAt ?? 0) > (reply.at ?? 0)) return true
    return ATTENTION.includes(classify(other, selfId).kind)
  })
}

/** What one session needs, or what it is doing. `find` looks up another session by its desktop id. */
export function classify(s: ScannedSession, selfId: string, find?: (hostId: string) => ScannedSession | undefined): Item {
  const base = {
    id: s.sessionId,
    sessionId: s.sessionId,
    hostSessionId: s.hostSessionId,
    name: s.name || shortPath(s.cwd) || 'Session',
    cwd: s.cwd,
    isSelf: s.sessionId === selfId,
  }
  const working = s.status !== 'idle'
  const unanswered = s.unanswered ?? []

  if (working) {
    const question = unanswered.find(isQuestion)
    if (question)
      return { ...base, kind: 'decision', ...questionItem(question), at: question.at, fingerprint: `q:${question.id ?? question.at}` }
    const approval = openApprovals(s)[0]
    if (approval) {
      const kind: Kind = approval.tool === 'AskUserQuestion' ? 'decision' : 'approval'
      const text = kind === 'decision' ? questionItem({ name: approval.tool, input: approval.input }) : describeTool(approval.tool, approval.input)
      return { ...base, kind, ...text, at: approval.at, fingerprint: `a:${approval.toolUseId}` }
    }
    const plan = unanswered.find(isPlanApproval)
    if (plan) return { ...base, kind: 'approval', ...describeTool(plan.name, plan.input), at: plan.at, fingerprint: `p:${plan.id ?? plan.at}` }
    if (s.status === 'waiting')
      return {
        ...base,
        kind: 'approval',
        title: s.waitingFor ? s.waitingFor.charAt(0).toUpperCase() + s.waitingFor.slice(1) : 'Waiting for you',
        body: 'The session shows a prompt and waits for your answer.',
        at: s.statusAt,
        fingerprint: `w:${s.statusAt}`,
      }
    return {
      ...base,
      kind: 'running',
      title: base.name,
      body: s.plan?.length ? undefined : s.prompt,
      steps: s.plan ?? undefined,
      activity: describeActivity(unanswered),
      at: s.promptAt ?? s.statusAt,
      fingerprint: `r:${s.promptAt}`,
    }
  }

  const w = s.wrap
  const reply = s.lastText
  // The numbered list the turn's last reply ended with.
  const listed = reply?.options?.length ? { listed: reply.options } : {}
  if (w?.blocked)
    return { ...base, kind: 'blocked', title: w.ask ?? 'Blocked until you answer', body: w.recap, options: w.actions, ...listed, at: w.at, fingerprint: `b:${w.at}` }
  if (w?.ask) return { ...base, kind: 'decision', title: w.ask, body: w.recap, options: w.actions, ...listed, at: w.at, fingerprint: `d:${w.at}` }
  // A plain reply (no next-step box) that asks something or lists decisions for the person.
  if (!w && reply?.ask && !passedOnAndSettled(reply, find, selfId))
    return { ...base, kind: 'decision', title: reply.ask, body: replyBody(reply.text, reply.ask, !!reply.options?.length), ...listed, at: reply.at, fingerprint: `t:${reply.at}` }
  const at = w?.at ?? s.lastText?.at ?? s.lastAt ?? s.statusAt
  return {
    ...base,
    kind: 'done',
    title: base.name,
    prompt: s.prompt,
    body: w?.recap ?? unlink(s.lastText?.text?.split('\n')[0]),
    steps: s.plan ?? undefined,
    at,
    fingerprint: `f:${at}`,
  }
}

export type View = {
  attention: Item[]
  /** Kept for later and not done yet, the oldest first. */
  later: Item[]
  ignored: Item[]
  running: Item[]
  done: Item[]
  all: Item[]
}

const newest = (a: Item, b: Item) => (b.at ?? 0) - (a.at ?? 0)
const oldest = (a: Item, b: Item) => (a.at ?? 0) - (b.at ?? 0)

/** The tasks a session finished before its current one, as Done rows. */
export function pastItems(s: ScannedSession, selfId: string): Item[] {
  const name = s.name || shortPath(s.cwd) || 'Session'
  return (s.history ?? []).map(h => {
    const at = h.endAt ?? h.wrap?.at ?? h.promptAt
    return {
      id: `${s.sessionId}@${h.promptAt ?? at}`,
      sessionId: s.sessionId,
      hostSessionId: s.hostSessionId,
      kind: 'done' as const,
      title: name,
      body: h.wrap?.recap ?? unlink(h.lastText?.text?.split('\n')[0]),
      prompt: h.prompt,
      name,
      cwd: s.cwd,
      at,
      steps: h.plan ?? undefined,
      fingerprint: `f:${at}`,
      isSelf: s.sessionId === selfId,
    }
  })
}

/** Later entries as rows: open ones (kind idle) for the Later list, done ones for Done recently. */
export function laterItems(later: LaterEntry[], selfId: string): Item[] {
  return later.map(l => ({
    id: `later-${l.id}`,
    laterId: l.id,
    sessionId: l.sessionId,
    hostSessionId: l.hostSessionId,
    kind: l.doneAt === undefined ? ('idle' as const) : ('done' as const),
    title: l.text,
    prompt: l.doneAt === undefined ? undefined : l.text,
    name: l.name,
    cwd: l.cwd,
    at: l.doneAt ?? l.at,
    fingerprint: `l:${l.id}`,
    isSelf: l.sessionId === selfId,
  }))
}

export function buildView(sessions: ScannedSession[], prefs: Prefs, selfId: string, now: number): View {
  const byHost = new Map(sessions.filter(s => s.hostSessionId).map(s => [s.hostSessionId!, s]))
  const find = (id: string) => byHost.get(id)
  const all = sessions.map(s => classify(s, selfId, find))
  const past = sessions.flatMap(s => pastItems(s, selfId))
  const needs = all.filter(i => ATTENTION.includes(i.kind))
  const isIgnored = (i: Item) => prefs.ignored[i.sessionId] === i.fingerprint
  return {
    // The longest waiting first: it has waited the longest.
    attention: needs.filter(i => !isIgnored(i)).sort(oldest),
    ignored: needs.filter(isIgnored).sort(oldest),
    running: all.filter(i => i.kind === 'running').sort(newest),
    // Every task finished in the last day, the current one of each session and the ones before it.
    later: laterItems(prefs.later ?? [], selfId).filter(i => i.kind === 'idle'),
    done: [...all.filter(i => i.kind === 'done'), ...past, ...laterItems(prefs.later ?? [], selfId).filter(i => i.kind === 'done')]
      .filter(i => (i.at ?? 0) > prefs.clearedAt && now - (i.at ?? 0) < (prefs.historyHours || 24) * HOUR)
      .sort(newest),
    all: [...all].sort(newest),
  }
}

/** "4 min", "2 h", "3 d" */
export function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s`
  const m = Math.round(s / 60)
  if (m < 60) return `${m} min`
  const h = Math.round(m / 60)
  if (h < 48) return `${h} h`
  return `${Math.round(h / 24)} d`
}

export function clock(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** "since 09:58" today, "since Oct 24" before. */
export function since(at: number, now: number): string {
  const same = new Date(at).toDateString() === new Date(now).toDateString()
  return same ? clock(at) : new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
}

export function stepSummary(steps: PlanItem[] | undefined): { index: number; total: number; current?: PlanItem; done: number } | undefined {
  if (!steps?.length) return undefined
  const cur = steps.findIndex(s => s.status === 'in_progress')
  const done = steps.filter(s => s.status === 'completed').length
  const index = cur >= 0 ? cur : Math.min(done, steps.length - 1)
  return { index, total: steps.length, current: steps[index], done }
}

const BAND_ORDER: Kind[] = ['approval', 'blocked', 'decision']

/** The line the band above the prompt shows: an approval first, as it holds a session up. */
export function bandText(items: Item[]): string | undefined {
  const first = [...items].sort((a, b) => BAND_ORDER.indexOf(a.kind) - BAND_ORDER.indexOf(b.kind))[0]
  if (!first) return undefined
  const what = first.kind === 'approval' ? 'waits for your approval' : first.kind === 'blocked' ? 'is blocked' : 'waits for a decision'
  return `${first.name} ${what}${items.length > 1 ? ` · ${items.length - 1} more` : ''}`
}

/**
 * The link the desktop app gives a session itself (`claude://claude.ai/epitaxy/local_…`).
 * Not `claude://code/continue?session=…`: the app treats that one as an OS entry point
 * and drops it without a word while those are off or not ready.
 */
export function sessionUrl(item: Pick<Item, 'hostSessionId'>): string | undefined {
  return item.hostSessionId && /^local_[A-Za-z0-9-]{1,64}$/.test(item.hostSessionId)
    ? `claude://claude.ai/epitaxy/${item.hostSessionId}`
    : undefined
}

/** The band's line while nothing needs you: what the newest working session is on. */
export function runningText(items: Item[]): string | undefined {
  const others = items.filter(i => i.kind === 'running' && !i.isSelf)
  const first = others[0]
  if (!first) return undefined
  const sum = stepSummary(first.steps)
  const what = sum?.current ? `step ${sum.index + 1}/${sum.total}: ${sum.current.content}` : first.activity ?? 'working'
  return `${others.length} running · ${first.name}: ${what}`
}

/**
 * What changed in other sessions between two scans, as toast lines: a new ask,
 * a finish, and (with notify "all") a step reached. The person's own session is left out.
 */
export function changes(prev: Item[], next: Item[], prefs: Pick<Prefs, 'ignored' | 'notify'>): string[] {
  if (prefs.notify === 'off') return []
  const before = new Map(prev.map(i => [i.sessionId, i]))
  const urgent: string[] = [] // what needs you comes first
  const out: string[] = []
  for (const i of next) {
    if (i.isSelf) continue
    const was = before.get(i.sessionId)
    if (ATTENTION.includes(i.kind)) {
      if (was?.fingerprint === i.fingerprint || prefs.ignored[i.sessionId] === i.fingerprint) continue
      const what = i.kind === 'approval' ? 'waits for your approval' : i.kind === 'blocked' ? 'is blocked' : 'asks you'
      urgent.push(`${i.name} ${what}: ${i.title}`)
    } else if (i.kind === 'done') {
      if (was && was.kind !== 'done') out.push(`✓ ${i.name} finished${i.body ? `: ${firstLine(i.body, 120)}` : ''}`)
    } else if (i.kind === 'running' && prefs.notify === 'all') {
      const now = stepSummary(i.steps)
      const then = was?.kind === 'running' ? stepSummary(was.steps) : undefined
      if (!was || was.kind === 'done') out.push(`▶ ${i.name} started${now?.current ? `: ${now.current.content}` : ''}`)
      else if (now?.current && (now.index !== then?.index || now.current.content !== then?.current?.content))
        out.push(`${i.name} · step ${now.index + 1}/${now.total}: ${now.current.content}`)
    }
  }
  return [...urgent, ...out]
}

export const NOTIFY_NEXT: Record<Notify, Notify> = { all: 'important', important: 'off', off: 'all' }
export const NOTIFY_LABEL: Record<Notify, string> = { all: 'Notify: every step', important: 'Notify: needs you & finished', off: 'Notify: off' }
