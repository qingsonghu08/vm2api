import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { AgyProcess } from '../agy.mjs'
import { loadConfig } from '../config.mjs'
import { McpBridge } from '../mcp.mjs'
import { sleep } from '../util.mjs'
import { offlineEnvironment } from './helpers.mjs'
import { startOfflineProxy } from './offline-proxy.mjs'

const REAL_AGY = process.env.AGY_REAL_BIN
const MODEL = process.env.AGY_REAL_MODEL || 'gemini-4-hydrogen-low'

function hashFile(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

/**
 * Uses the installed official agy, not a fixture, behind a local black-hole
 * proxy. This proves the observed model request goes through that proxy, as
 * well as the real bridge wiring and a real tools/list_changed refresh. The
 * proxy is not a kernel-level sandbox, so this does not prove that a
 * proxy-unaware connection could never bypass it.
 */
test('real agy reaches the private MCP bridge through the offline proxy', { skip: !REAL_AGY }, async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-real-'))
  const proxy = await startOfflineProxy()
  const globalMcp = path.join(process.env.HOME || os.homedir(), '.gemini', 'config', 'mcp_config.json')
  const globalBefore = hashFile(globalMcp)
  const config = loadConfig({
    AGY_BIN: REAL_AGY,
    AGY_FORWARD_TOKEN: 'agy-forwarder-real-test-token-0123456789',
    AGY_WORKDIR: directory,
    AGY_SOCKET_DIR: directory,
    AGY_LOG_RAW: '1',
    AGY_TURN_TIMEOUT_MS: '60000',
    AGY_FIRST_BYTE_TIMEOUT_MS: '30000',
    AGY_IDLE_TIMEOUT_MS: '30000',
  })
  const logs = []
  const logger = (message, detail) => logs.push([message, detail])
  const token = 'real-bridge-token-0123456789'
  const sessionKey = 'real-session-key'
  const bridge = new McpBridge({
    socketDir: directory,
    token,
    sessionKey,
    logger,
    onToolCall: () => ({ content: [{ type: 'text', text: 'downstream' }] }),
  })
  const socketPath = await bridge.listen()
  const agy = new AgyProcess({
    config,
    model: MODEL,
    sessionKey,
    runtimeDir: path.join(directory, 'runtime'),
    socketPath,
    token,
    shimPath: path.join(import.meta.dirname, '..', 'shim.mjs'),
    logger,
    env: offlineEnvironment(proxy.url),
  })
  t.after(async () => {
    await agy.kill().catch(() => {})
    await bridge.close().catch(() => {})
    await proxy.close().catch(() => {})
    fs.rmSync(directory, { recursive: true, force: true })
  })

  await agy.spawn()
  const homeConfig = path.join(agy.home, '.gemini', 'config', 'mcp_config.json')
  const written = JSON.parse(fs.readFileSync(homeConfig, 'utf8'))
  assert.equal(written.mcpServers.vm2api.env.AGY_BRIDGE_SOCKET, socketPath)
  assert.equal(written.mcpServers.vm2api.env.AGY_BRIDGE_SESSION, sessionKey)

  let connected = false
  for (let attempt = 0; attempt < 100 && !connected; attempt += 1) {
    connected = bridge.connected
    if (!connected) await sleep(100)
  }
  assert.equal(connected, true, `agy never completed the MCP handshake:\n${JSON.stringify(logs)}`)
  for (let attempt = 0; attempt < 50 && bridge.toolsListRequests === 0; attempt += 1) await sleep(100)
  const initialListRequests = bridge.toolsListRequests
  assert.ok(initialListRequests > 0, 'agy never requested the bridge tool list')

  // Sessions are created before the first HTTP turn knows which tools the
  // downstream caller declared. The bridge therefore adds those tools later
  // and relies on this notification being honored by the real client.
  bridge.setTools([
    {
      name: 'lookup',
      description: 'real smoke tool',
      parameters: { type: 'object', properties: { value: { type: 'string' } } },
    },
  ])
  for (let attempt = 0; attempt < 50 && bridge.toolsListRequests === initialListRequests; attempt += 1) {
    await sleep(100)
  }
  assert.ok(
    bridge.toolsListRequests > initialListRequests,
    'agy did not refresh the bridge tool list after tools/list_changed',
  )

  const result = await agy.startTurn('Reply with OK')
  assert.equal(result.status, 'ERROR')
  assert.ok(
    proxy.events.some((event) => event.kind === 'connect' && event.target === 'daily-cloudcode-pa.googleapis.com:443'),
    'agy did not route the turn through the offline proxy',
  )
  assert.equal(hashFile(globalMcp), globalBefore, 'the operator mcp_config.json must not be modified')
})
