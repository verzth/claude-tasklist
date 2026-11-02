// What bridge/scan.mjs prints, and what the pane draws from it.

export type PlanItem = { content: string; status: 'pending' | 'in_progress' | 'completed' | string }

export type Wrap = {
  recap?: string
  ask?: string
  blocked: boolean
  actions: string[]
  at?: number
}

export type ToolUse = {
  id?: string
  name: string
  input: Record<string, unknown>
  at?: number
  agent?: boolean
}

/** An approval a session's own copy of the mod reported (written by the tool.check hook). */
export type LiveApproval = {
  toolUseId: string
  tool: string
  input: Record<string, unknown>
  at: number
  agentId?: string
}

export type ScannedSession = {
  sessionId: string
  hostSessionId?: string
  pid?: number
  name?: string
  cwd?: string
  entrypoint?: string
  status: 'busy' | 'idle' | 'waiting' | string
  /** The mode the transcript last recorded (`default`, `bypassPermissions`, ...). */
  permissionMode?: string
  waitingFor?: string
  statusAt?: number
  startedAt?: number
  promptAt?: number
  prompt?: string
  plan?: PlanItem[] | null
  wrap?: Wrap | null
  lastText?: ReplyText
  unanswered?: ToolUse[]
  lastAt?: number
  approvals: LiveApproval[]
  /** Where the transcript is, so the pane can watch it while the session works. */
  transcript?: string
  /** Tasks finished before the current one, in the last day: one per prompt the person typed. */
  history?: PastTask[]
}

/** The last thing a session said in a turn. */
export type ReplyText = {
  text?: string
  at?: number
  /** The line that asks the person something, if any. */
  ask?: string
  /** Desktop sessions (`local_…`) that line links to: an ask passed on from them. */
  about?: string[]
  /** The numbered list the reply ends with. */
  options?: string[]
}

export type PastTask = {
  promptAt?: number
  prompt?: string
  plan?: PlanItem[] | null
  wrap?: Wrap | null
  lastText?: ReplyText
  endAt?: number
}

export type Scan = {
  now: number
  platform: string
  historyMs?: number
  sessions: ScannedSession[]
  errors: string[]
  /** <config>/tasklist/settings.json as found on disk, unchecked: see `Shared`. */
  settings?: unknown
}

export type Kind = 'approval' | 'decision' | 'blocked' | 'running' | 'done' | 'idle'

export type Item = {
  /** Unique per drawn row: the session's id for its current task, more for its past ones. */
  id: string
  sessionId: string
  hostSessionId?: string
  kind: Kind
  /** The question, command or session name, depending on the kind. */
  title: string
  body?: string
  options?: string[]
  /** The numbered list the session's last reply ended with: options or follow-ups, each of which can be kept for later. */
  listed?: string[]
  /** For a Later entry: its id in the shared list. */
  laterId?: string
  name: string
  cwd?: string
  /** When the item began: the ask, the prompt, the finish. */
  at?: number
  steps?: PlanItem[]
  /** What the person asked for this task, when they typed it. */
  prompt?: string
  /** What a working session is doing right now: the tool call in flight. */
  activity?: string
  /** Changes when the session asks something new; an ignore holds only while it matches. */
  fingerprint: string
  isSelf: boolean
}

export type Tab = 'overview' | 'later' | 'running' | 'done' | 'all'

export type Prefs = {
  /** sessionId -> the fingerprint ignored */
  ignored: Record<string, string>
  /** Done items that finished at or before this are hidden. */
  clearedAt: number
  showIgnored: boolean
  /** sessionId -> steps shown (true) or hidden (false); unset follows the default */
  expanded: Record<string, boolean>
  /** section id -> folded */
  folded: Record<string, boolean>
  /** Toasts about other sessions: every step, only what needs you and finishes, or none. */
  notify: Notify
  /** How far back Done recently reaches, in hours. */
  historyHours: number
  /** Options and follow-ups kept for later, from any session. */
  later: LaterEntry[]
}

/** An option or follow-up a session listed, kept until it is marked done or removed. */
export type LaterEntry = {
  id: string
  text: string
  sessionId: string
  hostSessionId?: string
  /** The session's name and folder when it was kept: the session may be gone by the time it is done. */
  name: string
  cwd?: string
  /** When it was kept. */
  at: number
  /** When it was marked done: it then shows in Done recently. */
  doneAt?: number
}

export type Notify = 'all' | 'important' | 'off'

/** The settings every session shares, kept in <config>/tasklist/settings.json. The rest of Prefs is per session. */
export type Shared = Pick<Prefs, 'ignored' | 'clearedAt' | 'notify' | 'historyHours' | 'later'>

declare module 'claude-code' {
  interface PluginState {
    tasklist: {
      scan: Scan | null
      scanError: string | null
      tab: Tab
      prefs: Prefs
      refreshing: boolean
      selfId: string
    }
  }
}
