#!/usr/bin/env node
// Writes a made-up set of sessions, in the same files Claude Code writes, so the pane can
// be tried (and photographed) without real sessions: `/tasklist demo` points the scanner here.
// Times are relative to now; folders are under the home folder; nothing here is real.
//
// Usage: node demo.mjs <dir>

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const dir = process.argv[2]
if (!dir) {
  process.stderr.write('usage: node demo.mjs <dir>\n')
  process.exit(2)
}

const NOW = Date.now()
const MIN = 60_000
const ts = min => new Date(NOW - min * MIN).toISOString()
const work = name => join(homedir(), 'work', name)

const prompt = (text, min) => ({ type: 'user', timestamp: ts(min), message: { role: 'user', content: text } })
const said = (text, min) => ({ type: 'assistant', timestamp: ts(min), message: { role: 'assistant', content: [{ type: 'text', text }] } })
const use = (id, name, input, min) => ({ type: 'assistant', timestamp: ts(min), message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } })
const result = (id, min) => ({
  type: 'user',
  timestamp: ts(min),
  toolUseResult: 'ok',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
})
const plan = (id, items, min) => [use(id, 'mcp__ccd_turn__update_plan', { items }, min), result(id, min)]
const step = (id, min) => [use(id, 'mcp__ccd_turn__update_plan', { advance: true }, min), result(id, min)]
const wrap = (id, input, min) => [use(id, 'mcp__ccd_turn__wrap_up', input, min), result(id, min)]
const items = (list, current) => list.map((content, i) => ({ content, status: i < current ? 'completed' : i === current ? 'in_progress' : 'pending' }))

const sessions = [
  {
    id: 'demo-checkout',
    name: 'Checkout redesign',
    cwd: work('shop-web'),
    status: 'busy',
    live: [{ toolUseId: 'c9', tool: 'Bash', input: { command: 'pnpm install --frozen-lockfile', description: 'Install the locked dependencies' }, at: NOW - 3 * MIN }],
    transcript: [
      prompt('Rebuild the checkout page with the new address form', 24),
      ...plan('c1', items(['Read the current checkout', 'Build the address form', 'Install and run the tests'], 0), 23),
      ...step('c2', 15),
      ...step('c3', 4),
      use('c9', 'Bash', { command: 'pnpm install --frozen-lockfile', description: 'Install the locked dependencies' }, 3),
    ],
  },
  {
    id: 'demo-release',
    name: 'Release prep',
    cwd: work('shop-api'),
    transcript: [
      prompt('Get release 2.4.0 ready', 40),
      ...plan('r1', items(['Collect the changes', 'Write the release notes', 'Bump the version'], 0), 39),
      ...step('r2', 30),
      ...step('r3', 22),
      ...wrap('r4', { recap: 'Release notes and the version bump are ready on the release branch.', ask: 'Publish release 2.4.0?', actions: [{ label: 'Publish now' }, { label: 'Try it first' }] }, 18),
      said('Release 2.4.0 is ready to go. Left for after the release:\n\n1. Announce it in the changelog\n2. Close the 2.4 milestone\n3. Plan the 2.4.1 bug fixes', 18),
    ],
  },
  {
    id: 'demo-migrate',
    name: 'Migrate orders table',
    cwd: work('shop-api'),
    transcript: [
      prompt('Add the archived flag to the orders table on staging', 52),
      ...wrap('m1', { recap: 'The migration is written and tested locally.', ask: 'Needs the staging database password', blocked: true }, 31),
    ],
  },
  {
    id: 'demo-nightly',
    name: 'Nightly sync timeout',
    cwd: work('sync-worker'),
    status: 'busy',
    transcript: [
      prompt('The nightly sync times out after 30 minutes, find out why', 14),
      ...plan('n1', items(['Reproduce the timeout', 'Find the slow query', 'Write the failing test', 'Fix and verify'], 0), 13),
      ...step('n2', 9),
      ...step('n3', 2),
      use('n9', 'Bash', { command: 'go test ./sync/...', description: 'Run the unit tests' }, 1),
    ],
  },
  {
    id: 'demo-docs',
    name: 'API reference',
    cwd: work('shop-api'),
    status: 'busy',
    transcript: [
      prompt('Document the new orders endpoints', 6),
      ...plan('d1', items(['Read the handlers', 'Write the reference', 'Check the examples'], 0), 5),
      use('d9', 'Read', { file_path: join(work('shop-api'), 'orders', 'handler.go') }, 1),
    ],
  },
  {
    id: 'demo-mobile',
    name: 'Mobile login fix',
    cwd: work('shop-app'),
    transcript: [
      prompt('Login loops back to the sign-in screen on Android', 95),
      ...plan('l1', items(['Reproduce on the emulator', 'Fix the token refresh'], 0), 94),
      ...step('l2', 80),
      ...wrap('l3', { recap: 'The refresh token was dropped on app resume; it is kept now, with a test.' }, 70),
      prompt('How does the cache decide when to refresh?', 12),
      said('It refreshes when the token is less than 5 minutes from expiry, checked on each request.', 11),
    ],
  },
  {
    id: 'demo-screens',
    name: 'Store screenshots',
    cwd: work('shop-app'),
    transcript: [
      prompt('Make the store screenshots for the new release', 130),
      ...plan('s1', items(['Capture the five screens', 'Add the captions'], 0), 129),
      ...step('s2', 110),
      ...wrap('s3', { recap: 'Five screenshots with captions are in the store folder.' }, 100),
    ],
  },
]

// The made-up Later list: options kept from the sessions above. Its ids match the pane's
// (hooks/model.ts laterId), so an option kept here shows "In Later" on its card.
function laterId(sessionId, text) {
  let h = 5381
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0
  return `${sessionId}:${h.toString(36)}`
}
const kept = (sessionId, text, min, doneMin) => {
  const s = sessions.find(x => x.id === sessionId)
  return {
    id: laterId(sessionId, text),
    text,
    sessionId,
    hostSessionId: `local_${sessionId}`,
    name: s.name,
    cwd: s.cwd,
    at: NOW - min * MIN,
    ...(doneMin === undefined ? {} : { doneAt: NOW - doneMin * MIN }),
  }
}
const later = [
  kept('demo-mobile', 'Add a test for an expired token on resume', 68),
  kept('demo-screens', 'Make the screenshots for tablets too', 98),
  kept('demo-release', 'Plan the 2.4.1 bug fixes', 17),
  kept('demo-mobile', 'Note the refresh rule in the API docs', 66, 9),
]

rmSync(dir, { recursive: true, force: true })
for (const sub of ['sessions', 'projects', 'tasklist/live']) mkdirSync(join(dir, sub), { recursive: true })
sessions.forEach((s, n) => {
  const status = {
    pid: 90_000 + n,
    sessionId: s.id,
    hostSessionId: `local_${s.id}`,
    name: s.name,
    cwd: s.cwd,
    status: s.status ?? 'idle',
    statusUpdatedAt: NOW - MIN,
  }
  writeFileSync(join(dir, 'sessions', `${status.pid}.json`), JSON.stringify(status))
  const folder = join(dir, 'projects', s.cwd.replace(/[^A-Za-z0-9]/g, '-'))
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, `${s.id}.jsonl`), `${s.transcript.map(m => JSON.stringify(m)).join('\n')}\n`)
  if (s.live) writeFileSync(join(dir, 'tasklist', 'live', `${s.id}.json`), JSON.stringify({ sessionId: s.id, approvals: s.live, updatedAt: NOW }))
})
writeFileSync(join(dir, 'later.json'), JSON.stringify(later))
process.stdout.write(`${dir}\n`)
