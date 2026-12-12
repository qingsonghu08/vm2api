import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { AgyProcess } from '../agy.mjs'
import { loadConfig } from '../config.mjs'
import { offlineEnvironment } from './helpers.mjs'
import { startOfflineProxy } from './offline-proxy.mjs'

const REAL_AGY = process.env.AGY_REAL_BIN
const MODEL = process.env.AGY_REAL_MODEL || 'gemini-4-hydrogen-low'
const SKIP =
  process.env.AGY_REAL_LOGIN === '1' && REAL_AGY
    ? false
    : 'set AGY_REAL_BIN and AGY_REAL_LOGIN=1 to exercise the installed agy offline'

test('real agy routes its model request through the offline proxy', { skip: SKIP }, async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-offline-'))
  const proxy = await startOfflineProxy()
  const config = loadConfig({
    AGY_BIN: REAL_AGY,
    AGY_FORWARD_TOKEN: 'agy-forwarder-offline-test-token-0123456789',
    AGY_WORKDIR: directory,
    AGY_SOCKET_DIR: directory,
    AGY_LOG_RAW: '0',
    AGY_TURN_TIMEOUT_MS: '30000',
    AGY_FIRST_BYTE_TIMEOUT_MS: '15000',
    AGY_IDLE_TIMEOUT_MS: '15000',
  })
  const agy = new AgyProcess({
    config,
    model: MODEL,
    sessionKey: 'offline-session',
    runtimeDir: path.join(directory, 'runtime'),
    socketPath: path.join(directory, 'bridge.sock'),
    token: 'offline-bridge-token',
    shimPath: path.join(import.meta.dirname, '..', 'shim.mjs'),
    logger: () => {},
    env: offlineEnvironment(proxy.url),
  })
  t.after(async () => {
    await agy.kill().catch(() => {})
    await proxy.close()
    fs.rmSync(directory, { recursive: true, force: true })
  })

  await agy.spawn()
  const result = await agy.startTurn('Reply with exactly OK')
  assert.equal(result.status, 'ERROR')
  assert.ok(
    proxy.events.some((event) => event.kind === 'connect' && event.target === 'daily-cloudcode-pa.googleapis.com:443'),
    `agy did not route its model/eligibility request through the offline proxy: ${JSON.stringify(proxy.events)}`,
  )
  assert.match(String(result.error), /Bad Gateway|offline|Eligibility/i)
})
