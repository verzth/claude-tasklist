#!/usr/bin/env node
// One scan of every session on this machine, printed as one JSON line (see lib.mjs).
// Keeps its place in each transcript under <config>/tasklist/cache, so a scan reads
// only what was written since the last one.
//
// Usage: node scan.mjs [--config <dir>] [--no-pid-check]
// <config> defaults to $CLAUDE_CONFIG_DIR, else ~/.claude.

import { pathToFileURL } from 'node:url'

import { diskStore, parseArgs, scan } from './lib.mjs'

export { readTurn, scan } from './lib.mjs'

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const opts = parseArgs(process.argv.slice(2))
  process.stdout.write(`${JSON.stringify(scan({ ...opts, store: diskStore(opts.config) }))}\n`)
}
