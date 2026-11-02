import { expect, mock, test } from 'claude-code/testing'
import type { CommandRunInput, On } from 'claude-code'
import type { Shared } from '../types'

const PANE = {
  plugin: 'tasklist',
  component: 'Pane',
  requestId: 'tasklist',
  props: {
    title: 'Tasks',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 60 },
    view: {},
  },
} as const

const BAND = {
  plugin: 'tasklist',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isWorking: false, maxRows: 4, bodyColumns: 80, scroll: { offset: 0, bodyRows: 4 }, view: {} },
} as const

const NOW = Date.UTC(2026, 9, 26, 10, 0, 0)
const MIN = 60_000

const session = (id: string, extra: Record<string, unknown>) => ({
  sessionId: id,
  hostSessionId: `local_${id}`,
  name: id,
  cwd: `/home/u/work/${id}`,
  status: 'idle',
  approvals: [],
  ...extra,
})

const SCAN = {
  now: NOW,
  platform: 'darwin',
  errors: [],
  sessions: [
    session('self', {
      name: 'Tasks pane',
      status: 'busy',
      promptAt: NOW - 12 * MIN,
      plan: [
        { content: 'Read pane code', status: 'completed' },
        { content: 'Write the scanner', status: 'in_progress' },
        { content: 'Commit', status: 'pending' },
      ],
    }),
    session('checkout', {
      name: 'Checkout redesign',
      status: 'busy',
      promptAt: NOW - 20 * MIN,
      approvals: [
        {
          toolUseId: 't1',
          tool: 'Bash',
          input: { command: 'pnpm install --frozen-lockfile', description: 'Install the locked dependencies' },
          at: NOW - 4 * MIN,
        },
      ],
    }),
    session('release', {
      name: 'Release prep',
      wrap: { recap: 'Release notes ready.', ask: 'Publish release 2.4.0?', blocked: false, actions: ['Publish now', 'Try it first'], at: NOW - 18 * MIN },
    }),
    session('migrate', {
      name: 'Migrate orders table',
      wrap: { recap: 'Needs a credential only you have.', ask: 'Needs the staging database password', blocked: true, actions: [], at: NOW - 30 * MIN },
    }),
    session('nightly', {
      name: 'Nightly sync timeout',
      status: 'busy',
      promptAt: NOW - 3 * MIN,
      plan: [
        { content: 'Reproduce the timeout', status: 'in_progress' },
        { content: 'Write the failing test', status: 'pending' },
      ],
    }),
    session('readme', { name: 'README screenshots', wrap: { recap: 'Screenshots added.', blocked: false, actions: [], at: NOW - 60 * MIN } }),
    session('old', { name: 'Old work', wrap: { recap: 'Long done.', blocked: false, actions: [], at: NOW - 3 * 24 * 60 * MIN } }),
  ],
}

function engine(on: On) {
  const clock = mock.clock(on, { now: NOW })
  mock.store(on)
  mock.env(on, { HOME: '/home/u' })
  const calls = {
    clock,
    runs: [] as (readonly string[])[],
    writes: [] as { path: string; text: string }[],
    /** Files fs.read finds; fs.write adds to them. */
    files: {} as Record<string, string>,
    statusFiles: [{ name: '101.json', kind: 'file' as const, size: 10, mtimeMs: NOW, isLink: false }],
    scan: SCAN as { now: number; platform: string; errors: string[]; sessions: Record<string, unknown>[] },
    toasts: [] as string[],
    spawned: [] as (readonly string[])[],
    watcherEnded: false,
    /** The watcher prints calls.scan again, as it does when a session changed. */
    push: () => {},
  }
  on('process.spawn', async function* (_$, e) {
    calls.spawned.push(e.argv)
    try {
      for (;;) {
        yield { stream: 'stdout' as const, text: `${JSON.stringify(calls.scan)}\n` }
        await new Promise<void>(resolve => (calls.push = resolve))
      }
    } finally {
      calls.watcherEnded = true
    }
  })
  on('fs.list', (_, e) => ({ value: String(e.path).endsWith('/sessions') ? calls.statusFiles : [] }))
  on('process.run', (_, e) => {
    calls.runs.push(e.argv)
    const isScan = String(e.argv[1] ?? '').endsWith('/bridge/scan.mjs')
    return {
      value: { exitCode: 0, stdout: isScan ? `${JSON.stringify(calls.scan)}\n` : '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
    }
  })
  on('fs.read', (_, e) => {
    if (!(e.path in calls.files)) throw new Error(`ENOENT: ${e.path}`)
    return { value: calls.files[e.path] as string }
  })
  on('fs.write', (_, e) => {
    calls.writes.push({ path: e.path, text: e.text })
    calls.files[e.path] = e.text
    return { value: undefined }
  })
  on('session.id', () => ({ value: 'self' }))
  on('command.register', () => ({ value: { command: 'tasklist' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', (_, e) => {
    calls.toasts.push(String(e.text))
    return { value: undefined }
  })
  on('ui.log', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  // Nothing to decide: these only tell the plugin the session's permission mode.
  return calls
}

// The test environment has timers; the hooks module's types leave them out.
declare const setTimeout: (fn: () => void, ms: number) => unknown
const settle = () => new Promise<void>(r => setTimeout(r, 20))

test('the pane sorts sessions into needs-you, running and done', async ($, on) => {
  const calls = engine(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await settle()
  expect(calls.runs.some(a => a[0] === 'node'), 'scanned at start').toBe(true)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Button', key: 'tab-overview' }))?.props.label).toBe('Needs you 3')
  expect((await ui.find({ type: 'Button', key: 'tab-running' }))?.props.label).toBe('Running 2')
  expect((await ui.find({ type: 'Button', key: 'tab-done' }))?.props.label).toBe('Done 1')
  expect((await ui.find({ type: 'Button', key: 'tab-all' }))?.props.label).toBe('All 7')

  expect(await ui.find({ type: 'Text', text: 'Allow: pnpm install --frozen-lockfile' }), 'approval card').toBeTruthy()
  expect(await ui.find({ type: 'Text', text: 'waiting 4 min' })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: 'Install the locked dependencies' })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: 'Publish release 2.4.0?' }), 'decision card').toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /Options: Publish now/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: 'Needs the staging database password' }), 'blocked card').toBeTruthy()
  expect(await ui.find({ type: 'Text', text: 'Checkout redesign · ~/work/checkout' })).toBeTruthy()

  // The newest running session shows its steps; the other only its current step.
  expect(await ui.find({ type: 'Text', text: '• Reproduce the timeout' })).toBeTruthy()
  expect((await ui.find({ type: 'Button', key: 'steps-self' }))?.props.label).toBe('Show 3 steps')
  expect(await ui.find({ type: 'Button', key: 'open-self' }), 'no jump to the session you are in').toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'done-open-readme' })).toBeTruthy()
  expect(await ui.find({ type: 'Button', key: 'done-open-old' }), 'older than a day').toBeUndefined()
  await ui.unmount()
})

test('Ignore hides a card until the session asks something new; Clear list empties Done', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  await ui.press({ key: 'ignore-release' })
  expect(await ui.find({ type: 'Text', text: 'Publish release 2.4.0?' }), 'hidden').toBeUndefined()
  expect((await ui.find({ type: 'Button', key: 'tab-overview' }))?.props.label).toBe('Needs you 2')
  expect((await ui.find({ type: 'Button', key: 'show-ignored' }))?.props.label).toBe('1 ignored · Show')

  await ui.press({ key: 'show-ignored' })
  expect(await ui.find({ type: 'Button', key: 'unignore-release' })).toBeTruthy()
  await ui.press({ key: 'unignore-release' })
  expect((await ui.find({ type: 'Button', key: 'tab-overview' }))?.props.label).toBe('Needs you 3')

  await ui.press({ key: 'clear-done' })
  expect(await ui.find({ type: 'Button', key: 'done-open-readme' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /since the list was cleared/ })).toBeTruthy()
  await ui.unmount()
})

test('Open session opens the Desktop deep link', async ($, on) => {
  const calls = engine(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'open-checkout' })
  expect(calls.runs.at(-1)).toEqual(['open', 'claude://claude.ai/epitaxy/local_checkout'])
  await ui.unmount()
})

test('the band counts what other sessions need and opens the pane', async ($, on) => {
  engine(on)
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box /> // nothing else draws in the band
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await settle()
  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await band.find({ type: 'Button', key: 'open-tasks' }))?.props.label).toBe('Tasks 3')
  expect((await band.find({ type: 'Text', text: /Checkout redesign/ }))?.text).toBe('Tasks · Checkout redesign waits for your approval · 2 more')
  await band.unmount()
})

test('the terminal draws the pane without images', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /━/ }), 'text progress bar').toBeTruthy()
  await ui.unmount()
})

test('an approval this session waits for is written for the other sessions, and cleared when the session ends', async ($, on) => {
  const calls = engine(on)
  on('tool.check', () => ({ decision: 'ask' }))
  on('session.end', () => ({ sessionId: 'self' }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const verdict = await $.tool.check({ tool: 'Bash', input: { command: 'pnpm install', description: 'Install' }, tool_use_id: 'toolu_1', approver: 'host' })
  expect(verdict.decision, 'the verdict is left as it was').toBe('ask')
  await settle()

  expect(calls.writes[0]?.path).toBe('/home/u/.claude/tasklist/live/self.json')
  const during = JSON.parse(calls.writes[0]?.text ?? '{}')
  expect(during.approvals?.[0]?.tool).toBe('Bash')
  expect(during.approvals?.[0]?.toolUseId).toBe('toolu_1')
  expect(during.approvals?.[0]?.input.command).toBe('pnpm install')

  await $.session.end({ sessionId: 'self', reason: 'other', resume: { id: 'self' } })
  expect(JSON.parse(calls.writes.at(-1)?.text ?? '{}').approvals).toEqual([])
})

test('a query without a call id, or an allowed call, writes nothing', async ($, on) => {
  const calls = engine(on)
  let decision: 'ask' | 'allow' = 'ask'
  on('tool.check', () => ({ decision }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.check({ tool: 'Bash', input: { command: 'ls' } })
  decision = 'allow'
  await $.tool.check({ tool: 'Bash', input: { command: 'ls' }, tool_use_id: 'toolu_2', approver: 'person' })
  await settle()
  expect(calls.writes).toEqual([])
})

test('a session whose status file changes is read again within seconds', async ($, on) => {
  const calls = engine(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await calls.clock.advance(2_000) // first look at the files
  await calls.clock.settle()
  const scans = () => calls.runs.filter(a => a[0] === 'node').length
  const before = scans()

  await calls.clock.advance(4_000)
  await calls.clock.settle()
  expect(scans(), 'nothing changed: no scan').toBe(before)

  // Another session took the action you picked: it went busy and rewrote its status file.
  calls.statusFiles = [{ ...calls.statusFiles[0]!, mtimeMs: NOW + 5_000 }]
  await calls.clock.advance(2_000)
  await calls.clock.settle()
  expect(scans(), 'changed: scanned again').toBe(before + 1)
})

/** Another session changed: its status file is rewritten, and the next look at the files rescans. */
async function sessionChanged(calls: ReturnType<typeof engine>, sessions: Record<string, unknown>[]) {
  calls.scan = { ...calls.scan, sessions }
  calls.statusFiles = [{ ...calls.statusFiles[0]!, mtimeMs: calls.statusFiles[0]!.mtimeMs + 1 }]
  await calls.clock.advance(2_000)
  await calls.clock.settle()
}

const withSession = (id: string, extra: Record<string, unknown>) =>
  SCAN.sessions.map(s => (s.sessionId === id ? { ...s, ...extra } : s)) as Record<string, unknown>[]

test('other sessions reaching a step, asking or finishing raise a toast; your own do not', async ($, on) => {
  const calls = engine(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await calls.clock.advance(2_000)
  await calls.clock.settle()
  expect(calls.toasts, 'the first scan is the baseline').toEqual([])

  await sessionChanged(calls, [
    ...withSession('nightly', {
      plan: [
        { content: 'Reproduce the timeout', status: 'completed' },
        { content: 'Write the failing test', status: 'in_progress' },
      ],
    }).map(s => (s.sessionId === 'self' ? { ...s, plan: [{ content: 'Something else', status: 'in_progress' }] } : s)),
    session('deploy', { name: 'Deploy', wrap: { recap: 'Built.', ask: 'Ship it?', blocked: false, actions: [], at: NOW } }),
  ])
  expect(calls.toasts).toEqual(['Deploy asks you: Ship it?', 'Nightly sync timeout · step 2/2: Write the failing test'])

  calls.toasts = []
  await sessionChanged(
    calls,
    withSession('nightly', { status: 'idle', wrap: { recap: 'Fixed the timeout.', blocked: false, actions: [], at: NOW } }),
  )
  expect(calls.toasts).toEqual(['✓ Nightly sync timeout finished: Fixed the timeout.'])
})

test('Notify cycles from every step to needs-you-and-finished to off', async ($, on) => {
  const calls = engine(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Button', key: 'notify' }))?.props.label).toBe('Notify: every step')
  await ui.press({ key: 'notify' })
  expect((await ui.find({ type: 'Button', key: 'notify' }))?.props.label).toBe('Notify: needs you & finished')
  await ui.unmount()
  await calls.clock.advance(2_000)
  await calls.clock.settle()
  calls.toasts = []

  await sessionChanged(
    calls,
    withSession('nightly', { plan: [{ content: 'Reproduce the timeout', status: 'completed' }, { content: 'Write the failing test', status: 'in_progress' }] }),
  )
  expect(calls.toasts, 'a step is not announced').toEqual([])
})

test('the band shows what is running when nothing needs you, and the pane shows the tool in flight', async ($, on) => {
  const calls = engine(on)
  calls.scan = {
    ...SCAN,
    sessions: [
      session('build', {
        name: 'Build',
        status: 'busy',
        promptAt: NOW - MIN,
        plan: [
          { content: 'Compile', status: 'completed' },
          { content: 'Run the tests', status: 'in_progress' },
        ],
        unanswered: [{ id: 'b1', name: 'Bash', input: { command: 'pnpm test', description: 'Run the unit tests' }, at: NOW }],
      }),
    ],
  }
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box />
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await settle()
  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await band.find({ type: 'Text', text: /running/ }))?.text).toBe('Tasks · 1 running · Build: step 2/2: Run the tests')
  await band.unmount()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /▸/ }))?.text).toBe('▸ Bash · Run the unit tests')
  await ui.unmount()
})

test('a step this session reaches is written at once for the other sessions', async ($, on) => {
  const calls = engine(on)
  on('tool.call', () => ({ result: { content: [] } }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: 'mcp__ccd_turn__update_plan', advance: true })
  await settle()
  const last = JSON.parse(calls.writes.at(-1)?.text ?? '{}')
  expect(calls.writes.at(-1)?.path).toBe('/home/u/.claude/tasklist/live/self.json')
  expect(last.progressAt).toBeGreaterThan(0)
})

test('the band keeps the button of every mod in one row and their lines in a list below', async ($, on) => {
  engine(on)
  // Another mod beneath drew the band in the shared layout: a button and a line.
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    return (
      <Box key="mods-band" flexDirection="column">
        <Box key="mods-band-buttons" flexDirection="row">
          <Button key="open-other" label="Other" onPress={() => undefined} />
        </Box>
        <Box key="mods-band-lines" flexDirection="column">
          <Text>Other · 2 red</Text>
        </Box>
      </Box>
    )
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await settle()
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const row = await ui.find({ type: 'Box', key: 'mods-band-buttons' })
  const labels = ((row as unknown as { children?: { props?: { label?: string } }[] })?.children ?? []).map(c => c.props?.label)
  expect(labels).toEqual(['Other', 'Tasks 3'])
  const lines = JSON.stringify(await ui.find({ type: 'Box', key: 'mods-band-lines' }))
  expect(lines).toContain('Other · 2 red')
  expect(lines).toContain('Tasks · Checkout redesign waits for your approval')
  await ui.unmount()
})

test('an open pane follows the sessions through the watcher, with no refresh', async ($, on) => {
  const calls = engine(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await settle()
  expect(calls.spawned, 'nothing watches before the pane is drawn').toEqual([])

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await settle()
  expect(String(calls.spawned[0]?.[1])).toMatch(/\/bridge\/watch\.mjs$/)
  expect(await ui.find({ type: 'Text', text: '• Reproduce the timeout' })).toBeTruthy()

  // Nightly reaches its next step: the watcher prints a new line, and the pane shows it.
  calls.scan = {
    ...calls.scan,
    sessions: withSession('nightly', {
      plan: [
        { content: 'Reproduce the timeout', status: 'completed' },
        { content: 'Write the failing test', status: 'in_progress' },
      ],
    }),
  }
  calls.push()
  await settle()
  expect(await ui.find({ type: 'Text', text: '• Write the failing test' }), 'drawn without any refresh').toBeTruthy()
  await ui.unmount()
})

test('Done lists every task of the last day, by what was asked, ten at a time', async ($, on) => {
  const calls = engine(on)
  const past = Array.from({ length: 11 }, (_, n) => ({
    promptAt: NOW - (n + 2) * 60 * MIN,
    prompt: `Task number ${n + 1}`,
    wrap: { recap: `Recap ${n + 1}`, blocked: false, actions: [], at: NOW - (n + 2) * 60 * MIN + MIN },
    endAt: NOW - (n + 2) * 60 * MIN + MIN,
  }))
  calls.scan = {
    ...SCAN,
    sessions: [session('worker', { name: 'Busy bee', wrap: { recap: 'Latest done.', blocked: false, actions: [], at: NOW - MIN }, prompt: 'Latest task', history: past })],
  }
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await settle()
  expect((await ui.find({ type: 'Button', key: 'tab-done' }))?.props.label).toBe('Done 12')
  expect((await ui.find({ type: 'Button', key: 'done-open-worker' }))?.props.label).toBe('✓ Latest task')
  expect(await ui.find({ type: 'Text', text: 'Recap 1' })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: 'Recap 11' }), 'the eleventh past task waits behind Show more').toBeUndefined()
  expect((await ui.find({ type: 'Button', key: 'done-more' }))?.props.label).toBe('Show 2 more')
  await ui.press({ key: 'done-more' })
  expect(await ui.find({ type: 'Text', text: 'Recap 11' })).toBeTruthy()
  await ui.unmount()
})

test('the Done range cycles 6 h, 24 h, 3 days, 7 days, and the watcher restarts with it', async ($, on) => {
  const calls = engine(on)
  // A task finished two days ago: outside 24 h, inside 3 days.
  calls.scan = {
    ...SCAN,
    sessions: [
      session('old2', {
        name: 'Two days ago',
        history: [{ promptAt: NOW - 49 * 60 * MIN, prompt: 'Old ask', wrap: { recap: 'Old recap', blocked: false, actions: [] }, endAt: NOW - 48 * 60 * MIN }],
      }),
    ],
  }
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await settle()
  expect((await ui.find({ type: 'Button', key: 'done-range' }))?.props.label).toBe('Last 24 h')
  expect(calls.spawned.at(-1)).toContain('24')
  expect(await ui.find({ type: 'Text', text: 'Old recap' })).toBeUndefined()

  await ui.press({ key: 'done-range' })
  await settle()
  expect((await ui.find({ type: 'Button', key: 'done-range' }))?.props.label).toBe('Last 3 days')
  expect(calls.spawned.at(-1)?.slice(-2)).toEqual(['--history-hours', '72'])
  expect(await ui.find({ type: 'Text', text: 'Old recap' }), 'two days back is inside 3 days').toBeTruthy()

  await ui.press({ key: 'done-range' })
  await ui.press({ key: 'done-range' })
  expect((await ui.find({ type: 'Button', key: 'done-range' }))?.props.label).toBe('Last 6 h')
  await ui.unmount()
})

const SETTINGS = '/home/u/.claude/tasklist/settings.json'
const savedSettings = (calls: { files: Record<string, string> }): (Shared & { updatedAt: number }) | null => JSON.parse(calls.files[SETTINGS] ?? 'null')

test('Clear list, Ignore and Notify are saved where every session reads them', async ($, on) => {
  const calls = engine(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  await ui.press({ key: 'clear-done' })
  expect(savedSettings(calls)?.clearedAt).toBe(NOW)
  await ui.press({ key: 'ignore-release' })
  expect(Object.keys(savedSettings(calls)?.ignored ?? {})).toEqual(['release'])
  expect(savedSettings(calls)?.clearedAt, 'an ignore keeps the clear').toBe(NOW)
  await ui.press({ key: 'notify' })
  expect(savedSettings(calls)?.notify).toBe('important')

  // Showing a section or the steps is this pane's own business.
  const before = calls.files[SETTINGS]
  await ui.press({ key: 'show-ignored' })
  expect(calls.files[SETTINGS]).toBe(before)
  await ui.unmount()
})

test('a list cleared in another session clears here too, with no refresh', async ($, on) => {
  const calls = engine(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await settle()
  expect(await ui.find({ type: 'Button', key: 'done-open-readme' })).toBeTruthy()

  // Another session pressed Clear list and set Notify to off: the watcher's next line carries the file.
  calls.scan = { ...calls.scan, settings: { ignored: {}, clearedAt: NOW, notify: 'off', historyHours: 24, updatedAt: NOW + 5 } } as typeof calls.scan
  calls.push()
  await settle()
  expect(await ui.find({ type: 'Button', key: 'done-open-readme' })).toBeUndefined()
  expect((await ui.find({ type: 'Button', key: 'notify' }))?.props.label).toBe('Notify: off')
  await ui.unmount()
})

test('a session that starts later takes over the shared settings', async ($, on) => {
  const calls = engine(on)
  calls.files[SETTINGS] = JSON.stringify({ ignored: {}, clearedAt: NOW, notify: 'important', historyHours: 72, updatedAt: NOW - MIN })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await settle()
  expect(await ui.find({ type: 'Button', key: 'done-open-readme' })).toBeUndefined()
  expect((await ui.find({ type: 'Button', key: 'notify' }))?.props.label).toBe('Notify: needs you & finished')
  expect(calls.spawned.at(-1)).toContain('72')
  await ui.unmount()
})

test('a range picked in another session restarts the watcher with it', async ($, on) => {
  const calls = engine(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await settle()
  expect(calls.spawned.at(-1)).toContain('24')

  calls.scan = { ...calls.scan, settings: { ignored: {}, clearedAt: 0, notify: 'all', historyHours: 168, updatedAt: NOW + 5 } } as typeof calls.scan
  calls.push()
  await settle()
  await calls.clock.advance(1)
  await calls.clock.settle()
  await settle()
  expect(calls.spawned.at(-1)).toContain('168')
  await ui.unmount()
})

test('a malformed settings file changes nothing', async ($, on) => {
  const calls = engine(on)
  calls.files[SETTINGS] = JSON.stringify({ clearedAt: 'yesterday', notify: 'loud', historyHours: 5, updatedAt: NOW })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await settle()
  expect(await ui.find({ type: 'Button', key: 'done-open-readme' })).toBeTruthy()
  expect((await ui.find({ type: 'Button', key: 'notify' }))?.props.label).toBe('Notify: every step')
  await ui.unmount()
})

test('a plain reply that asks something is a decision; one that does not is done', async ($, on) => {
  const calls = engine(on)
  calls.scan = {
    ...calls.scan,
    sessions: [
      ...calls.scan.sessions,
      session('billing', {
        name: 'Billing launch',
        prompt: 'anything left?',
        promptAt: NOW - 6 * MIN,
        lastText: { text: 'Masih ada.\n\n**Butuh keputusan kamu**\n1. **Toko:** RevenueCat atau langsung.', ask: 'Butuh keputusan kamu', at: NOW - 5 * MIN },
      }),
      session('explain', {
        name: 'Explain the cache',
        prompt: 'how does the cache work?',
        promptAt: NOW - 9 * MIN,
        lastText: { text: 'It keeps the place per transcript.', at: NOW - 8 * MIN },
      }),
    ],
  }
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await settle()
  expect(await ui.find({ type: 'Text', text: 'Butuh keputusan kamu' }), 'the asking line is the card title').toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /Toko: RevenueCat/ }), 'the reply is its body').toBeTruthy()
  expect((await ui.find({ type: 'Button', key: 'tab-overview' }))?.props.label).toBe('Needs you 4')
  expect((await ui.find({ type: 'Button', key: 'done-open-explain' }))?.props.label).toBe('✓ how does the cache work?')

  // Ignore holds until the session replies again.
  await ui.press({ key: 'ignore-billing' })
  expect((await ui.find({ type: 'Button', key: 'tab-overview' }))?.props.label).toBe('Needs you 3')
  await ui.unmount()
})

test('the numbered list a reply ends with is on its card, and each item can be kept for later', async ($, on) => {
  const calls = engine(on)
  calls.scan = {
    ...calls.scan,
    sessions: [
      ...calls.scan.sessions,
      session('billing', {
        name: 'Billing launch',
        prompt: 'next?',
        promptAt: NOW - 6 * MIN,
        lastText: {
          text: 'Two ways on:\n\n1. Show the options on the card\n2. Keep them in a Later list\n\nWhich one?',
          ask: 'Which one?',
          options: ['Show the options on the card', 'Keep them in a Later list'],
          at: NOW - 5 * MIN,
        },
      }),
    ],
  }
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await settle()
  expect(await ui.find({ type: 'Text', text: '1. Show the options on the card' })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /Two ways on/ }), 'the opening is the body').toBeTruthy()
  expect(await ui.find({ type: 'Button', key: 'later-open-billing' }), 'nothing kept yet').toBeUndefined()

  await ui.press({ key: 'keep-billing-1' })
  const kept = savedSettings(calls)?.later ?? []
  expect(kept.map(l => [l.text, l.sessionId, l.name, l.at])).toEqual([['Keep them in a Later list', 'billing', 'Billing launch', NOW]])
  expect(await ui.find({ type: 'Button', key: 'keep-billing-1' }), 'kept once').toBeUndefined()
  expect((await ui.find({ type: 'Button', key: 'tab-later' }))?.props.label).toBe('Later 1')
  expect(await ui.find({ type: 'Text', text: 'Keep them in a Later list' }), 'the Later card').toBeTruthy()

  // Done moves it to Done recently; Remove drops it.
  const id = kept[0]!.id
  await ui.press({ key: `later-done-later-${id}` })
  expect(savedSettings(calls)?.later?.[0]?.doneAt).toBe(NOW)
  expect((await ui.find({ type: 'Button', key: 'tab-later' }))?.props.label).toBe('Later 0')
  expect((await ui.find({ type: 'Button', key: `done-open-later-${id}` }))?.props.label).toBe('✓ Keep them in a Later list')

  await ui.press({ key: 'keep-billing-0' })
  const second = savedSettings(calls)?.later?.find(l => l.doneAt === undefined)
  expect(second?.text).toBe('Show the options on the card')
  await ui.press({ key: `later-drop-later-${second!.id}` })
  expect(savedSettings(calls)?.later?.map(l => l.text)).toEqual(['Keep them in a Later list'])
  await ui.unmount()
})

test('an item kept in another session shows in Later here, with no refresh', async ($, on) => {
  const calls = engine(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await settle()
  const entry = { id: 'x:1', text: 'Close the milestone', sessionId: 'gone', name: 'Release prep', at: NOW - 60 * MIN }
  calls.scan = { ...calls.scan, settings: { ignored: {}, clearedAt: 0, notify: 'all', historyHours: 24, later: [entry, { bad: true }], updatedAt: NOW + 5 } } as typeof calls.scan
  calls.push()
  await settle()
  expect((await ui.find({ type: 'Button', key: 'tab-later' }))?.props.label, 'a malformed entry is left out').toBe('Later 1')
  expect(await ui.find({ type: 'Text', text: 'Close the milestone' })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: 'kept 1 h ago' })).toBeTruthy()
  await ui.unmount()
})

test('an ask a session passed on from the one it started is settled once that one moves on', async ($, on) => {
  const calls = engine(on)
  const base = calls.scan
  const relay = (childPromptAt: number, childWrap: Record<string, unknown>) => ({
    ...base,
    sessions: [
      ...base.sessions,
      session('parent', {
        name: 'Check the DNS error',
        hostSessionId: 'local_parent-1',
        prompt: 'go',
        promptAt: NOW - 30 * MIN,
        lastText: {
          text: 'Session [Fix the logo](#local_child-1) found the cause and waits for your approval of the migration.',
          ask: 'Session Fix the logo found the cause and waits for your approval of the migration.',
          about: ['local_child-1'],
          at: NOW - 10 * MIN,
        },
      }),
      session('child', { name: 'Fix the logo', hostSessionId: 'local_child-1', prompt: 'look into it', promptAt: childPromptAt, wrap: childWrap }),
    ],
  })
  // The child still waits, with its own card: the parent's copy of the ask is left out.
  calls.scan = relay(NOW - 20 * MIN, { ask: 'Run the migration?', blocked: false, actions: [], at: NOW - 11 * MIN })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await settle()
  expect(await ui.find({ type: 'Text', text: 'Run the migration?' })).toBeTruthy()
  expect(await ui.find({ type: 'Button', key: 'ignore-parent' }), 'no second card for the same ask').toBeUndefined()

  // Answered in the child: nothing is left waiting.
  calls.scan = relay(NOW - 5 * MIN, { recap: 'Migrated.', blocked: false, actions: [], at: NOW - 2 * MIN })
  calls.push()
  await settle()
  expect(await ui.find({ type: 'Button', key: 'ignore-parent' })).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'ignore-child' })).toBeUndefined()
  expect((await ui.find({ type: 'Button', key: 'done-open-parent' }))?.props.label).toBe('✓ go')
  expect(await ui.find({ type: 'Text', text: /^Session Fix the logo found/ }), 'the link reads as its name').toBeTruthy()

  // A child that has not moved on and asks nothing itself: the parent's card is all there is.
  calls.scan = relay(NOW - 20 * MIN, { recap: 'Found the cause.', blocked: false, actions: [], at: NOW - 11 * MIN })
  calls.push()
  await settle()
  expect(await ui.find({ type: 'Button', key: 'ignore-parent' })).toBeTruthy()
  await ui.unmount()
})

// What the person typing `/tasklist demo` at the prompt sends.
const demoCommand = { command: 'tasklist', args: 'demo', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } } as unknown as CommandRunInput

test('/tasklist demo reads made-up sessions, and leaves the real settings alone', async ($, on) => {
  const calls = engine(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await settle()
  const reply = await $.command.run(demoCommand)
  expect(String(reply?.text)).toMatch(/demo sessions/)
  expect(calls.runs.some(a => String(a[1]).endsWith('/bridge/demo.mjs') && a[2] === '/home/u/.claude/tasklist/demo')).toBe(true)
  await settle()
  expect(calls.spawned.at(-1)).toEqual(expect.arrayContaining(['--config', '/home/u/.claude/tasklist/demo', '--no-pid-check']))

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await settle()
  await ui.press({ key: 'clear-done' })
  expect(calls.files[SETTINGS], 'Clear list writes nothing in the demo').toBeUndefined()
  expect(calls.toasts.at(-1)).toMatch(/off in the demo/)

  await $.command.run(demoCommand)
  await settle()
  expect(calls.spawned.at(-1)).not.toContain('--no-pid-check')
  await ui.unmount()
})

test('an ask nobody can answer is never reported; one the host or a person answers is', async ($, on) => {
  const calls = engine(on)
  on('tool.check', () => ({ decision: 'ask' }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  // No approver: dontAsk, or a headless session with nobody to ask.
  await $.tool.check({ tool: 'Bash', input: { command: 'make deploy' }, tool_use_id: 'toolu_n' })
  await settle()
  expect(calls.writes.filter(w => w.path.endsWith('/live/self.json'))).toEqual([])

  // The desktop app answers every ask as the host, putting it to the person.
  await $.tool.check({ tool: 'Bash', input: { command: 'make deploy' }, tool_use_id: 'toolu_h', approver: 'host' })
  await settle()
  expect(JSON.parse(calls.writes.at(-1)?.text ?? '{}').approvals?.[0]?.toolUseId).toBe('toolu_h')
  await $.tool.check({ tool: 'Bash', input: { command: 'make test' }, tool_use_id: 'toolu_p', approver: 'person' })
  await settle()
  expect(JSON.parse(calls.writes.at(-1)?.text ?? '{}').approvals).toHaveLength(2)
})

test('a session in bypass or dontAsk mode shows no approval card: its mode settles the ask', async ($, on) => {
  const calls = engine(on)
  const approval = { toolUseId: 'toolu_b', tool: 'mcp__claude-in-chrome__browser_batch', input: { actions: '[]' }, at: NOW - MIN }
  const base = calls.scan
  const withMode = (permissionMode: string) => ({
    ...base,
    sessions: [...base.sessions, session('browse', { name: 'Browse the site', status: 'busy', promptAt: NOW - 5 * MIN, permissionMode, approvals: [approval] })],
  })
  calls.scan = withMode('bypassPermissions')
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await settle()
  expect(await ui.find({ type: 'Button', key: 'ignore-browse' })).toBeUndefined()

  calls.scan = withMode('dontAsk')
  calls.push()
  await settle()
  expect(await ui.find({ type: 'Button', key: 'ignore-browse' })).toBeUndefined()

  // Back in the default mode, the same ask waits for the person.
  calls.scan = withMode('default')
  calls.push()
  await settle()
  expect(await ui.find({ type: 'Button', key: 'ignore-browse' })).toBeTruthy()
  await ui.unmount()
})
