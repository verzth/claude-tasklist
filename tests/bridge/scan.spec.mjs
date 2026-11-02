// node --test tests/bridge
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { advance, askLine, askOf, diskStore, optionLines, parseArgs, readTurn, scan } from '../../bridge/lib.mjs'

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
  )
  assert.equal(turn.unanswered.length, 1)
  assert.equal(turn.unanswered[0].name, 'AskUserQuestion')
  assert.deepEqual(turn.unanswered[0].input.questions[0].options, ['Postgres', 'MySQL'])
})

test('a notification continues the task it belongs to; the next typed prompt starts a new one', () => {
  const turn = readTurn(
    jsonl([
      prompt('release it', 0),
      use('w1', 'mcp__ccd_turn__wrap_up', { recap: 'Released.' }, 1),
      result('w1', 1),
      prompt('<task-notification>done</task-notification>', 9),
      said('The background check passed too.', 10),
    ]),
  )
  assert.equal(turn.prompt, 'release it')
  assert.equal(turn.wrap.recap, 'Released.')
  assert.equal(turn.history.length, 0)
})

test('finished tasks are kept as history: one per typed prompt that kept a task list, wrapped up or replied', () => {
  const turn = readTurn(
    jsonl([
      prompt('first', 0),
      use('w1', 'mcp__ccd_turn__wrap_up', { recap: 'First done.' }, 1),
      result('w1', 1),
      prompt('just a question', 2),
      said('An answer.', 3),
      prompt('second', 4),
      use('p1', 'mcp__ccd_turn__update_plan', { items: [{ content: 'A', status: 'in_progress' }] }, 5),
      result('p1', 5),
      use('w2', 'mcp__ccd_turn__wrap_up', { recap: 'Second done.' }, 6),
      result('w2', 6),
      prompt('interrupted', 7),
      prompt('third', 8),
      said('Working.', 9),
    ]),
  )
  assert.deepEqual(
    turn.history.map(h => [h.prompt, h.wrap?.recap ?? h.lastText?.text]),
    [['first', 'First done.'], ['just a question', 'An answer.'], ['second', 'Second done.']],
    'a prompt that got no answer at all is left out',
  )
  assert.deepEqual(turn.history[2].plan.map(i => i.status), ['completed'])
  assert.equal(turn.prompt, 'third')
})

test('a transcript is read once, then only what was appended', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tasklist-'))
  dirs.push(dir)
  const path = join(dir, 't.jsonl')
  writeFileSync(path, jsonl([prompt('build', 0), use('p1', 'mcp__ccd_turn__update_plan', { items: [{ content: 'A', status: 'in_progress' }, { content: 'B', status: 'pending' }] }, 1)]))
  const now = T0 + 10 * 60_000
  const first = advance(undefined, path, now)
  const offset = first.offset
  assert.ok(offset > 0)
  appendFileSync(path, jsonl([use('p2', 'mcp__ccd_turn__update_plan', { advance: true }, 2)]))
  const second = advance(first, path, now)
  assert.ok(second.offset > offset)
  assert.deepEqual(second.open.plan.map(i => i.status), ['completed', 'in_progress'])
  // A half-written last line waits for its end.
  appendFileSync(path, '{"type":"assistant","timestamp":"')
  assert.equal(advance(second, path, now).offset, second.offset)
})

test('tasks older than a day drop out of the history', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tasklist-'))
  dirs.push(dir)
  const path = join(dir, 't.jsonl')
  writeFileSync(path, jsonl([prompt('old', 0), use('w1', 'mcp__ccd_turn__wrap_up', { recap: 'Old.' }, 1), result('w1', 1), prompt('new', 60 * 23)]))
  assert.equal(advance(undefined, path, T0 + 2 * 60_000).history.length, 1)
  assert.equal(advance(undefined, path, T0 + 25 * 60 * 60_000).history.length, 0)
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
  const out = scan({ config: dir, pidCheck: false, store: diskStore(dir) })
  assert.deepEqual(out.errors, [])
  assert.deepEqual(readdirSync(join(dir, 'tasklist', 'cache')).sort(), ['aaa.json', 'bbb.json'], 'places kept for the next scan')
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

test('the watcher keeps running with its stdin closed, and prints the sessions at once', async () => {
  const { spawn } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const dir = config([{ sessionId: 'fff', cwd: '/w', status: 'busy', transcript: [prompt('go', 0)] }])
  const script = fileURLToPath(new URL('../../bridge/watch.mjs', import.meta.url))
  const child = spawn(process.execPath, [script, '--config', dir, '--every', '200', '--no-pid-check'], { stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  child.stdout.on('data', d => (out += d))
  await new Promise(r => setTimeout(r, 1200))
  const alive = child.exitCode === null
  child.kill('SIGTERM')
  await new Promise(r => child.once('exit', r))
  assert.equal(alive, true, 'still running after a second')
  const first = JSON.parse(out.split('\n')[0])
  assert.deepEqual(first.sessions.map(s => s.sessionId), ['fff'])
})

test('the range is an option: a longer one reads the transcript again, further back', () => {
  assert.equal(parseArgs(['--history-hours', '72']).historyMs, 72 * 60 * 60 * 1000)
  assert.equal(parseArgs(['--history-hours', 'x']).historyMs, undefined)
  const dir = mkdtempSync(join(tmpdir(), 'tasklist-'))
  dirs.push(dir)
  const path = join(dir, 't.jsonl')
  writeFileSync(path, jsonl([prompt('old', 0), use('w1', 'mcp__ccd_turn__wrap_up', { recap: 'Old.' }, 1), result('w1', 1), prompt('new', 60 * 47)]))
  const now = T0 + 48 * 60 * 60_000
  const day = advance(undefined, path, now)
  assert.equal(day.history.length, 0, 'two days back is outside a day')
  const threeDays = advance(day, path, now, 72 * 60 * 60 * 1000)
  assert.notEqual(threeDays, day, 'read again for the longer range')
  assert.equal(threeDays.history.length, 1)
  assert.equal(advance(threeDays, path, now).history.length, 1, 'a shorter range keeps what was read; view() trims it')
})

test('the shared settings file is passed through with the scan, and left out when absent', () => {
  const dir = config([])
  const store = new Map()
  const mem = { get: id => store.get(id), set: (id, s) => store.set(id, s) }
  assert.equal(scan({ config: dir, pidCheck: false, store: mem }).settings, undefined)
  mkdirSync(join(dir, 'tasklist'), { recursive: true })
  const settings = { ignored: {}, clearedAt: 5, notify: 'off', historyHours: 72, updatedAt: 9 }
  writeFileSync(join(dir, 'tasklist', 'settings.json'), JSON.stringify(settings))
  assert.deepEqual(scan({ config: dir, pidCheck: false, store: mem }).settings, settings)
  writeFileSync(join(dir, 'tasklist', 'settings.json'), '{"half')
  assert.equal(scan({ config: dir, pidCheck: false, store: mem }).settings, undefined, 'a file caught mid-write is skipped')
})

test('a reply asks the person when it ends with a question or hands a decision back', () => {
  // A question in the last lines.
  assert.equal(askLine('Done with 1 and 2.\n\nShould I merge to develop and push?'), 'Should I merge to develop and push?')
  assert.equal(askLine('Saran saya: cek nomor 1 dulu. **Mau yang mana?**'), 'Saran saya: cek nomor 1 dulu. Mau yang mana?')
  // Deciding wording anywhere, in English or Indonesian; the line comes back without markdown.
  assert.equal(askLine('Masih ada.\n\n**Butuh keputusan kamu**\n1. **Toko:** RevenueCat atau langsung.'), 'Butuh keputusan kamu')
  assert.equal(askLine('Built and tested.\nPromoting to main needs your go-ahead.\nNothing else changed.'), 'Promoting to main needs your go-ahead.')
  assert.equal(askLine('- Tolong konfirmasi nama domainnya.'), 'Tolong konfirmasi nama domainnya.')
  // Not asking: a statement, a question early in a long explanation, or a question inside code.
  assert.equal(askLine('All tests pass. The release is up.'), undefined)
  assert.equal(askLine('Why did it fail? The port was taken.\nI moved it to 8081.\nIt runs now.\nTests pass.'), undefined)
  assert.equal(askLine('Run this:\n```\nread -p "Continue?"\n```'), undefined)
  assert.equal(askLine('We decided on gRPC last week, so the client is generated.'), undefined)
})

test('the line a reply asks with is kept with the turn, and with its history entry', () => {
  const turn = readTurn(jsonl([prompt('anything left?', 0), said('Two things.\n\nShould I do 1 and 2 now?', 1), prompt('yes', 2), said('Both done.', 3)]))
  assert.equal(turn.history[0].lastText.ask, 'Should I do 1 and 2 now?')
  assert.equal(turn.lastText.ask, undefined)
})

test('the demo sessions read as every kind of card, with no errors', async () => {
  const { execFileSync } = await import('node:child_process')
  const dir = mkdtempSync(join(tmpdir(), 'tasklist-demo-'))
  dirs.push(dir)
  execFileSync(process.execPath, [new URL('../../bridge/demo.mjs', import.meta.url).pathname, dir])
  const out = scan({ config: dir, pidCheck: false, store: { get: () => undefined, set: () => {} } })
  assert.deepEqual(out.errors, [])
  assert.equal(out.sessions.length, 7)
  const by = Object.fromEntries(out.sessions.map(s => [s.sessionId, s]))
  assert.equal(by['demo-checkout'].approvals.length, 1)
  assert.equal(by['demo-release'].wrap.ask, 'Publish release 2.4.0?')
  assert.equal(by['demo-migrate'].wrap.blocked, true)
  assert.equal(by['demo-nightly'].unanswered.at(-1).name, 'Bash')
  assert.equal(by['demo-mobile'].history.length, 1)
  assert.deepEqual(by['demo-release'].lastText.options, ['Announce it in the changelog', 'Close the 2.4 milestone', 'Plan the 2.4.1 bug fixes'])
  const later = JSON.parse(readFileSync(join(dir, 'later.json'), 'utf8'))
  assert.equal(later.length, 4)
  assert.ok(later.every(l => out.sessions.some(s => s.sessionId === l.sessionId)), 'every kept item belongs to a demo session')
})

test('an ask that links to another desktop session names it, and reads the link as its name', () => {
  assert.deepEqual(askOf('Sesi [Fix logo](#local_be04-58c2) menunggu persetujuan Anda untuk migrasi.\n\n- detail'), {
    line: 'Sesi Fix logo menunggu persetujuan Anda untuk migrasi.',
    about: ['local_be04-58c2'],
  })
  assert.deepEqual(askOf('See [the docs](https://example.com). Should I merge?'), { line: 'See the docs. Should I merge?' })
})

test('the permission mode is the one the last prompt line recorded', () => {
  const line = (mode, text) => JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), permissionMode: mode, message: { role: 'user', content: text } })
  assert.equal(readTurn(`${line('default', 'one')}\n${line('bypassPermissions', 'two')}\n`).permissionMode, 'bypassPermissions')
  assert.equal(readTurn(`${line('bypassPermissions', 'one')}\n${line('default', 'two')}\n`).permissionMode, 'default')
  assert.equal(readTurn(JSON.stringify({ type: 'user', message: { role: 'user', content: 'x' } })).permissionMode, undefined)
})

test('the numbered list a reply ends with is read as its options', () => {
  assert.deepEqual(optionLines('Two ways:\n\n1. **Cards:** show them on the card\n2. `Later` list\n   with a done button\n\nWhich one?'), [
    'Cards: show them on the card',
    'Later list',
  ])
  assert.deepEqual(optionLines('1) one\n2) two\n3) three'), ['one', 'two', 'three'])
  // A list in the middle of an explanation, a lone item, a list not counted from 1, and code are not options.
  assert.deepEqual(optionLines('Steps:\n1. read\n2. write\n\nThen a\nlong\nexplanation\nfollows\nhere.'), [])
  assert.deepEqual(optionLines('Only:\n1. this one'), [])
  assert.deepEqual(optionLines('3. three\n4. four'), [])
  assert.deepEqual(optionLines('```\n1. a\n2. b\n```'), [])
  assert.deepEqual(optionLines(undefined), [])
})
