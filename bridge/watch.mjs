#!/usr/bin/env node
// Runs while the Tasks pane is open: checks every session about once a second and
// prints a new JSON line (the same shape as scan.mjs) whenever anything changed, so
// the pane follows each session without polling from the plugin.
//
// Cheap per check: the status files and the approval files are read, and of each
// transcript only what was appended since the last check (lib.mjs keeps the place
// in memory). It exits when its parent goes away or is told to stop (SIGTERM). Its
// stdin may be closed from the start (the plugin host gives it none), so that is no signal.
//
// Usage: node watch.mjs [--config <dir>] [--every <ms>]

import { diskStore, memoryStore, parseArgs, scan } from './lib.mjs'

const opts = parseArgs(process.argv.slice(2))
const everyAt = process.argv.indexOf('--every')
const EVERY = everyAt > 0 ? Math.max(200, Number(process.argv[everyAt + 1]) || 1000) : 1000
const HEARTBEAT_MS = 30_000 // a line at least this often, so relative times stay fresh

// Start from the places scan.mjs kept on disk, then keep them in memory.
const disk = diskStore(opts.config)
const mem = memoryStore()
const store = {
  get: id => mem.get(id) ?? disk.get(id),
  set: (id, s) => mem.set(id, s),
  prune: keep => mem.prune(keep),
}

let last = ''
let lastAt = 0
const parent = process.ppid

function check() {
  if (process.ppid !== parent) process.exit(0) // the session went away
  let out
  try {
    out = scan({ ...opts, store })
  } catch (err) {
    process.stderr.write(`${err?.message ?? err}\n`)
    return
  }
  const { now, ...rest } = out
  const key = JSON.stringify(rest)
  if (key === last && now - lastAt < HEARTBEAT_MS) return
  last = key
  lastAt = now
  process.stdout.write(`${JSON.stringify(out)}\n`)
}

// Save the places on the way out, so the next one-shot scan starts where this left off.
function saveAndExit() {
  try {
    for (const s of (JSON.parse(last || '{}').sessions ?? [])) {
      const state = mem.get(s.sessionId)
      if (state) disk.set(s.sessionId, state)
    }
  } catch {}
  process.exit(0)
}

process.on('SIGTERM', saveAndExit)
process.on('SIGINT', saveAndExit)
process.on('SIGHUP', saveAndExit)

check()
setInterval(check, EVERY)
