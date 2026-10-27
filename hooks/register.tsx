import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderChildren } from 'claude-code'

import type { Item, LaterEntry, LiveApproval, Prefs, Scan, Tab } from '../types'
import { band } from './band'
import {
  ago,
  bandText,
  buildView,
  changes,
  clock,
  continueUrl,
  DEFAULT_PREFS,
  historyLabel,
  laterId,
  nextHistory,
  NOTIFY_LABEL,
  NOTIFY_NEXT,
  pruneLater,
  readShared,
  runningText,
  sameShared,
  sharedOf,
  shortPath,
  since,
  stepSummary,
} from './model'

const PANE = 'tasklist'
const TICK_MS = 2_000 // how often the session files are checked for a change (a directory listing, no scan)
const BUSY_EVERY_MS = 5_000 // pane open and a session working: steps move without any status change
const IDLE_EVERY_MS = 60_000 // otherwise a full scan at least this often
const SCAN_TIMEOUT_MS = 15_000
const DONE_SHOWN = 10 // Done recently shows this many tasks before "Show more"

const scanState = atom({ plugin: 'tasklist', key: 'scan' } as const, null)
const scanError = atom({ plugin: 'tasklist', key: 'scanError' } as const, null)
const tab = atom({ plugin: 'tasklist', key: 'tab' } as const, 'overview')
const prefs = atom({ plugin: 'tasklist', key: 'prefs' } as const, DEFAULT_PREFS)
const refreshing = atom({ plugin: 'tasklist', key: 'refreshing' } as const, false)
const selfId = atom({ plugin: 'tasklist', key: 'selfId' } as const, '')

let isOpen = false
let lastScanAt = 0
let lastSignature = ''
let scanning: Promise<void> | undefined
let timer: { cancel: () => void } | undefined
let home = ''
let configDir = ''
let ownId = ''
const pending = new Map<string, LiveApproval>()
let progressAt = 0
// The session's permission mode, as the classic hook events report it. In these modes an
// "ask" verdict reaches nobody: bypassPermissions allows the call, dontAsk refuses it.
const NOBODY_ASKED = new Set(['bypassPermissions', 'dontAsk'])
let permissionMode: string | undefined
const noteMode = (mode: unknown) => {
  if (typeof mode === 'string' && mode) permissionMode = mode
}
let settingsAt = 0 // updatedAt of the shared settings this session last applied or wrote
let demoDir: string | undefined // `/tasklist demo`: made-up sessions instead of the real ones
let demoLater: LaterEntry[] = [] // and their made-up Later list
const OWN_PROGRESS = /(^|__)(update_plan|wrap_up)$/
const MAX_TOASTS = 3

const DECISION = { text: 'DECISION', color: 'suggestion' }
const KIND_LABEL: Record<string, { text: string; color: string }> = {
  approval: { text: 'APPROVAL', color: 'warning' },
  decision: { text: 'DECISION', color: 'suggestion' },
  blocked: { text: 'BLOCKED', color: 'error' },
}

// ---------- paths ----------

async function paths($: EngineInterface) {
  if (!home) home = (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE')) ?? ''
  if (!configDir) configDir = (await $.env.get('CLAUDE_CONFIG_DIR')) || `${home}/.claude`
  return { home, configDir }
}

// ---------- what this session reports about itself ----------

/** Only short strings, numbers and an AskUserQuestion's questions: the file is read by every session. */
function slim(input: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (!input || typeof input !== 'object') return out
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (Object.keys(out).length >= 8) break
    if (typeof v === 'string') out[k] = v.length > 400 ? `${v.slice(0, 399)}…` : v
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v
    else if (k === 'questions' && Array.isArray(v))
      out.questions = v.slice(0, 4).map((q: { question?: string; header?: string; options?: { label?: string }[] }) => ({
        question: q?.question?.slice(0, 300),
        header: q?.header?.slice(0, 40),
        options: (q?.options ?? []).slice(0, 6).map(o => o?.label?.slice(0, 60)),
      }))
  }
  return out
}

async function writeLive($: EngineInterface) {
  if (!ownId) return
  const { configDir: dir } = await paths($)
  // progressAt changes the file whenever this session's steps move, which other sessions watch.
  const body = { sessionId: ownId, approvals: [...pending.values()], progressAt, updatedAt: await $.clock.now() }
  await $.fs.write(`${dir}/tasklist/live/${ownId}.json`, `${JSON.stringify(body)}\n`)
}

const reportLive = ($: EngineInterface) =>
  void writeLive($).catch(err => $.ui.log(`tasklist: could not write the approval file: ${err instanceof Error ? err.message : String(err)}`))

// ---------- scanning ----------

async function applyScan($: EngineInterface, result: Scan) {
  if (result.settings !== undefined) await applyShared($, result.settings)
  const previous = await read($, scanState)
  await update($, scanState, () => result)
  await update($, scanError, () => null)
  if (previous) await announce($, previous, result)
}

/**
 * While the pane is open, bridge/watch.mjs checks the sessions about once a second and
 * prints a line whenever something changed: the pane follows them without a timer here.
 */
let watcher: { stop: () => void } | undefined

function startWatcher($: EngineInterface) {
  if (watcher) return
  let stopped = false
  let current: ReturnType<EngineInterface['process']['spawn']> | undefined
  let backoff = 1_000
  const attempt = async () => {
    if (stopped) return
    let tail = ''
    try {
      const stream = $.process.spawn({ argv: ['node', `${$.plugin.root}/bridge/watch.mjs`, ...(await rangeArgs($))] })
      current = stream
      let buf = ''
      for await (const chunk of stream) {
        if (stopped) break
        if (chunk.stream === 'stderr') {
          tail = (tail + chunk.text).slice(-300)
          continue
        }
        buf += chunk.text
        let nl = buf.indexOf('\n')
        while (nl >= 0) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          nl = buf.indexOf('\n')
          if (!line) continue
          try {
            await applyScan($, JSON.parse(line) as Scan)
            lastScanAt = await $.clock.now()
            backoff = 1_000
          } catch {}
        }
        if (buf.length > 8_000_000) buf = ''
      }
      if (stopped) return
      await update($, scanError, () => `The live view stopped (${tail.trim().split('\n').pop() || 'process exited'}); restarting.`)
    } catch (err) {
      if (stopped) return
      const msg = err instanceof Error ? err.message : String(err)
      await update($, scanError, () => (/ENOENT|not found/i.test(msg) ? 'Node.js was not found on PATH; the live view needs it.' : msg))
    }
    const wait = backoff
    backoff = Math.min(backoff * 2, 30_000)
    $.clock.after(wait, () => void attempt())
  }
  watcher = {
    stop: () => {
      stopped = true
      // Ending the stream ends the loop, which stops the child.
      void Promise.resolve(current?.return(undefined as never)).catch(() => undefined)
    },
  }
  void attempt()
}

/** How far back the scanner reads finished tasks: the person's pick in Done recently. */
async function rangeArgs($: EngineInterface): Promise<string[]> {
  const h = (await read($, prefs)).historyHours || 24
  return ['--history-hours', String(h), ...(demoDir ? ['--config', demoDir, '--no-pid-check'] : [])]
}

async function setRange($: EngineInterface, hours: number) {
  await setPrefs($, x => ({ ...x, historyHours: hours }))
  rescanForRange($)
}

/** The watcher was started with the old range: start it again, or scan once. */
function rescanForRange($: EngineInterface) {
  if (watcher) {
    stopWatcher()
    startWatcher($)
  } else void runScan($)
}

function stopWatcher() {
  watcher?.stop()
  watcher = undefined
}

async function runScan($: EngineInterface) {
  if (scanning) return scanning
  scanning = (async () => {
    await update($, refreshing, () => true)
    try {
      const run = await $.process.run(['node', `${$.plugin.root}/bridge/scan.mjs`, ...(await rangeArgs($))], { timeoutMs: SCAN_TIMEOUT_MS })
      const line = run.stdout.trim().split('\n').at(-1) ?? ''
      if (run.exitCode !== 0 || !line) throw new Error(run.stderr.trim().split('\n').at(-1) || `exit code ${run.exitCode}`)
      await applyScan($, JSON.parse(line) as Scan)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      await update($, scanError, () => (/ENOENT|not found/i.test(msg) ? 'Node.js was not found on PATH; the scan needs it.' : msg))
    } finally {
      lastScanAt = await $.clock.now()
      await update($, refreshing, () => false)
      scanning = undefined
    }
  })()
  return scanning
}

/**
 * Names and change times of the status files and the approval files: a session that
 * starts or ends a turn, waits for you or is answered rewrites one of them.
 */
async function signature($: EngineInterface): Promise<string> {
  const { configDir: dir } = await paths($)
  const parts: string[] = []
  for (const sub of ['sessions', 'tasklist/live']) {
    const entries = await $.fs.list(`${dir}/${sub}`).catch(() => [])
    for (const e of entries) if (e.name.endsWith('.json')) parts.push(`${sub}/${e.name}:${e.mtimeMs}`)
  }
  const settings = await $.fs.stat(await settingsPath($)).catch(() => undefined)
  if (settings) parts.push(`settings:${settings.mtimeMs}`)
  return parts.sort().join('|')
}

/** The demo is shown whole: what was ignored or cleared in the real list does not apply to it. */
const forView = (p: Prefs): Prefs => (demoDir ? { ...p, ignored: {}, clearedAt: 0, later: demoLater } : p)

/** Turns the demo on or off; the sessions are read again from where they now come from. */
async function toggleDemo($: EngineInterface): Promise<string> {
  if (demoDir) {
    demoDir = undefined
  } else {
    const dir = `${(await paths($)).configDir}/tasklist/demo`
    const run = await $.process.run(['node', `${$.plugin.root}/bridge/demo.mjs`, dir], { timeoutMs: SCAN_TIMEOUT_MS })
    if (run.exitCode !== 0) return `Could not write the demo sessions: ${run.stderr.trim().split('\n').at(-1) || `exit code ${run.exitCode}`}`
    demoDir = dir
    try {
      const raw = JSON.parse(String(await $.fs.read(`${dir}/later.json`)))
      demoLater = readShared({ later: raw, updatedAt: 0 })?.later ?? []
    } catch {
      demoLater = []
    }
  }
  await update($, scanState, () => null) // no toasts for the switch itself
  rescanForRange($)
  return demoDir ? 'The Tasks pane shows made-up demo sessions. /tasklist demo again shows yours.' : 'The Tasks pane shows your sessions again.'
}

/** Toasts for what changed in other sessions since the last scan. */
async function announce($: EngineInterface, before: Scan, after: Scan) {
  const p = forView({ ...DEFAULT_PREFS, ...(await read($, prefs)) })
  const me = await read($, selfId)
  const was = buildView(before.sessions, p, me, before.now).all
  const now = buildView(after.sessions, p, me, after.now).all
  const lines = changes(was, now, p)
  for (const line of lines.slice(0, MAX_TOASTS)) $.ui.toast(line)
  if (lines.length > MAX_TOASTS) $.ui.toast(`…and ${lines.length - MAX_TOASTS} more updates in the Tasks pane`)
}

/** While the pane is open, a working session's transcript changing (a tool started or ended) is news too. */
async function transcriptSignature($: EngineInterface): Promise<string> {
  if (!isOpen) return ''
  const scan = await read($, scanState)
  const parts: string[] = []
  for (const s of scan?.sessions ?? []) {
    if (s.status === 'idle' || !s.transcript) continue
    const st = await $.fs.stat(s.transcript).catch(() => undefined)
    if (st) parts.push(`${s.sessionId}:${st.mtimeMs}`)
  }
  return parts.join('|')
}

async function tick($: EngineInterface) {
  if (scanning || watcher) return // the watcher keeps an open pane current on its own
  const sig = `${await signature($)}#${await transcriptSignature($)}`
  const changed = sig !== lastSignature
  lastSignature = sig
  const now = await $.clock.now()
  const scan = await read($, scanState)
  const working = scan?.sessions.some(s => s.status !== 'idle') ?? false
  const every = isOpen && working ? BUSY_EVERY_MS : IDLE_EVERY_MS
  if (changed || now - lastScanAt >= every - 500) await runScan($)
}

// ---------- prefs ----------

// Ignored cards, Clear list, Notify and the range are shared by every session through
// <config>/tasklist/settings.json; which steps and sections are shown stays per session.

const settingsPath = async ($: EngineInterface) => `${(await paths($)).configDir}/tasklist/settings.json`

async function readSettingsFile($: EngineInterface) {
  try {
    const text = await $.fs.read(await settingsPath($))
    return readShared(JSON.parse(typeof text === 'string' ? text : ''))
  } catch {
    return undefined
  }
}

/** Settings another session wrote: take them over, unless this session has seen them already. */
async function applyShared($: EngineInterface, raw: unknown) {
  const shared = readShared(raw)
  if (!shared || shared.updatedAt <= settingsAt) return
  settingsAt = shared.updatedAt
  const { updatedAt: _, ...fields } = shared
  const before = { ...DEFAULT_PREFS, ...(await read($, prefs)) }
  const next = await update($, prefs, p => ({ ...DEFAULT_PREFS, ...p, ...fields }))
  await $.store.set('prefs', next)
  if (next.historyHours !== before.historyHours) $.clock.after(0, () => rescanForRange($))
}

async function writeSettings($: EngineInterface, p: Prefs, at: number) {
  // Ignores of sessions that have ended are dropped, so the file stays small.
  const live = (await read($, scanState))?.sessions
  const ignored = live ? Object.fromEntries(Object.entries(p.ignored).filter(([id]) => live.some(s => s.sessionId === id))) : p.ignored
  // Later entries stay after their session ends: they are the person's to finish.
  const later = pruneLater(p.later ?? [], at)
  await $.fs.write(await settingsPath($), `${JSON.stringify({ ...sharedOf({ ...p, ignored, later }), updatedAt: at })}\n`)
}

async function setPrefs($: EngineInterface, fn: (p: Prefs) => Prefs) {
  const before = { ...DEFAULT_PREFS, ...(await read($, prefs)) }
  if (sameShared(before, fn(before))) {
    const next = await update($, prefs, () => fn(before))
    await $.store.set('prefs', next)
    return
  }
  const probe = fn(before)
  if (
    demoDir &&
    (probe.clearedAt !== before.clearedAt ||
      JSON.stringify(probe.ignored) !== JSON.stringify(before.ignored) ||
      JSON.stringify(probe.later) !== JSON.stringify(before.later))
  ) {
    // The demo's cards are made up: hiding or keeping them must not change the real list's settings.
    $.ui.toast('Ignore, Later and Clear list are off in the demo.')
    return
  }
  // A shared setting: start from the file as it is now, so a change another session made a moment ago is kept.
  const disk = await readSettingsFile($)
  const base = disk ? (({ updatedAt: _, ...fields }) => ({ ...before, ...fields }))(disk) : before
  const next = fn(base)
  const at = Math.max(await $.clock.now(), settingsAt + 1, (disk?.updatedAt ?? 0) + 1)
  settingsAt = at
  await update($, prefs, () => next)
  await $.store.set('prefs', next)
  await writeSettings($, next, at).catch(err => $.ui.log(`tasklist: could not save the shared settings: ${err instanceof Error ? err.message : String(err)}`))
}

// ---------- actions ----------

async function openSession($: EngineInterface, item: Item) {
  if (demoDir) {
    $.ui.toast(`"${item.name}" is a demo session. /tasklist demo shows your own sessions again.`)
    return
  }
  const url = continueUrl(item)
  if (!url) {
    $.ui.toast(`"${item.name}" runs outside the Desktop app, so there is no session to jump to.`)
    return
  }
  const platform = (await read($, scanState))?.platform ?? 'darwin'
  const argv = platform === 'win32' ? ['cmd', '/c', 'start', '', url] : platform === 'darwin' ? ['open', url] : ['xdg-open', url]
  try {
    const run = await $.process.run(argv, { timeoutMs: 10_000 })
    if (run.exitCode !== 0) throw new Error(run.stderr.trim() || `exit code ${run.exitCode}`)
  } catch (err) {
    $.ui.toast(`Could not open the session: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function openPane($: EngineInterface) {
  const placed = await $.ui.open({ id: PANE, title: 'Tasks', columns: 64, rows: 40 })
  isOpen = placed.isPlaced
  await $.store.set('open', true)
  if (isOpen) startWatcher($)
}

async function autoOpen($: EngineInterface) {
  if ((await $.store.get('open')) !== true) return
  await openPane($).catch(err => $.ui.log(`tasklist: ${err instanceof Error ? err.message : String(err)}`))
}

// ---------- register ----------

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    ownId = await $.session.id()
    await update($, selfId, () => ownId)
    pending.clear()
    await $.command.register({ name: 'tasklist', description: 'Open the Tasks pane: what every session needs from you (args: refresh, demo)', immediate: true })
    const saved = (await $.store.get('prefs')) as Partial<Prefs> | undefined
    if (saved) await update($, prefs, () => ({ ...DEFAULT_PREFS, ...saved, showIgnored: false }))
    const disk = await readSettingsFile($)
    if (disk) await applyShared($, disk)
    else if (saved) {
      // Settings saved before they were shared: they become everyone's.
      settingsAt = await $.clock.now()
      await writeSettings($, await read($, prefs), settingsAt).catch(() => undefined)
    }

    timer?.cancel()
    timer = $.clock.every(TICK_MS, () => void tick($).catch(() => undefined))
    void runScan($)
    if (e.isInteractive && e.surface) await autoOpen($)
    return started
  })

  on('session.attach', { surface: 'desktop' }, async ($, e, next) => {
    const attached = await next(e)
    $.clock.after(50, () => void autoOpen($))
    return attached
  })

  on('session.end', async ($, e, next) => {
    timer?.cancel()
    stopWatcher()
    if (pending.size) {
      pending.clear()
      await writeLive($).catch(() => undefined)
    }
    return next(e)
  })

  // A call that waits for the person's approval: tell the other sessions.
  on('tool.check', async ($, e, next) => {
    const verdict = await next(e)
    // Reporting never changes the verdict, and a failure here never reaches the call.
    // Only an ask someone answers, not one the session's mode settles on its own.
    const waitsForPerson = !NOBODY_ASKED.has(permissionMode ?? '')
    if (verdict.decision === 'ask' && waitsForPerson && e.tool_use_id && ownId) {
      try {
        pending.set(e.tool_use_id, {
          toolUseId: e.tool_use_id,
          tool: e.tool,
          input: slim(e.input),
          at: Date.now(),
          ...(e.agentId ? { agentId: e.agentId } : {}),
        })
        reportLive($)
      } catch {}
    }
    return verdict
  })

  // The permission mode, kept current: each of these carries it.
  on('classic.SessionStart', ($, e, next) => {
    noteMode(e.permission_mode)
    return next(e)
  })
  on('classic.UserPromptSubmit', ($, e, next) => {
    noteMode(e.permission_mode)
    return next(e)
  })
  on('classic.PostToolUse', ($, e, next) => {
    noteMode(e.permission_mode)
    return next(e)
  })
  // The ask on its way to be answered: in a mode that answers it alone, it never waited for anyone.
  on('classic.PermissionRequest', ($, e, next) => {
    noteMode(e.permission_mode)
    if (NOBODY_ASKED.has(permissionMode ?? '')) {
      let dropped = false
      for (const [id, a] of pending) if (a.tool === e.tool_name) dropped = pending.delete(id) || dropped
      if (dropped) reportLive($)
    }
    return next(e)
  })

  // Answered (and run, or refused): no longer waiting.
  on('tool.call', async ($, e, next) => {
    try {
      return await next(e)
    } finally {
      if (pending.delete(e.tool_use_id)) reportLive($)
      // A step reached or a turn wrapped up: tell the other sessions now, not at their next poll.
      else if (e.agentId === undefined && OWN_PROGRESS.test(e.tool)) {
        progressAt = Date.now()
        reportLive($)
      }
    }
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (e.agentId === undefined) {
      if (pending.size) {
        pending.clear()
        reportLive($)
      }
      // This session's own next-step box is in its transcript now, not in a status file.
      $.clock.after(1_500, () => void runScan($))
    }
    return done
  })

  on('command.run', { command: 'tasklist' }, async ($, e) => {
    if (e.args.trim() === 'demo') {
      const text = await toggleDemo($)
      await openPane($)
      return { text }
    }
    if (e.args.trim() === 'refresh') {
      await runScan($)
      const err = await read($, scanError)
      return { text: err ? `Could not read the sessions: ${err}` : 'Tasks refreshed.' }
    }
    await openPane($)
    return { text: 'Tasks pane opened.' }
  })

  on('ui.close', ($, e, next) => {
    if (e.id === PANE) {
      isOpen = false
      stopWatcher()
      if (e.origin.kind === 'person') void $.store.set('open', false).catch(() => undefined)
    }
    return next(e)
  })

  // ---------- the band above the prompt ----------

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const previous = await next(e)
    if (e.props.hasSurvey) return previous
    const { Box, Button, Text } = $.ui.resolve(e)
    const scan = await read($, scanState)
    const p = await read($, prefs)
    const me = await read($, selfId)
    const view = scan ? buildView(scan.sessions, forView({ ...DEFAULT_PREFS, ...p }), me, scan.now) : undefined
    // This session's own asks are on screen already.
    const others = view?.attention.filter(i => !i.isSelf) ?? []
    const text = bandText(others)
    const running = text ? undefined : runningText(view?.running ?? [])
    const line = text ?? running
    return band(
      Box as unknown as (p: Record<string, unknown>) => unknown,
      previous,
      [<Button key="open-tasks" label={others.length ? `Tasks ${others.length}` : 'Tasks'} onPress={() => void openPane($)} />],
      line ? [<Text color={text ? 'warning' : 'success'} wrap="truncate-end">{`Tasks · ${line}`}</Text>] : [],
    ) as ReturnType<typeof Box>
  })

  // ---------- the pane ----------

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const table = $.ui.resolve(e)
    const { Box, Text, Button } = table
    const Svg = e.surface !== 'terminal' && 'Svg' in table ? table.Svg : undefined
    if (!isOpen || !watcher) {
      isOpen = true
      startWatcher($)
    }

    const scan = await read($, scanState)
    const err = await read($, scanError)
    const current = await read($, tab)
    const p = { ...DEFAULT_PREFS, ...(await read($, prefs)) }
    const me = await read($, selfId)
    const busy = await read($, refreshing)
    const now = scan?.now ?? (await $.clock.now())
    const view = buildView(scan?.sessions ?? [], forView(p), me, now)
    const width = Math.max(240, Math.min(900, e.props.bodyColumns * 9))

    const setTab = (t: Tab) => () => void update($, tab, () => t)
    const fold = (id: string) => () => void setPrefs($, x => ({ ...x, folded: { ...x.folded, [id]: !x.folded[id] } }))
    const ignore = (i: Item) => () => void setPrefs($, x => ({ ...x, ignored: { ...x.ignored, [i.sessionId]: i.fingerprint } }))
    const unignore = (i: Item) => () =>
      void setPrefs($, x => {
        const { [i.sessionId]: _, ...rest } = x.ignored
        return { ...x, ignored: rest }
      })
    const toggleSteps = (i: Item, shown: boolean) => () => void setPrefs($, x => ({ ...x, expanded: { ...x.expanded, [i.sessionId]: !shown } }))
    const clearDone = () => void setPrefs($, x => ({ ...x, clearedAt: now }))
    const open = (i: Item) => () => void openSession($, i)
    const shownLater = forView(p).later ?? []
    const keptIds = new Set(shownLater.map(l => l.id))
    const keep = (i: Item, text: string) => () =>
      void setPrefs($, x => {
        const id = laterId(i.sessionId, text)
        if ((x.later ?? []).some(l => l.id === id)) return x
        const entry: LaterEntry = { id, text, sessionId: i.sessionId, name: i.name, at: now, ...(i.hostSessionId ? { hostSessionId: i.hostSessionId } : {}), ...(i.cwd ? { cwd: i.cwd } : {}) }
        return { ...x, later: [...(x.later ?? []), entry] }
      })
    const markDone = (i: Item) => () =>
      void setPrefs($, x => ({ ...x, later: (x.later ?? []).map(l => (l.id === i.laterId ? { ...l, doneAt: now } : l)) }))
    const dropLater = (i: Item) => () => void setPrefs($, x => ({ ...x, later: (x.later ?? []).filter(l => l.id !== i.laterId) }))

    const where = (i: Item) => [i.isSelf ? `${i.name} (this session)` : i.name, shortPath(i.cwd, home)].filter(Boolean).join(' · ')

    const bar = (doneCount: number, total: number, key: string) => {
      const frac = total ? doneCount / total : 0
      if (Svg)
        return (
          <Svg
            key={key}
            alt={`${doneCount} of ${total} steps done`}
            width={width}
            height={4}
            source={`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="4"><rect width="${width}" height="4" rx="2" fill="#8884"/><rect width="${Math.round(width * frac)}" height="4" rx="2" fill="#3fb950"/></svg>`}
          />
        )
      const cells = 24
      const filled = Math.round(cells * frac)
      return <Text color="success">{`${'━'.repeat(filled)}${'─'.repeat(cells - filled)}`}</Text>
    }

    const sectionHead = (id: string, title: string, count: number, right?: RenderChildren) => (
      <Box flexDirection="row" justifyContent="space-between" alignItems="center">
        <Button key={`fold-${id}`} plain label={`${p.folded[id] ? '›' : '⌄'} ${title} · ${count}`} onPress={fold(id)} />
        {right ?? null}
      </Box>
    )

    const attentionCard = (i: Item, isIgnored: boolean) => {
      const kind = KIND_LABEL[i.kind] ?? DECISION
      const when =
        i.at === undefined ? '' : i.kind === 'approval' ? `waiting ${ago(now - i.at)}` : i.kind === 'blocked' ? `since ${since(i.at, now)}` : `asked ${ago(now - i.at)} ago`
      return (
        <Box key={`card-${i.sessionId}`} flexDirection="column" gap="xs" padding={1} borderStyle="round" borderColor={kind.color}>
          <Box flexDirection="row" justifyContent="space-between">
            <Text color={kind.color} weight="bold" size="caption">
              {kind.text}
            </Text>
            <Text dimColor size="caption">
              {when}
            </Text>
          </Box>
          <Text weight="semibold">{i.title}</Text>
          {i.body ? <Text>{i.body}</Text> : null}
          {i.options?.length ? <Text dimColor>{`Options: ${i.options.join('  ·  ')}`}</Text> : null}
          {i.listed?.length
            ? i.listed.map((text, n) => {
                const kept = keptIds.has(laterId(i.sessionId, text))
                return (
                  <Box key={`listed-${i.sessionId}-${n}`} flexDirection="row" justifyContent="space-between" alignItems="center" columnGap={1}>
                    <Box flexDirection="column" flexShrink={1}>
                      <Text>{`${n + 1}. ${text}`}</Text>
                    </Box>
                    {kept ? (
                      <Text dimColor size="caption">
                        In Later
                      </Text>
                    ) : (
                      <Button key={`keep-${i.sessionId}-${n}`} plain label="+ Later" onPress={keep(i, text)} />
                    )}
                  </Box>
                )
              })
            : null}
          <Text dimColor size="caption">
            {where(i)}
          </Text>
          <Box flexDirection="row" columnGap={1}>
            {i.isSelf ? null : <Button key={`open-${i.sessionId}`} variant="primary" label="Open session →" onPress={open(i)} />}
            {isIgnored ? (
              <Button key={`unignore-${i.sessionId}`} label="Unignore" onPress={unignore(i)} />
            ) : (
              <Button key={`ignore-${i.sessionId}`} label="Ignore" onPress={ignore(i)} />
            )}
          </Box>
        </Box>
      )
    }

    const runningCard = (i: Item, n: number) => {
      const sum = stepSummary(i.steps)
      const shown = p.expanded[i.sessionId] ?? n === 0
      return (
        <Box key={`run-${i.sessionId}`} flexDirection="column" gap="xs" padding={1} borderStyle="round" borderColor="subtle">
          <Box flexDirection="row" justifyContent="space-between">
            <Text color="success" size="caption">{`● Working${i.at ? ` · ${ago(now - i.at)}` : ''}`}</Text>
            {sum ? <Text dimColor size="caption">{`${sum.index + 1} of ${sum.total} steps`}</Text> : null}
          </Box>
          <Text weight="semibold">{i.isSelf ? `${i.title} (this session)` : i.title}</Text>
          <Text dimColor size="caption">
            {shortPath(i.cwd, home)}
          </Text>
          {sum ? bar(sum.done, sum.total, `bar-${i.sessionId}`) : null}
          {sum && !shown && sum.current ? <Text>{`• ${sum.current.content}`}</Text> : null}
          {sum && shown
            ? i.steps!.map(s =>
                s.status === 'completed' ? (
                  <Text dimColor>{`✓ ${s.content}`}</Text>
                ) : s.status === 'in_progress' ? (
                  <Text weight="semibold">{`• ${s.content}`}</Text>
                ) : (
                  <Text dimColor>{`○ ${s.content}`}</Text>
                ),
              )
            : null}
          {!sum && i.body ? <Text dimColor>{i.body}</Text> : null}
          {i.activity ? (
            <Text color="suggestion" size="footnote" wrap="truncate-end">
              {`▸ ${i.activity}`}
            </Text>
          ) : null}
          <Box flexDirection="row" columnGap={1}>
            {i.isSelf ? null : <Button key={`open-${i.sessionId}`} label="Open session →" onPress={open(i)} />}
            {sum ? (
              <Button key={`steps-${i.sessionId}`} plain label={shown ? 'Hide steps' : `Show ${sum.total} steps`} onPress={toggleSteps(i, shown)} />
            ) : null}
          </Box>
        </Box>
      )
    }

    const doneRow = (i: Item) => (
      <Box key={`done-${i.id}`} flexDirection="column" paddingY={1}>
        <Box flexDirection="row" justifyContent="space-between" columnGap={1}>
          <Button
            key={`done-open-${i.id}`}
            plain
            label={`✓ ${i.prompt ?? (i.isSelf ? `${i.title} (this session)` : i.title)}`}
            onPress={open(i)}
          />
          <Text dimColor size="caption">
            {i.at ? since(i.at, now) : ''}
          </Text>
        </Box>
        {i.prompt ? (
          <Text dimColor size="caption">
            {i.isSelf ? `${i.name} (this session)` : i.name}
          </Text>
        ) : null}
        {i.body ? (
          <Text dimColor size="footnote" wrap="truncate-end">
            {i.body}
          </Text>
        ) : null}
      </Box>
    )

    const laterCard = (i: Item) => (
      <Box key={`later-${i.id}`} flexDirection="column" gap="xs" padding={1} borderStyle="round" borderColor="subtle">
        <Box flexDirection="row" justifyContent="space-between">
          <Text color="suggestion" weight="bold" size="caption">
            LATER
          </Text>
          <Text dimColor size="caption">
            {i.at === undefined ? '' : `kept ${ago(now - i.at)} ago`}
          </Text>
        </Box>
        <Text weight="semibold">{i.title}</Text>
        <Text dimColor size="caption">
          {where(i)}
        </Text>
        <Box flexDirection="row" columnGap={1}>
          {i.isSelf ? null : <Button key={`later-open-${i.id}`} label="Open session →" onPress={open(i)} />}
          <Button key={`later-done-${i.id}`} variant="primary" label="✓ Done" onPress={markDone(i)} />
          <Button key={`later-drop-${i.id}`} plain label="Remove" onPress={dropLater(i)} />
        </Box>
      </Box>
    )

    const laterSection = () => (
      <Box flexDirection="column" gap="sm">
        {sectionHead('later', 'Later', view.later.length, <Text dimColor size="caption">until marked done</Text>)}
        {p.folded.later ? null : view.later.length ? (
          view.later.map(laterCard)
        ) : (
          <Text dimColor>Nothing kept for later. A reply that ends with a numbered list shows each item with + Later.</Text>
        )}
      </Box>
    )

    const needsSection = () => {
      const right = view.ignored.length ? (
        <Button
          key="show-ignored"
          plain
          label={`${view.ignored.length} ignored · ${p.showIgnored ? 'Hide' : 'Show'}`}
          onPress={() => void setPrefs($, x => ({ ...x, showIgnored: !x.showIgnored }))}
        />
      ) : null
      return (
        <Box flexDirection="column" gap="sm">
          {sectionHead('needs', 'Needs you', view.attention.length, right)}
          {p.folded.needs ? null : view.attention.length ? (
            view.attention.map(i => attentionCard(i, false))
          ) : (
            <Box flexDirection="column" alignItems="center" padding={1} borderStyle="round" borderColor="subtle">
              <Text color="success">✓</Text>
              <Text weight="semibold">Nothing needs you</Text>
              <Text dimColor size="footnote">
                Approvals, questions and blockers from your sessions show up here as soon as they happen.
              </Text>
            </Box>
          )}
          {!p.folded.needs && p.showIgnored ? view.ignored.map(i => attentionCard(i, true)) : null}
        </Box>
      )
    }

    const runningSection = () => (
      <Box flexDirection="column" gap="sm">
        {sectionHead('running', 'Running', view.running.length, <Text dimColor size="caption">newest first</Text>)}
        {p.folded.running ? null : view.running.length ? (
          view.running.map(runningCard)
        ) : (
          <Text dimColor>No session is working right now.</Text>
        )}
      </Box>
    )

    const doneSection = () => (
      <Box flexDirection="column" gap="xs">
        {sectionHead(
          'done',
          'Done recently',
          view.done.length,
          <Box flexDirection="row" columnGap={1} alignItems="center">
            <Button
              key="done-range"
              plain
              label={`Last ${historyLabel(p.historyHours || 24)}`}
              onPress={() => void setRange($, nextHistory(p.historyHours || 24))}
            />
            {view.done.length ? <Button key="clear-done" label="Clear list" onPress={clearDone} /> : null}
          </Box>,
        )}
        {p.folded.done ? null : view.done.length ? (
          (p.folded['done-all'] ? view.done : view.done.slice(0, DONE_SHOWN)).map(doneRow)
        ) : (
          <Text dimColor>{`Nothing finished in the last ${historyLabel(p.historyHours || 24)}${p.clearedAt ? ' since the list was cleared' : ''}.`}</Text>
        )}
        {!p.folded.done && view.done.length > DONE_SHOWN ? (
          <Button
            key="done-more"
            plain
            label={p.folded['done-all'] ? 'Show fewer' : `Show ${view.done.length - DONE_SHOWN} more`}
            onPress={fold('done-all')}
          />
        ) : null}
      </Box>
    )

    const STATE_TEXT: Record<string, [string, string]> = {
      approval: ['needs approval', 'warning'],
      decision: ['needs a decision', 'suggestion'],
      blocked: ['blocked', 'error'],
      running: ['working', 'success'],
      done: ['idle', 'inactive'],
    }
    const allSection = () => (
      <Box flexDirection="column" gap="xs">
        {view.all.map(i => (
          <Box key={`all-${i.sessionId}`} flexDirection="row" justifyContent="space-between" alignItems="center" paddingY={1}>
            <Box flexDirection="column" flexShrink={1}>
              <Text weight="medium">{i.isSelf ? `${i.name} (this session)` : i.name}</Text>
              <Text dimColor size="caption">
                {[shortPath(i.cwd, home), i.at ? `${ago(now - i.at)} ago` : ''].filter(Boolean).join(' · ')}
              </Text>
            </Box>
            <Box flexDirection="row" columnGap={1} alignItems="center">
              <Text color={STATE_TEXT[i.kind]?.[1] ?? 'inactive'} size="caption">
                {STATE_TEXT[i.kind]?.[0] ?? i.kind}
              </Text>
              {i.isSelf ? null : <Button key={`all-open-${i.sessionId}`} label="Open" onPress={open(i)} />}
            </Box>
          </Box>
        ))}
      </Box>
    )

    const tabs: [Tab, string, number][] = [
      ['overview', 'Needs you', view.attention.length],
      ['later', 'Later', view.later.length],
      ['running', 'Running', view.running.length],
      ['done', 'Done', view.done.length],
      ['all', 'All', view.all.length],
    ]
    const count = scan?.sessions.length ?? 0

    return (
      <Box flexDirection="column" gap="md" padding={1}>
        <Box flexDirection="row" justifyContent="space-between" alignItems="center">
          <Box flexDirection="column">
            <Text size="heading" weight="semibold">
              Tasks
            </Text>
            <Text dimColor size="caption">
              {scan
                ? `${count}${demoDir ? ' demo' : ''} session${count === 1 ? '' : 's'}${demoDir ? '' : ' on this machine'} · updated ${clock(scan.now)}`
                : 'Reading sessions…'}
            </Text>
          </Box>
          <Box flexDirection="row" columnGap={1}>
            <Button key="notify" plain label={NOTIFY_LABEL[p.notify]} onPress={() => void setPrefs($, x => ({ ...x, notify: NOTIFY_NEXT[x.notify] }))} />
            <Button key="refresh" label={busy ? 'Refreshing…' : '↻ Refresh'} onPress={() => void runScan($)} />
          </Box>
        </Box>
        <Box flexDirection="row" flexWrap="wrap" columnGap={1} rowGap={1}>
          {tabs.map(([t, label, n]) => (
            <Button key={`tab-${t}`} variant={t === current ? 'primary' : 'secondary'} label={`${label} ${n}`} onPress={setTab(t)} />
          ))}
        </Box>
        {err ? <Text color="error">{`Could not read the sessions: ${err}`}</Text> : null}
        {current === 'overview' ? (
          <Box flexDirection="column" gap="md">
            {needsSection()}
            {view.later.length ? laterSection() : null}
            {runningSection()}
            {doneSection()}
          </Box>
        ) : current === 'later' ? (
          laterSection()
        ) : current === 'running' ? (
          runningSection()
        ) : current === 'done' ? (
          doneSection()
        ) : (
          allSection()
        )}
        <Text dimColor size="footnote">
          {`Sessions on this machine. Follows every session as it changes: a new step, a tool starting, a question, a finish. Nothing is sent to a model.`}
        </Text>
      </Box>
    )
  })
}
