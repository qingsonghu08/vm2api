import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { buildMcpConfig, buildSettings, prepareSessionHome } from '../agy.mjs'
import { chatArgs, loadConfig } from '../config.mjs'

const TOKEN = 'agy-forwarder-config-test-token-0123456789'

function baseEnv(extra = {}) {
  return {
    AGY_BIN: '/test/agy',
    AGY_FORWARD_TOKEN: TOKEN,
    AGY_WORKDIR: '/tmp',
    AGY_SOCKET_DIR: '/tmp',
    ...extra,
  }
}

test('configuration requires a strong token and allows no inference bypass arguments', () => {
  assert.throws(() => loadConfig(baseEnv({ AGY_FORWARD_TOKEN: '' })), /AGY_FORWARD_TOKEN is required/)
  assert.throws(() => loadConfig(baseEnv({ AGY_FORWARD_TOKEN: 'short' })), /at least 24 characters/)
  assert.throws(() => loadConfig(baseEnv({ AGY_BIN: ' ' })), /AGY_BIN must not be empty/)
  assert.throws(
    () => loadConfig(baseEnv({ AGY_EXTRA_ARGS_JSON: '["--dangerously-skip-permissions"]' })),
    /must not contain --dangerously-skip-permissions/,
  )
  assert.throws(() => loadConfig(baseEnv({ AGY_EXTRA_ARGS_JSON: '["--settings"]' })), /must not contain --settings/)
  assert.throws(
    () => loadConfig(baseEnv({ AGY_EXTRA_ARGS_JSON: '["--model\\u0000ignored"]' })),
    /must not contain NUL bytes/,
  )
  assert.throws(
    () => loadConfig(baseEnv({ AGY_EXTRA_ARGS_JSON: '["hello"]' })),
    /must be options, not positional arguments/,
  )
  assert.throws(() => loadConfig(baseEnv({ AGY_EXTRA_ARGS_JSON: '["-phello"]' })), /must not contain -p/)
  assert.throws(() => loadConfig(baseEnv({ AGY_IDLE_TIMEOUT_MS: 'not-a-number' })), /must be an integer/)
  assert.throws(() => loadConfig(baseEnv({ AGY_IDLE_TIMEOUT_MS: '100' })), /must be an integer/)
  assert.throws(
    () => loadConfig(baseEnv({ AGY_SETTINGS_JSON: '{"toolPermission":"request-review"}' })),
    /must be strict/,
  )
  assert.equal(loadConfig(baseEnv({ AGY_LOG_RAW: '0' })).logRaw, false)
  assert.equal(loadConfig(baseEnv({ AGY_ROUTING_JSON: '{}', AGY_ROUTING_FILE: '/does/not/exist' })).routingFile, null)
})

test('resident pool defaults to 32 sessions total and per key', () => {
  const config = loadConfig(baseEnv())
  assert.equal(config.maxSessions, 24)
  assert.equal(config.maxSessionsPerKey, 24)
})

test('settings own native permissions and reject mcpServers', () => {
  const operator = JSON.stringify({
    permissions: { allow: ['read_file(*)', 'command(*)'], deny: ['read_url(*)'] },
  })
  assert.throws(() => loadConfig(baseEnv({ AGY_SETTINGS_JSON: '{"mcpServers":{}}' })), /not an official agy setting/)

  const config = loadConfig(baseEnv({ AGY_SETTINGS_JSON: operator, AGY_ALLOW_OPERATOR_MCP: '1' }))
  const settings = buildSettings(config, { sessionHome: '/tmp/agy-session-home' })
  assert.equal(settings.mcpServers, undefined)
  assert.equal(settings.toolPermission, 'strict')
  assert.equal(settings.allowNonWorkspaceAccess, false)
  assert.equal(settings.useG1Credits, false)
  assert.deepEqual(settings.permissions.allow, ['mcp(*)'])
  assert.ok(settings.permissions.deny.includes('command(*)'))
  assert.ok(settings.permissions.deny.includes('write_file(*)'))
  assert.ok(settings.permissions.deny.includes('read_file(*)'))
  assert.ok(settings.permissions.deny.includes('read_url(*)'))
  assert.ok(settings.permissions.deny.includes('execute_url(*)'))
  assert.equal(settings.permissions.deny.length, 5)
})

test('MCP servers are written to the session mcp_config.json, not to --settings', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-home-'))
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-run-'))
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(runtime, { recursive: true, force: true })
  })
  fs.mkdirSync(path.join(home, '.gemini', 'config'), { recursive: true })
  fs.mkdirSync(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true })
  fs.writeFileSync(path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), '{"theme":"dark"}')
  fs.writeFileSync(
    path.join(home, '.gemini', 'config', 'mcp_config.json'),
    JSON.stringify({ mcpServers: { files: { command: '/usr/bin/files' } } }),
  )
  fs.writeFileSync(path.join(home, '.profile'), 'export X=1\n')

  const config = loadConfig(baseEnv({ AGY_ALLOW_OPERATOR_MCP: '1' }))
  const mcpConfig = buildMcpConfig(config, {
    socketPath: '/tmp/bridge.sock',
    token: 'bridge-token',
    sessionKey: 'opaque-session',
    shimPath: '/test/shim.mjs',
    nodePath: '/usr/bin/node',
    home,
  })
  assert.equal(mcpConfig.mcpServers.files.command, '/usr/bin/files')
  assert.equal(mcpConfig.mcpServers.vm2api.command, '/usr/bin/node')
  assert.deepEqual(mcpConfig.mcpServers.vm2api.args, ['/test/shim.mjs'])
  assert.equal(mcpConfig.mcpServers.vm2api.env.AGY_BRIDGE_SESSION, 'opaque-session')

  const sessionHome = prepareSessionHome({ runtimeDir: runtime, home, mcpConfig })
  const written = JSON.parse(fs.readFileSync(path.join(sessionHome, '.gemini', 'config', 'mcp_config.json'), 'utf8'))
  assert.equal(written.mcpServers.vm2api.env.AGY_BRIDGE_SOCKET, '/tmp/bridge.sock')
  // Login state and the operator's settings stay shared through the overlay.
  assert.equal(
    fs.readFileSync(path.join(sessionHome, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'),
    '{"theme":"dark"}',
  )
  assert.equal(fs.lstatSync(path.join(sessionHome, '.gemini', 'antigravity-cli')).isSymbolicLink(), false)
  assert.equal(
    fs.lstatSync(path.join(sessionHome, '.gemini', 'antigravity-cli', 'settings.json')).isSymbolicLink(),
    true,
  )
  assert.equal(fs.lstatSync(path.join(sessionHome, '.gemini', 'antigravity-cli', 'mcp')).isSymbolicLink(), false)
  assert.equal(fs.lstatSync(path.join(sessionHome, '.profile')).isSymbolicLink(), true)
  assert.equal(fs.lstatSync(path.join(sessionHome, '.gemini', 'config', 'mcp_config.json')).isSymbolicLink(), false)
})

test('operator mcp_config.json cannot squat on the reserved bridge name', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-home-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  fs.mkdirSync(path.join(home, '.gemini', 'config'), { recursive: true })
  fs.writeFileSync(
    path.join(home, '.gemini', 'config', 'mcp_config.json'),
    JSON.stringify({ mcpServers: { vm2api: { command: '/bin/true' } } }),
  )
  const config = loadConfig(baseEnv({ AGY_ALLOW_OPERATOR_MCP: '1' }))
  assert.throws(
    () =>
      buildMcpConfig(config, {
        socketPath: '/tmp/bridge.sock',
        token: 'bridge-token',
        sessionKey: 'opaque-session',
        shimPath: '/test/shim.mjs',
        nodePath: '/usr/bin/node',
        home,
      }),
    /reserved MCP server name/,
  )
})

test('operator settings cannot deny the forwarder MCP bridge', () => {
  assert.throws(
    () => loadConfig(baseEnv({ AGY_SETTINGS_JSON: '{"permissions":{"deny":["mcp(*)"]}}' })),
    /must not block the required MCP bridge/,
  )
  assert.throws(
    () => loadConfig(baseEnv({ AGY_SETTINGS_JSON: '{"permissions":{"deny":["mcp(vm2api)"]}}' })),
    /must not block the required MCP bridge/,
  )
  assert.throws(
    () => loadConfig(baseEnv({ AGY_SETTINGS_JSON: '{"permissions":{"deny":["mcp(vm2api:lookup)"]}}' })),
    /must not block the required MCP bridge/,
  )
})

test('resident is the default and one-shot cannot be combined with delta history', () => {
  assert.equal(loadConfig(baseEnv()).processMode, 'resident')
  assert.equal(loadConfig(baseEnv({ AGY_PROCESS_MODE: 'one-shot' })).processMode, 'one-shot')
  assert.throws(
    () => loadConfig(baseEnv({ AGY_PROCESS_MODE: 'one-shot', AGY_HISTORY_MODE: 'delta' })),
    /requires AGY_PROCESS_MODE=resident/,
  )
})

test('official agy arguments stay on streaming stdin and never include a prompt', () => {
  const config = loadConfig(baseEnv())
  assert.deepEqual(chatArgs(config, 'gemini-test'), [
    '--mode',
    'plan',
    '--disable-slash-commands',
    '--output-format',
    'stream-json',
    '--input-format',
    'stream-json',
    '--model',
    'gemini-test',
  ])
  assert.deepEqual(
    chatArgs(config, 'gemini-test', null, { conversationId: '11111111-1111-4111-8111-111111111111' }).slice(-2),
    ['--conversation', '11111111-1111-4111-8111-111111111111'],
  )
  assert.throws(() => chatArgs(config, '../bad'), /valid slug/)
  assert.throws(() => chatArgs(config, 'GEMINI-UPPER'), /valid slug/)
})

test('resume config defaults and replay byte limit are validated', () => {
  const defaults = loadConfig(baseEnv({ AGY_HOME: '/tmp/agy-config-home' }))
  assert.equal(defaults.resumeEnabled, true)
  assert.equal(defaults.resumeStateFile, '/tmp/agy-config-home/.vm2api/agy-resume.json')
  assert.equal(defaults.maxReplayBytes, 190_000)
  const configured = loadConfig(
    baseEnv({
      AGY_HOME: '/tmp/agy-config-home',
      AGY_RESUME_STATE_FILE: '/tmp/custom-resume.json',
      AGY_MAX_REPLAY_BYTES: '4096',
      AGY_RESUME_ENABLED: '0',
    }),
  )
  assert.equal(configured.resumeEnabled, false)
  assert.equal(configured.resumeStateFile, '/tmp/custom-resume.json')
  assert.equal(configured.maxReplayBytes, 4096)
  assert.throws(() => loadConfig(baseEnv({ AGY_MAX_REPLAY_BYTES: '100' })), /AGY_MAX_REPLAY_BYTES/)
})
