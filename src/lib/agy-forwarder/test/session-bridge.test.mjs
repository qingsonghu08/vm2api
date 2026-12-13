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
