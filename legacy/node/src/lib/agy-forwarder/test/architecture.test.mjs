import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('inference modules have no direct Google or general-purpose HTTP client path', () => {
  const forbidden = [
    /generativelanguage\.googleapis\.com/,
    /from\s+['"]node:https['"]/,
    /from\s+['"](?:node-fetch|undici|axios|got)['"]/,
    /\bfetch\s*\(/,
    /\bhttps?\.request\s*\(/,
  ]
  for (const name of fs.readdirSync(ROOT)) {
    if (!name.endsWith('.mjs')) continue
    const source = fs.readFileSync(path.join(ROOT, name), 'utf8')
    for (const pattern of forbidden) {
      assert.doesNotMatch(source, pattern, `${name} contains a forbidden upstream HTTP path`)
    }
  }
})
