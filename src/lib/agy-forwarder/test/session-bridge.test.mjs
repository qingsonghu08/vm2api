import assert from 'node:assert/strict'
import test from 'node:test'

import { Session } from '../session.mjs'

function session() {
  const s = new Session({
    config: {},
    key: 'bridge-test',
    model: 'gemini-4-hydrogen-low',
    shimPath: '/tmp/unused-shim.mjs',
    logger: () => {},
  })
  s.bridge = { toolNames: new Set(['search_web', 'read_file']) }
  return s
}

test('a bare name shared with a native tool is not bridge activity', () => {
  const s = session()
  assert.equal(s.isBridgeToolActivity('tool_call', { tool_name: 'search_web' }), false)
  assert.equal(s.isBridgeToolActivity('tool_call', { tool_name: 'read_file' }), false)
})

test('vm2api server evidence marks bridge activity', () => {
  const s = session()
  assert.equal(s.isBridgeToolActivity('tool_call', { tool_info: { server_name: 'vm2api', name: 'search_web' } }), true)
  assert.equal(s.isBridgeToolActivity('tool_call', { tool_name: 'mcp__vm2api__search_web' }), true)
  assert.equal(s.isBridgeToolActivity('tool_call', { tool_name: 'call_mcp_tool' }), true)
})

function disconnectSession({ state, grace = 0 }) {
  const s = new Session({
    config: { disconnectGraceMs: grace },
    key: 'bridge-test',
    model: 'gemini-4-hydrogen-low',
    shimPath: '/tmp/unused-shim.mjs',
    logger: () => {},
  })
  s.bridge = { toolNames: new Set(), close: async () => {} }
  s.state = state
  s.agy = {
    alive: true,
    cancel: async () => {
      s.agy.cancelled = true
    },
    kill: async () => {},
    cleanupFiles: () => {},
  }
  return s
}

test('a disconnect after the turn settled keeps the warm session', async () => {
  const s = disconnectSession({ state: 'idle' })
  assert.equal(await s.cancelAfterDisconnect(), false)
  assert.equal(s.agy.cancelled, undefined)
  assert.equal(s.closed, false)
  assert.equal(s.dead, false)
})

test('a disconnect in the middle of a turn still cancels the session', async () => {
  const s = disconnectSession({ state: 'running' })
  assert.equal(await s.cancelAfterDisconnect(), true)
  assert.equal(s.agy.cancelled, true)
  assert.equal(s.closed, true)
})

test('a disconnect while waiting for tool results retires the session', async () => {
  const s = disconnectSession({ state: 'awaiting_tools' })
  assert.equal(await s.cancelAfterDisconnect(), true)
  assert.equal(s.closed, true)
})
