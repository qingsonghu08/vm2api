#!/usr/bin/env node
// Test-only `agy` stand-in for the embedded vm2api gateway tests. It answers
// the account subcommands the panel uses and otherwise defers to the forwarder
// fixture, which speaks the real stream-json/MCP bridge protocol.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)

if (process.env.FAKE_AGY_LOG) {
  fs.appendFileSync(process.env.FAKE_AGY_LOG, `${args[0] || 'turn'}\n`)
}

if (args[0] === 'models') {
  process.stdout.write('gemini-4-hydrogen-low\nclaude-sonnet-4-5\n')
  process.exit(0)
}

if (args[0] === 'login' && args.includes('--status')) {
  process.stdout.write('Signed in as e2e@example.com\n')
  process.exit(0)
}

const fake = path.join(here, '../../legacy/node/src/lib/agy-forwarder/test/fixtures/fake-agy.mjs')
const child = spawn(process.execPath, [fake, ...args], { stdio: 'inherit' })
child.on('exit', (code) => process.exit(code ?? 0))
