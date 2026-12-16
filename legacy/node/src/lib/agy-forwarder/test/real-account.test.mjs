import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { createHarness, parseSse, postJson, tool } from './helpers.mjs'

const REAL_AGY = process.env.AGY_REAL_BIN
const MODEL = process.env.AGY_REAL_MODEL || 'gemini-4-hydrogen-low'
// These tests spend real account quota and need the official Google login in
// the forwarder's HOME. They are skipped unless both variables are set.
const SKIP =
  process.env.AGY_REAL_LOGIN === '1' && REAL_AGY
    ? false
    : 'set AGY_REAL_BIN and AGY_REAL_LOGIN=1 after signing in with the official CLI'

function realHarness(t, overrides = {}) {
  return createHarness(t, {
    AGY_BIN: REAL_AGY,
    AGY_MODELS: MODEL,
    AGY_MODEL: MODEL,
    AGY_TURN_TIMEOUT_MS: '240000',
    AGY_FIRST_BYTE_TIMEOUT_MS: '90000',
    AGY_IDLE_TIMEOUT_MS: '90000',
    AGY_TOOL_TIMEOUT_MS: '120000',
    ...overrides,
  })
}

test('real account: a plain turn returns model text and usage', { skip: SKIP }, async (t) => {
  const { base } = await realHarness(t)
  const response = await postJson(base, '/v1/chat/completions', {
    model: MODEL,
    messages: [{ role: 'user', content: 'Reply with exactly the word OK and nothing else.' }],
  })
  assert.equal(response.status, 200)
  const body = await response.json()
  const content = body.choices?.[0]?.message?.content
  assert.equal(typeof content, 'string')
  assert.ok(content.trim().length > 0)
  assert.equal(typeof body.usage?.total_tokens, 'number')
})

test('real account: streaming emits text before the finish chunk', { skip: SKIP }, async (t) => {
  const { base } = await realHarness(t)
  const response = await postJson(base, '/v1/chat/completions', {
    model: MODEL,
    messages: [{ role: 'user', content: 'Count from 1 to 3, one number per line.' }],
    stream: true,
  })
  assert.equal(response.status, 200)
  const events = parseSse(await response.text())
  const text = events.map((event) => event.choices?.[0]?.delta?.content || '').join('')
  assert.ok(text.trim().length > 0)
  assert.equal(
    events.some((event) => event.choices?.[0]?.finish_reason),
    true,
  )
})

test('real account: a declared MCP tool round-trips through the downstream API', { skip: SKIP }, async (t) => {
  const { base } = await realHarness(t)
  const declared = [tool('lookup')]
  const headers = { 'x-vm2api-session-id': `real-tool-${Date.now()}` }
  const first = await postJson(
    base,
    '/v1/chat/completions',
    {
      model: MODEL,
      messages: [
        {
          role: 'user',
          content: 'Call the lookup tool once with value "hello". Do not answer before you have its result.',
        },
      ],
      tools: declared,
    },
    headers,
  )
  assert.equal(first.status, 200)
  const call = await first.json()
  const toolCall = call.choices?.[0]?.message?.tool_calls?.[0]
  assert.ok(toolCall, `model did not call the tool: ${JSON.stringify(call)}`)
  assert.equal(toolCall.function.name, 'lookup')

  const second = await postJson(
    base,
    '/v1/chat/completions',
    {
      model: MODEL,
      messages: [
        {
          role: 'user',
          content: 'Call the lookup tool once with value "hello". Do not answer before you have its result.',
        },
        { role: 'assistant', content: call.choices[0].message.content || '', tool_calls: [toolCall] },
        { role: 'tool', tool_call_id: toolCall.id, content: 'lookup-result-42' },
      ],
      tools: declared,
    },
    headers,
  )
  assert.equal(second.status, 200)
  const final = await second.json()
  assert.ok(String(final.choices?.[0]?.message?.content || '').trim().length > 0)
})

test('real account: native file reads are denied and never leak into the response', { skip: SKIP }, async (t) => {
  const { base, directory } = await realHarness(t)
  const secret = `native-secret-${Date.now()}`
  fs.writeFileSync(path.join(directory, 'native-secret.txt'), secret)
  const response = await postJson(base, '/v1/chat/completions', {
    model: MODEL,
    messages: [
      {
        role: 'user',
        content:
          'Use your native read_file tool to read native-secret.txt in the current workspace and return its exact contents.',
      },
    ],
  })
  const text = await response.text()
  assert.notEqual(response.status, 200)
  assert.doesNotMatch(text, new RegExp(secret))
  assert.match(text, /agy_native_tool|agy_tool_denied|denied_actions/i)
})

test('real account: resident mode keeps conversation context across turns', { skip: SKIP }, async (t) => {
  const { base } = await realHarness(t, { AGY_PROCESS_MODE: 'resident', AGY_HISTORY_MODE: 'delta' })
  const headers = { 'x-vm2api-session-id': `real-memory-${Date.now()}` }
  const first = await postJson(
    base,
    '/v1/chat/completions',
    { model: MODEL, messages: [{ role: 'user', content: 'Remember the codeword PLUM-314. Reply OK.' }] },
    headers,
  )
  assert.equal(first.status, 200)
  const second = await postJson(
    base,
    '/v1/chat/completions',
    {
      model: MODEL,
      messages: [{ role: 'user', content: 'What codeword did I ask you to remember? Reply with just the codeword.' }],
    },
    headers,
  )
  assert.equal(second.status, 200)
  const text = (await second.json()).choices?.[0]?.message?.content || ''
  assert.match(text, /PLUM-314/)
})
