import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { AgyAccountManager, safeOutputTail } from '../account.mjs'

const FAKE_AGY = new URL('./fixtures/fake-agy.mjs', import.meta.url).pathname

test('AGY account diagnostics redact callback URLs, OAuth tokens and bare codes', () => {
  const authCode = '4/0AUn6Hd_exampleAuthorizationCode'
  const longToken = 'A'.repeat(64)
  const text = [
    `callback https://localhost:1455/oauth2callback?code=${authCode}&state=private`,
    'code=another-secret-value',
    'ya29.a0AfH6SMB_secret_access_token',
    '1//0grefresh_token_value',
    longToken,
    'agy exited with code 1',
  ].join('\n')
  const cleaned = safeOutputTail(text, 1_000)
  assert.equal(cleaned.includes(authCode), false)
  assert.equal(cleaned.includes('another-secret-value'), false)
  assert.equal(cleaned.includes('ya29.'), false)
  assert.equal(cleaned.includes('1//'), false)
  assert.equal(cleaned.includes(longToken), false)
  assert.match(cleaned, /localhost:1455\/oauth2callback/)
  assert.match(cleaned, /agy exited with code 1/)
})

test('AGY account diagnostics keep only a bounded tail', () => {
  const cleaned = safeOutputTail(`${'diagnostic '.repeat(60)} tail`, 40)
  assert.equal(cleaned.length, 43)
  assert.match(cleaned, /^\.\.\./)
  assert.match(cleaned, /tail$/)
})

function catalogManager() {
  return new AgyAccountManager({
    config: {
      agyBin: FAKE_AGY,
      home: fs.mkdtempSync(path.join(os.tmpdir(), 'agy-account-')),
      workdir: os.tmpdir(),
    },
  })
}

test('an expired model directory is served stale while the refresh runs in the background', async () => {
  const manager = catalogManager()
  const first = await manager.listModels()
  assert.deepEqual(first, ['gemini-4-hydrogen', 'gemini-4-neon'])

  manager.modelCache.at = Date.now() - 31 * 60_000
  const startedAt = Date.now()
  const stale = await manager.listModels()
  assert.deepEqual(stale, first)
  assert.ok(Date.now() - startedAt < 500, 'a stale directory must not block the turn')

  await manager.modelRefresh
  assert.ok(Date.now() - manager.modelCache.at < 5_000)
})

test('a cold catalog read is never duplicated', async () => {
  const manager = catalogManager()
  const [a, b] = await Promise.all([manager.listModels(), manager.listModels()])
  assert.equal(a, b)
  assert.equal(a.length, 2)
})
