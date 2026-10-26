// node --test tests/bridge
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { readTurn, scan } from '../../bridge/scan.mjs'

const dirs = []
after(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })))

const T0 = Date.UTC(2026, 9, 26, 9, 0, 0)
const ts = min => new Date(T0 + min * 60_000).toISOString()

const prompt = (text, min) => ({ type: 'user', timestamp: ts(min), message: { role: 'user', content: text } })
const said = (text, min) => ({ type: 'assistant', timestamp: ts(min), message: { role: 'assistant', content: [{ type: 'text', text }] } })
const use = (id, name, input, min) => ({
  type: 'assistant',
  timestamp: ts(min),
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
})
const result = (id, min) => ({
  type: 'user',
  timestamp: ts(min),
  toolUseResult: 'ok',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
})
const jsonl = msgs => msgs.map(m => JSON.stringify(m)).join('\n') + '\n'

function config(sessions) {
  const dir = mkdtempSync(join(tmpdir(), 'tasklist-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'sessions'))
  sessions.forEach((s, n) => {
    const { transcript, live, project, ...status } = s
    writeFileSync(join(dir, 'sessions', `${1000 + n}.json`), JSON.stringify({ pid: 1000 + n, ...status }))
    if (transcript) {
      const folder = join(dir, 'projects', project ?? status.cwd.replace(/[^A-Za-z0-9]/g, '-'))
      mkdirSync(folder, { recursive: true })
      writeFileSync(join(folder, `${status.sessionId}.jsonl`), jsonl(transcript))
    }
    if (live) {
      mkdirSync(join(dir, 'tasklist', 'live'), { recursive: true })
      writeFileSync(join(dir, 'tasklist', 'live', `${status.sessionId}.json`), JSON.stringify(live))
    }
  })
  return dir
}

test('a task list is replayed from its full list through advance, done and start', () => {
  const turn = readTurn(
    jsonl([
      prompt('build it', 0),
      use('p1', 'mcp__ccd_turn__update_plan', { items: [{ content: 'A', status: 'in_progress' }, { content: 'B', status: 'pending' }, { content: 'C', status: 'pending' }, { content: 'D', status: 'pending' }] }, 1),
      result('p1', 1),
      use('p2', 'mcp__ccd_turn__update_plan', { advance: true }, 2),
      result('p2', 2),
      use('p3', 'mcp__ccd_turn__update_plan', { done: [2], start: 4 }, 3),
      result('p3', 3),
    ]),
    true,
  )
  assert.deepEqual(
    turn.plan.map(i => i.status),
    ['completed', 'completed', 'pending', 'in_progress'],
  )
  assert.equal(turn.prompt, 'build it')
  assert.equal(turn.promptAt, T0)
})

test('the next-step box is read, and marks the task list done', () => {
  const turn = readTurn(
    jsonl([
      prompt('ship', 0),
      use('p1', 'mcp__ccd_turn__update_plan', { items: [{ content: 'A', status: 'in_progress' }] }, 1),
      result('p1', 1),
      use('w1', 'mcp__ccd_turn__wrap_up', { recap: 'Built and tested.', ask: 'Publish v2?', actions: [{ label: 'Publish' }, { action: 'commit' }] }, 2),
      result('w1', 2),
      said('Built.', 3),
    ]),
    true,
  )
  assert.equal(turn.wrap.recap, 'Built and tested.')
  assert.equal(turn.wrap.ask, 'Publish v2?')
  assert.equal(turn.wrap.blocked, false)
  assert.deepEqual(turn.wrap.actions, ['Publish', 'commit'])
  assert.deepEqual(turn.plan.map(i => i.status), ['completed'])
  assert.equal(turn.lastText.text, 'Built.')
})

test('a wrap-up from an earlier turn does not count for the new one', () => {
  const turn = readTurn(
    jsonl([
      prompt('first', 0),
      use('w1', 'mcp__ccd_turn__wrap_up', { recap: 'Old.' }, 1),
      result('w1', 1),
      prompt('second', 5),
      said('Working on it.', 6),
    ]),
    true,
  )
  assert.equal(turn.wrap, null)
  assert.equal(turn.prompt, 'second')
  assert.equal(turn.plan, null)
})

test('an unanswered question stays listed; answered tool calls do not', () => {
  const turn = readTurn(
    jsonl([
      prompt('pick', 0),
      use('b1', 'Bash', { command: 'ls', description: 'List' }, 1),
      result('b1', 1),
      use('q1', 'AskUserQuestion', { questions: [{ question: 'Which DB?', header: 'DB', options: [{ label: 'Postgres' }, { label: 'MySQL' }] }] }, 2),
    ]),
    true,
  )
  assert.equal(turn.unanswered.length, 1)
  assert.equal(turn.unanswered[0].name, 'AskUserQuestion')
  assert.deepEqual(turn.unanswered[0].input.questions[0].options, ['Postgres', 'MySQL'])
})

test('a notification turn that left nothing behind shows the turn before it', () => {
  const turn = readTurn(
    jsonl([
      prompt('release it', 0),
      use('w1', 'mcp__ccd_turn__wrap_up', { recap: 'Released.' }, 1),
      result('w1', 1),
      prompt('<task-notification>done</task-notification>', 9),
    ]),
    true,
  )
  assert.equal(turn.prompt, 'release it')
  assert.equal(turn.wrap.recap, 'Released.')
})

test('a window that starts inside a turn asks for a larger window', () => {
  assert.equal(readTurn(jsonl([said('half way', 1)]), false), undefined)
  assert.equal(readTurn(jsonl([said('half way', 1)]), true).lastText.text, 'half way')
})

test('scan lists live sessions with their transcript and reported approvals', () => {
  const dir = config([
    {
      sessionId: 'aaa',
      hostSessionId: 'local_aaa',
      cwd: '/work/shop',
      name: 'Checkout',
      status: 'busy',
      transcript: [prompt('install', 0), use('b1', 'Bash', { command: 'pnpm i' }, 1)],
      live: { sessionId: 'aaa', approvals: [{ toolUseId: 'b1', tool: 'Bash', input: { command: 'pnpm i' }, at: T0 + 60_000 }] },
    },
    // Its transcript sits under another project folder (a worktree move): still found.
    { sessionId: 'bbb', cwd: '/work/api', name: 'API', status: 'idle', project: '-elsewhere', transcript: [prompt('hi', 0), said('Hello.', 1)] },
    // Nothing typed yet, a warm spare: both left out.
    { sessionId: 'ccc', cwd: '/work/new', name: 'New', status: 'idle' },
    { sessionId: 'ddd', cwd: '/work/x', status: 'idle', spare: true, transcript: [prompt('x', 0)] },
  ])
  const out = scan({ config: dir, pidCheck: false })
  assert.deepEqual(out.errors, [])
  assert.deepEqual(out.sessions.map(s => s.sessionId).sort(), ['aaa', 'bbb'])
  const a = out.sessions.find(s => s.sessionId === 'aaa')
  assert.equal(a.hostSessionId, 'local_aaa')
  assert.equal(a.approvals[0].tool, 'Bash')
  assert.equal(a.unanswered[0].input.command, 'pnpm i')
  assert.equal(out.sessions.find(s => s.sessionId === 'bbb').lastText.text, 'Hello.')
})

test('sessions whose process is gone are left out', () => {
  const dir = config([{ sessionId: 'eee', cwd: '/w', status: 'idle', transcript: [prompt('x', 0)] }])
  // A pid above macOS's and Linux's default limits: no process has it.
  writeFileSync(join(dir, 'sessions', '1000.json'), JSON.stringify({ pid: 2 ** 22 + 12345, sessionId: 'eee', cwd: '/w', status: 'idle' }))
  assert.equal(scan({ config: dir, pidCheck: true }).sessions.length, 0)
})
