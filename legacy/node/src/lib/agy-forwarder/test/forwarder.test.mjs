import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { loadConfig } from '../config.mjs'
import { AgyProcess, childEnvironment, reapOrphanedAgySessions, recordAgyProcessIdentity } from '../agy.mjs'
import { McpBridge } from '../mcp.mjs'
import { resolveSessionKey } from '../session-key.mjs'
import { Session, SessionPool } from '../session.mjs'
import { createHarness, FAKE_AGY, getJson, parseSse, pidOf, postJson, TOKEN, tool } from './helpers.mjs'

function socketLines(socket) {
  const queued = []
  const waiting = []
  let buffer = ''
  socket.setEncoding('utf8')
  socket.on('data', (chunk) => {
    buffer += chunk
    for (;;) {
      const newline = buffer.indexOf('\n')
      if (newline === -1) break
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      if (!line.trim()) continue
      const message = JSON.parse(line)
      const waiter = waiting.shift()
      if (waiter) waiter.resolve(message)
      else queued.push(message)
    }
  })
  return () => {
    if (queued.length) return Promise.resolve(queued.shift())
    return new Promise((resolve, reject) => {
      waiting.push({ resolve, reject })
      socket.once('error', reject)
    })
  }
}

function connect(socketPath) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath)
    socket.once('connect', () => resolve(socket))
    socket.once('error', reject)
  })
}

test('MCP bridge rejects unauthenticated clients and carries one tool result', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agyf-mcp-'))
  const bridge = new McpBridge({
    socketDir: directory,
    token: 'bridge-secret-token',
    sessionKey: 'session-a',
    onToolCall: async (call) => ({
      content: [{ type: 'text', text: `ok:${call.name}:${call.arguments.value}` }],
    }),
  })
  await bridge.listen()
  assert.throws(() => bridge.setTools([{ name: '../escape' }]), /path-safe/)
  bridge.setTools([
    {
      name: 'lookup',
      description: 'lookup',
      parameters: { type: 'object', properties: { value: { type: 'string' } } },
    },
  ])
  t.after(async () => {
    await bridge.close()
    fs.rmSync(directory, { recursive: true, force: true })
  })

  const rejected = await connect(bridge.socketPath)
  const nextRejected = socketLines(rejected)
  rejected.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`)
  assert.equal((await nextRejected()).error.code, -32000)
  rejected.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: '__hello', params: { token: 'wrong', session: 'session-a' } })}\n`,
  )
  assert.equal((await nextRejected()).error.code, -32001)
  rejected.destroy()

  const socket = await connect(bridge.socketPath)
  const next = socketLines(socket)
  socket.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: '__hello', method: '__hello', params: { token: 'bridge-secret-token', session: 'session-a' } })}\n`,
  )
  assert.equal((await next()).result.ok, true)
  socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' })}\n`)
  assert.equal((await next()).result.tools[0].name, 'lookup')
  socket.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'lookup', arguments: { value: 'x' } } })}\n`,
  )
  assert.equal((await next()).result.content[0].text, 'ok:lookup:x')
  socket.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'not-declared', arguments: {} } })}\n`,
  )
  assert.equal((await next()).error.code, -32602)
  socket.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'lookup', arguments: [] } })}\n`,
  )
  assert.equal((await next()).error.code, -32602)
  socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'lookup' } })}\n`)
  assert.equal((await next()).result.content[0].text, 'ok:lookup:undefined')
  socket.destroy()
})

test('MCP bridge reports a client that disappears while a tool call is pending', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agyf-mcp-close-'))
  let disconnected
  const disconnect = new Promise((resolve) => {
    disconnected = resolve
  })
  const bridge = new McpBridge({
    socketDir: directory,
    token: 'bridge-secret-token',
    sessionKey: 'session-a',
    onToolCall: () => new Promise(() => {}),
    onClientClosed: ({ calls }) => disconnected(calls),
  })
  await bridge.listen()
  bridge.setTools([{ name: 'lookup', description: 'lookup', parameters: { type: 'object', properties: {} } }])
  t.after(async () => {
    await bridge.close()
    fs.rmSync(directory, { recursive: true, force: true })
  })

  const socket = await connect(bridge.socketPath)
  const next = socketLines(socket)
  socket.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: '__hello', method: '__hello', params: { token: 'bridge-secret-token', session: 'session-a' } })}\n`,
  )
  assert.equal((await next()).result.ok, true)
  socket.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 'call-1', method: 'tools/call', params: { name: 'lookup', arguments: {} } })}\n`,
  )
  await waitFor(() => bridge.pending.size === 1, 1_000)
  socket.destroy()
  const calls = await disconnect
  assert.equal(calls.length, 1)
  assert.equal(calls[0].id, 'call-1')
})

test('OpenAI text is accumulated for JSON and streamed with a session header', async (t) => {
  const { base } = await createHarness(t)
  const body = {
    model: 'gemini-test',
    messages: [{ role: 'user', content: 'hello mode=text' }],
  }
  const response = await postJson(base, '/v1/chat/completions', body)
  assert.equal(response.status, 200)
  assert.ok(response.headers.get('x-vm2api-session-id'))
  const json = await response.json()
  const content = json.choices[0].message.content
  assert.match(content, /^hello world pid=\d+$/)
  assert.equal(json.usage.total_tokens, 7)

  const streamed = await postJson(base, '/v1/chat/completions', {
    ...body,
    stream: true,
    stream_options: { include_usage: true },
  })
  assert.equal(streamed.status, 200)
  assert.ok(streamed.headers.get('x-vm2api-session-id'))
  const events = parseSse(await streamed.text())
  const streamText = events.map((event) => event.choices?.[0]?.delta?.content || '').join('')
  assert.equal(streamText.replace(/ pid=\d+$/, ''), content.replace(/ pid=\d+$/, ''))
  assert.equal(events.find((event) => event.usage)?.usage.total_tokens, 7)
})

test('onUsage receives cache and thinking values from agy', async (t) => {
  const previous = process.env.FAKE_AGY_USAGE_JSON
  process.env.FAKE_AGY_USAGE_JSON = JSON.stringify({
    promptTokenCount: 100,
    cachedContentTokenCount: 40,
    candidatesTokenCount: 10,
    thoughtsTokenCount: 5,
  })
  t.after(() => {
    if (previous === undefined) delete process.env.FAKE_AGY_USAGE_JSON
    else process.env.FAKE_AGY_USAGE_JSON = previous
  })
  let observed = null
  const { base } = await createHarness(
    t,
    {},
    {
      onUsage: (detail) => {
        observed = detail.usage
      },
    },
  )
  const response = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-test',
    messages: [{ role: 'user', content: 'hello mode=text' }],
  })
  assert.equal(response.status, 200)
  await response.json()
  await waitFor(() => observed != null, 1_000)
  assert.equal(observed.uncachedInput, 60)
  assert.equal(observed.cacheRead, 40)
  assert.equal(observed.thinking, 5)
})

test('resident usage frames are diffed before billing and downstream encoding', async (t) => {
  const previous = process.env.FAKE_AGY_USAGE_SEQUENCE_JSON
  process.env.FAKE_AGY_USAGE_SEQUENCE_JSON = JSON.stringify([
    { input_tokens: 20000, cache_read_tokens: 0, output_tokens: 100 },
    { input_tokens: 37495, cache_read_tokens: 8000, output_tokens: 180 },
    { input_tokens: 39701, cache_read_tokens: 24741, output_tokens: 231 },
  ])
  t.after(() => {
    if (previous === undefined) delete process.env.FAKE_AGY_USAGE_SEQUENCE_JSON
    else process.env.FAKE_AGY_USAGE_SEQUENCE_JSON = previous
  })
  const observed = []
  const { base } = await createHarness(
    t,
    { AGY_PROCESS_MODE: 'resident' },
    {
      onUsage: (detail) => {
        observed.push(detail.usage)
      },
    },
  )
  const headers = { 'x-vm2api-session-id': 'usage-cumulative' }
  const messages = [{ role: 'user', content: 'hello mode=text' }]
  const responses = []
  for (let turn = 0; turn < 3; turn += 1) {
    const response = await postJson(base, '/v1/chat/completions', { model: 'gemini-test', messages }, headers)
    assert.equal(response.status, 200)
    const json = await response.json()
    responses.push(json)
    messages.push({ role: 'assistant', content: json.choices[0].message.content })
    messages.push({ role: 'user', content: `turn ${turn + 1}` })
  }
  await waitFor(() => observed.length === 3, 1_000)
  assert.equal(new Set(responses.map((json) => pidOf(json.choices[0].message.content))).size, 1)
  assert.deepEqual(
    observed.map((usage) => [usage.uncachedInput, usage.cacheRead, usage.output]),
    [
      [20000, 0, 100],
      [17495, 8000, 80],
      [2206, 16741, 51],
    ],
  )
  assert.deepEqual(responses[2].usage, {
    prompt_tokens: 18947,
    completion_tokens: 51,
    total_tokens: 18998,
    prompt_tokens_details: { cached_tokens: 16741 },
  })
})

test('a tool continuation commits usage only on the final SUCCESS result', async (t) => {
  const previous = process.env.FAKE_AGY_USAGE_SEQUENCE_JSON
  process.env.FAKE_AGY_USAGE_SEQUENCE_JSON = JSON.stringify([
    { input_tokens: 1000, output_tokens: 10 },
    { input_tokens: 3000, output_tokens: 30 },
    { input_tokens: 3500, output_tokens: 35 },
  ])
  t.after(() => {
    if (previous === undefined) delete process.env.FAKE_AGY_USAGE_SEQUENCE_JSON
    else process.env.FAKE_AGY_USAGE_SEQUENCE_JSON = previous
  })
  const observed = []
  const stages = []
  const { base } = await createHarness(
    t,
    { AGY_PROCESS_MODE: 'resident' },
    {
      onUsage: (detail) => {
        stages.push(detail.outcome?.stage || null)
        if (detail.usage) observed.push(detail.usage)
      },
    },
  )
  const headers = { 'x-vm2api-session-id': 'usage-tools' }
  const declared = [tool('lookup')]
  const firstMessages = [{ role: 'user', content: 'hello mode=text' }]
  const first = await (
    await postJson(base, '/v1/chat/completions', { model: 'gemini-test', messages: firstMessages }, headers)
  ).json()
  assert.equal(first.usage.prompt_tokens, 1000)

  const toolMessages = [
    ...firstMessages,
    { role: 'assistant', content: first.choices[0].message.content },
    { role: 'user', content: 'tool mode=tool' },
  ]
  const pending = await (
    await postJson(
      base,
      '/v1/chat/completions',
      { model: 'gemini-test', messages: toolMessages, tools: declared },
      headers,
    )
  ).json()
  const call = pending.choices[0].message.tool_calls[0]
  assert.ok(call)

  const completedMessages = [
    ...toolMessages,
    { role: 'assistant', content: pending.choices[0].message.content || '', tool_calls: [call] },
    { role: 'tool', tool_call_id: call.id, content: 'pong' },
  ]
  const completed = await (
    await postJson(
      base,
      '/v1/chat/completions',
      { model: 'gemini-test', messages: completedMessages, tools: declared },
      headers,
    )
  ).json()
  assert.match(completed.choices[0].message.content, /tool-result:pong/)

  const afterTools = await postJson(
    base,
    '/v1/chat/completions',
    {
      model: 'gemini-test',
      messages: [
        ...completedMessages,
        { role: 'assistant', content: completed.choices[0].message.content },
        { role: 'user', content: 'after tools' },
      ],
    },
    headers,
  )
  assert.equal(afterTools.status, 200)
  await afterTools.json()

  await waitFor(() => observed.length === 3, 1_000)
  assert.deepEqual(stages, ['settled', 'pending_tool', 'settled', 'settled'])
  assert.deepEqual(
    observed.map((usage) => [usage.uncachedInput, usage.output]),
    [
      [1000, 10],
      [2000, 20],
      [500, 5],
    ],
  )
})

test('a base model name falls back to the single configured effort tier', async (t) => {
  const { base } = await createHarness(t, { AGY_MODELS: 'gemini-test-low' })
  const response = await postJson(base, '/v1beta/models/gemini-test:generateContent', {
    contents: [{ role: 'user', parts: [{ text: 'hello mode=text' }] }],
  })
  assert.equal(response.status, 200)
  const json = await response.json()
  assert.equal(json.modelVersion, 'gemini-test-low')
})

test('a base Gemini model plus thinkingLevel selects the matching tier', async (t) => {
  const { base } = await createHarness(t, {
    AGY_MODELS: 'gemini-test-low,gemini-test-medium,gemini-test-high',
  })
  const response = await postJson(base, '/v1beta/models/gemini-test:generateContent', {
    contents: [{ role: 'user', parts: [{ text: 'hello mode=text' }] }],
    generationConfig: { thinkingConfig: { thinkingLevel: 'high' } },
  })
  assert.equal(response.status, 200)
  const json = await response.json()
  assert.equal(json.modelVersion, 'gemini-test-high')
})

test('a base OpenAI model plus reasoning_effort selects the matching tier', async (t) => {
  const { base } = await createHarness(t, {
    AGY_MODELS: 'gemini-test-low,gemini-test-medium,gemini-test-high',
  })
  const response = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-test',
    reasoning_effort: 'low',
    messages: [{ role: 'user', content: 'hello mode=text' }],
  })
  assert.equal(response.status, 200)
  const json = await response.json()
  assert.equal(json.model, 'gemini-test-low')
})

test('a base model resolves from the runtime catalog when no model allow-list is configured', async (t) => {
  const { base } = await createHarness(
    t,
    { AGY_MODELS: '' },
    { modelCatalog: { list: async () => ['gemini-test-low', 'gemini-test-medium', 'gemini-test-high'] } },
  )
  const response = await postJson(base, '/v1beta/models/gemini-test:generateContent', {
    contents: [{ role: 'user', parts: [{ text: 'hello mode=text' }] }],
    generationConfig: { thinkingConfig: { thinkingLevel: 'medium' } },
  })
  assert.equal(response.status, 200)
  const json = await response.json()
  assert.equal(json.modelVersion, 'gemini-test-medium')
})

test('stateless clients keep one session as conversation history grows', async (t) => {
  const { base } = await createHarness(t)
  const first = await (
    await postJson(base, '/v1/chat/completions', {
      model: 'gemini-test',
      messages: [{ role: 'user', content: 'root question' }],
    })
  ).json()
  const second = await (
    await postJson(base, '/v1/chat/completions', {
      model: 'gemini-test',
      messages: [
        { role: 'user', content: 'root question' },
        { role: 'assistant', content: first.choices[0].message.content },
        { role: 'user', content: 'follow up' },
      ],
    })
  ).json()
  assert.ok(pidOf(first.choices[0].message.content))
  assert.equal(pidOf(first.choices[0].message.content), pidOf(second.choices[0].message.content))
})

test('stateless conversations that share only the first question never share a process', async (t) => {
  const { base, forwarder } = await createHarness(t, { AGY_PROCESS_MODE: 'resident' })
  const ask = async (messages) =>
    (await postJson(base, '/v1/chat/completions', { model: 'gemini-test', messages })).json()

  const first = await ask([{ role: 'user', content: 'same opening' }])
  const reply = first.choices[0].message.content
  const branchA = await ask([
    { role: 'user', content: 'same opening' },
    { role: 'assistant', content: reply },
    { role: 'user', content: 'branch A question' },
  ])
  const branchB = await ask([
    { role: 'user', content: 'same opening' },
    { role: 'assistant', content: reply },
    { role: 'user', content: 'branch B question' },
  ])
  assert.equal(pidOf(branchA.choices[0].message.content), pidOf(reply))
  assert.notEqual(pidOf(branchB.choices[0].message.content), pidOf(reply))
  assert.ok(forwarder.stats().counters.historyMismatch >= 1)
})

test('stateless Gemini tool turns keep the final assistant branch and reuse the process', async (t) => {
  const { base, forwarder } = await createHarness(t, { AGY_PROCESS_MODE: 'resident' })
  const declaration = {
    name: 'lookup',
    description: 'test lookup',
    parameters: { type: 'OBJECT', properties: { value: { type: 'STRING' } }, required: ['value'] },
  }
  const tools = [{ functionDeclarations: [declaration] }]
  const firstContents = [{ role: 'user', parts: [{ text: 'tool mode=tool' }] }]
  const first = await postJson(base, '/v1beta/models/gemini-test:generateContent', {
    contents: firstContents,
    tools,
  })
  assert.equal(first.status, 200)
  const call = (await first.json()).candidates[0].content.parts.find((part) => part.functionCall)?.functionCall
  assert.ok(call?.id)

  const toolContents = [
    ...firstContents,
    { role: 'model', parts: [{ functionCall: call }] },
    {
      role: 'user',
      parts: [{ functionResponse: { id: call.id, name: call.name, response: { result: 'stateless-result' } } }],
    },
  ]
  const completed = await postJson(base, '/v1beta/models/gemini-test:generateContent', {
    contents: toolContents,
    tools,
  })
  assert.equal(completed.status, 200)
  const completedJson = await completed.json()
  const finalPart = completedJson.candidates[0].content.parts[0]
  assert.match(finalPart.text, /stateless-result/)

  const next = await postJson(base, '/v1beta/models/gemini-test:generateContent', {
    contents: [
      ...toolContents,
      { role: 'model', parts: [finalPart] },
      { role: 'user', parts: [{ text: 'follow up' }] },
    ],
    tools,
  })
  assert.equal(next.status, 200)
  const nextText = (await next.json()).candidates[0].content.parts[0].text
  assert.equal(pidOf(nextText), pidOf(finalPart.text))
  assert.equal(forwarder.stats().counters.historyMismatch, 0)
  assert.ok(forwarder.stats().counters.reused >= 2)
})

test('stateless OpenAI tool turns keep the full assistant branch and reuse the process', async (t) => {
  const { base, forwarder } = await createHarness(t, { AGY_PROCESS_MODE: 'resident' })
  const declared = [tool('lookup')]
  const firstMessages = [{ role: 'user', content: 'tool mode=tool' }]
  const first = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-test',
    messages: firstMessages,
    tools: declared,
  })
  assert.equal(first.status, 200)
  const firstMessage = (await first.json()).choices[0].message
  const call = firstMessage.tool_calls[0]

  const toolMessages = [
    ...firstMessages,
    { role: 'assistant', content: firstMessage.content, tool_calls: [call] },
    { role: 'tool', tool_call_id: call.id, content: 'openai-stateless-result' },
  ]
  const completed = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-test',
    messages: toolMessages,
    tools: declared,
  })
  assert.equal(completed.status, 200)
  const finalText = (await completed.json()).choices[0].message.content
  assert.match(finalText, /openai-stateless-result/)

  const next = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-test',
    messages: [...toolMessages, { role: 'assistant', content: finalText }, { role: 'user', content: 'follow up' }],
    tools: declared,
  })
  assert.equal(next.status, 200)
  const nextText = (await next.json()).choices[0].message.content
  assert.equal(pidOf(nextText), pidOf(finalText))
  assert.equal(forwarder.stats().counters.historyMismatch, 0)
  assert.ok(forwarder.stats().counters.reused >= 2)
})

test('Gemini routes map errors and stream text with the same accumulated content', async (t) => {
  const { base } = await createHarness(t)
  const body = { contents: [{ role: 'user', parts: [{ text: 'hello mode=text' }] }] }
  const jsonResponse = await postJson(base, '/v1beta/models/gemini-test:generateContent', body, {
    'x-goog-api-key': TOKEN,
  })
  assert.equal(jsonResponse.status, 200)
  const json = await jsonResponse.json()
  const content = json.candidates[0].content.parts[0].text
  assert.match(content, /^hello world pid=\d+$/)

  const streamResponse = await postJson(base, '/v1beta/models/gemini-test:streamGenerateContent?alt=sse', body, {
    'x-goog-api-key': TOKEN,
  })
  assert.equal(streamResponse.status, 200)
  const events = parseSse(await streamResponse.text())
  const streamText = events.map((event) => event.candidates?.[0]?.content?.parts?.[0]?.text || '').join('')
  assert.equal(streamText.replace(/ pid=\d+$/, ''), content.replace(/ pid=\d+$/, ''))

  const jsonStream = await postJson(base, '/v1beta/models/gemini-test:streamGenerateContent', body, {
    'x-goog-api-key': TOKEN,
  })
  assert.equal(jsonStream.status, 200)
  assert.match(jsonStream.headers.get('content-type'), /^application\/json/)
  const raw = await jsonStream.text()
  assert.ok(raw.startsWith('['))
  assert.ok(raw.endsWith(']'))
  const chunks = JSON.parse(raw)
  assert.ok(Array.isArray(chunks))
  const jsonStreamText = chunks.map((chunk) => chunk.candidates?.[0]?.content?.parts?.[0]?.text || '').join('')
  assert.equal(jsonStreamText.replace(/ pid=\d+$/, ''), content.replace(/ pid=\d+$/, ''))

  const invalid = await postJson(
    base,
    '/v1beta/models/gemini-test:generateContent',
    {},
    {
      'x-goog-api-key': TOKEN,
    },
  )
  assert.equal(invalid.status, 400)
  const error = await invalid.json()
  assert.equal(error.error.status, 'INVALID_ARGUMENT')
  assert.equal(error.error.details.reason, 'invalid_request')
})

test('generation controls are rejected by default instead of being silently dropped', async (t) => {
  const { base } = await createHarness(t)
  const rejected = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-test',
    messages: [{ role: 'user', content: 'hello mode=text' }],
    temperature: 0.2,
  })
  assert.equal(rejected.status, 400)
  const body = await rejected.json()
  assert.equal(body.error.code, 'unsupported_generation_control')
  assert.match(body.error.message, /generation controls/)

  const unbridged = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-test',
    messages: [{ role: 'user', content: 'hello mode=text' }],
    seed: 42,
  })
  assert.equal(unbridged.status, 400)
  assert.deepEqual((await unbridged.json()).error.details.fields, ['seed'])

  const gemini = await postJson(
    base,
    '/v1beta/models/gemini-test:generateContent',
    {
      contents: [{ role: 'user', parts: [{ text: 'hello mode=text' }] }],
      generationConfig: { thinkingConfig: { thinkingBudget: 64 } },
    },
    { 'x-goog-api-key': TOKEN },
  )
  assert.equal(gemini.status, 200)
  const geminiBody = await gemini.json()
  assert.equal(geminiBody.candidates[0].content.parts[0].text.replace(/ pid=\d+$/, ''), 'hello world')

  const ignoredHarness = await createHarness(t, { AGY_GENERATION_CONTROLS: 'ignore' })
  const accepted = await postJson(ignoredHarness.base, '/v1/chat/completions', {
    model: 'gemini-test',
    messages: [{ role: 'user', content: 'hello mode=text' }],
    temperature: 0.2,
  })
  assert.equal(accepted.status, 200)
})

test('tool calls park the MCP request and resume the same agy session atomically', async (t) => {
  const { base } = await createHarness(t)
  const declared = [tool('lookup_a'), tool('lookup_b')]
  const requestBody = {
    model: 'gemini-test',
    messages: [{ role: 'user', content: 'tools mode=two_tools' }],
    tools: declared,
  }
  const first = await postJson(base, '/v1/chat/completions', requestBody)
  const firstBody = await first.json()
  assert.equal(first.status, 200, JSON.stringify(firstBody))
  const sessionId = first.headers.get('x-vm2api-session-id')
  assert.ok(sessionId)
  const firstJson = firstBody
  const calls = firstJson.choices[0].message.tool_calls
  assert.equal(calls.length, 2)
  assert.equal(firstJson.choices[0].message.content, null)

  const baseMessage = {
    role: 'assistant',
    content: firstJson.choices[0].message.content,
    tool_calls: calls,
  }
  const continuation = (results) => ({
    model: 'gemini-test',
    messages: [
      requestBody.messages[0],
      baseMessage,
      ...results.map((result) => ({
        role: 'tool',
        tool_call_id: result.id,
        content: result.content,
      })),
    ],
    tools: declared,
  })
  const headers = { 'x-vm2api-session-id': sessionId }

  const missing = await postJson(
    base,
    '/v1/chat/completions',
    continuation([{ id: calls[0].id, content: 'one' }]),
    headers,
  )
  assert.equal(missing.status, 400)
  assert.equal((await missing.json()).error.code, 'incomplete_tool_batch')

  const duplicate = await postJson(
    base,
    '/v1/chat/completions',
    continuation([
      { id: calls[0].id, content: 'one' },
      { id: calls[0].id, content: 'again' },
    ]),
    headers,
  )
  assert.equal(duplicate.status, 400)
  assert.equal((await duplicate.json()).error.code, 'duplicate_tool_result')

  const unknown = await postJson(
    base,
    '/v1/chat/completions',
    continuation([
      { id: 'not-a-call', content: 'x' },
      { id: calls[1].id, content: 'two' },
    ]),
    headers,
  )
  assert.equal(unknown.status, 409)
  assert.equal((await unknown.json()).error.code, 'unknown_tool_result')

  const completed = await postJson(
    base,
    '/v1/chat/completions',
    continuation([
      { id: calls[0].id, content: 'one' },
      { id: calls[1].id, content: 'two' },
    ]),
    headers,
  )
  assert.equal(completed.status, 200)
  const completedJson = await completed.json()
  assert.match(completedJson.choices[0].message.content, /^tool-results:one,two pid=\d+$/)
  assert.equal(completedJson.choices[0].finish_reason, 'stop')
})

test('replaceConfig without options keeps a session waiting for tool results', async (t) => {
  const { base, config, forwarder } = await createHarness(t, { AGY_PROCESS_MODE: 'resident' })
  const declared = [tool('lookup')]
  const first = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-test',
    messages: [{ role: 'user', content: 'tool mode=tool' }],
    tools: declared,
  })
  const firstJson = await first.json()
  assert.equal(first.status, 200, JSON.stringify(firstJson))
  const call = firstJson.choices[0].message.tool_calls[0]

  await forwarder.replaceConfig({ ...config, sessionTtlMs: 120_000 })

  const completed = await postJson(
    base,
    '/v1/chat/completions',
    {
      model: 'gemini-test',
      messages: [
        { role: 'user', content: 'tool mode=tool' },
        { role: 'assistant', content: null, tool_calls: [call] },
        { role: 'tool', tool_call_id: call.id, content: 'kept' },
      ],
      tools: declared,
    },
    { 'x-vm2api-session-id': first.headers.get('x-vm2api-session-id') },
  )
  const completedJson = await completed.json()
  assert.equal(completed.status, 200, JSON.stringify(completedJson))
  assert.match(completedJson.choices[0].message.content, /^tool-result:kept pid=\d+$/)
})

test('a full pool does not evict a session that is waiting for downstream tool results', async (t) => {
  const { base, forwarder } = await createHarness(t, { AGY_MAX_SESSIONS: '1' })
  const declared = [tool('lookup')]
  const first = await postJson(
    base,
    '/v1/chat/completions',
    {
      model: 'gemini-test',
      messages: [{ role: 'user', content: 'tool mode=tool' }],
      tools: declared,
    },
    { 'x-vm2api-session-id': 'waiting-session' },
  )
  assert.equal(first.status, 200)
  const sessionId = first.headers.get('x-vm2api-session-id')
  const firstJson = await first.json()
  const call = firstJson.choices[0].message.tool_calls[0]

  const blocked = await postJson(
    base,
    '/v1/chat/completions',
    { model: 'gemini-test', messages: [{ role: 'user', content: 'hello mode=text' }] },
    { 'x-vm2api-session-id': 'other-session' },
  )
  assert.equal(blocked.status, 429)
  assert.equal((await blocked.json()).error.code, 'session_limit')
  assert.equal(forwarder.pool.size, 1)

  const completed = await postJson(
    base,
    '/v1/chat/completions',
    {
      model: 'gemini-test',
      messages: [
        { role: 'user', content: 'tool mode=tool' },
        { role: 'assistant', content: null, tool_calls: [call] },
        { role: 'tool', tool_call_id: call.id, content: 'waiting-result' },
      ],
      tools: declared,
    },
    { 'x-vm2api-session-id': sessionId },
  )
  assert.equal(completed.status, 200)
  assert.match((await completed.json()).choices[0].message.content, /waiting-result/)
})

test('a cold replay of historical tool results is rendered instead of treated as a pending call', async (t) => {
  const { base } = await createHarness(t)
  const response = await postJson(
    base,
    '/v1/chat/completions',
    {
      model: 'gemini-test',
      messages: [
        { role: 'user', content: 'hello mode=text' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'call_historical', type: 'function', function: { name: 'lookup', arguments: '{"value":"x"}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'call_historical', content: 'historical result' },
      ],
      tools: [tool('lookup')],
    },
    { 'x-vm2api-session-id': 'cold-tool-replay' },
  )
  assert.equal(response.status, 200)
  assert.match((await response.json()).choices[0].message.content, /^hello world pid=\d+$/)
})

test('an invalid tool continuation leaves the pending batch timeout armed', async (t) => {
  const { base, forwarder } = await createHarness(t, { AGY_TOOL_TIMEOUT_MS: '1000' })
  const declared = [tool('lookup')]
  const first = await postJson(
    base,
    '/v1/chat/completions',
    {
      model: 'gemini-test',
      messages: [{ role: 'user', content: 'tool mode=tool' }],
      tools: declared,
    },
    { 'x-vm2api-session-id': 'invalid-tool-continuation' },
  )
  assert.equal(first.status, 200)
  const sessionId = first.headers.get('x-vm2api-session-id')
  const call = (await first.json()).choices[0].message.tool_calls[0]
  const session = [...forwarder.pool.sessions.values()][0]

  const invalid = await postJson(
    base,
    '/v1/chat/completions',
    {
      model: 'gemini-test',
      messages: [
        { role: 'user', content: 'tool mode=tool' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: call.id, type: 'function', function: { name: call.function.name, arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'wrong-call', content: 'wrong' },
      ],
      tools: declared,
    },
    { 'x-vm2api-session-id': sessionId },
  )
  assert.equal(invalid.status, 409)
  await waitFor(() => session.dead && session.closed, 3_000)
})

test('a continuation that times out after tool submission discards the session', async (t) => {
  const previous = process.env.FAKE_AGY_CONTINUATION_HANG
  process.env.FAKE_AGY_CONTINUATION_HANG = '1'
  t.after(() => {
    if (previous === undefined) delete process.env.FAKE_AGY_CONTINUATION_HANG
    else process.env.FAKE_AGY_CONTINUATION_HANG = previous
  })
  const { base, forwarder } = await createHarness(t, {
    AGY_TURN_TIMEOUT_MS: '1000',
    AGY_IDLE_TIMEOUT_MS: '5000',
    AGY_TOOL_TIMEOUT_MS: '5000',
  })
  const declared = [tool('lookup')]
  const first = await postJson(
    base,
    '/v1/chat/completions',
    {
      model: 'gemini-test',
      messages: [{ role: 'user', content: 'tool mode=tool' }],
      tools: declared,
    },
    { 'x-vm2api-session-id': 'tool-submit-timeout' },
  )
  assert.equal(first.status, 200)
  const sessionId = first.headers.get('x-vm2api-session-id')
  const call = (await first.json()).choices[0].message.tool_calls[0]
  const session = [...forwarder.pool.sessions.values()][0]

  const continuation = await postJson(
    base,
    '/v1/chat/completions',
    {
      model: 'gemini-test',
      messages: [
        { role: 'user', content: 'tool mode=tool' },
        { role: 'assistant', content: null, tool_calls: [call] },
        { role: 'tool', tool_call_id: call.id, content: 'submitted-before-timeout' },
      ],
      tools: declared,
    },
    { 'x-vm2api-session-id': sessionId },
  )
  assert.equal(continuation.status, 504)
  assert.equal((await continuation.json()).error.code, 'agy_turn_timeout')
  assert.equal(session.dead, true)
  assert.equal(session.closed, true)
  assert.equal(forwarder.pool.size, 0)
})

test('MCP step events do not terminate the resident bridge session', async (t) => {
  const { base } = await createHarness(t)
  const declared = [tool('lookup')]
  const first = await postJson(
    base,
    '/v1/chat/completions',
    {
      model: 'gemini-test',
      messages: [{ role: 'user', content: 'tool mode=tool_events' }],
      tools: declared,
    },
    { 'x-vm2api-session-id': 'bridge-step-events' },
  )
  assert.equal(first.status, 200)
  const sessionId = first.headers.get('x-vm2api-session-id')
  const firstJson = await first.json()
  assert.match(firstJson.choices[0].message.content, /^before-tool pid=\d+$/)
  const call = firstJson.choices[0].message.tool_calls[0]

  const completed = await postJson(
    base,
    '/v1/chat/completions',
    {
      model: 'gemini-test',
      messages: [
        { role: 'user', content: 'tool mode=tool_events' },
        {
          role: 'assistant',
          content: firstJson.choices[0].message.content,
          tool_calls: [call],
        },
        { role: 'tool', tool_call_id: call.id, content: 'from-downstream' },
      ],
      tools: declared,
    },
    { 'x-vm2api-session-id': sessionId },
  )
  assert.equal(completed.status, 200)
  assert.match((await completed.json()).choices[0].message.content, /^tool-result:from-downstream pid=\d+$/)
})

test('nested MCP tool metadata still resumes the parked bridge call', async (t) => {
  const { base } = await createHarness(t)
  const declared = [tool('lookup')]
  const headers = { 'x-vm2api-session-id': 'bridge-nested-events' }
  const first = await postJson(
    base,
    '/v1/chat/completions',
    {
      model: 'gemini-test',
      messages: [{ role: 'user', content: 'tool mode=tool_nested_events' }],
      tools: declared,
    },
    headers,
  )
  assert.equal(first.status, 200)
  const firstJson = await first.json()
  const call = firstJson.choices[0].message.tool_calls[0]

  const completed = await postJson(
    base,
    '/v1/chat/completions',
    {
      model: 'gemini-test',
      messages: [
        { role: 'user', content: 'tool mode=tool_nested_events' },
        { role: 'assistant', content: firstJson.choices[0].message.content, tool_calls: [call] },
        { role: 'tool', tool_call_id: call.id, content: 'nested-result' },
      ],
      tools: declared,
    },
    headers,
  )
  assert.equal(completed.status, 200)
  assert.match((await completed.json()).choices[0].message.content, /^tool-result:nested-result pid=\d+$/)
})

test('an early agy result fails the turn closed and forces a cold replay for its late tool result', async (t) => {
  const { base, forwarder } = await createHarness(t)
  const response = await postJson(
    base,
    '/v1/chat/completions',
    {
      model: 'gemini-test',
      messages: [{ role: 'user', content: 'tool mode=tool_early_result' }],
      tools: [tool('lookup')],
    },
    { 'x-vm2api-session-id': 'early-result-session' },
  )
  assert.equal(response.status, 200)
  const call = (await response.json()).choices[0].message.tool_calls[0]
  const session = [...forwarder.pool.sessions.values()][0]
  await waitFor(() => session.dead || session.closed, 3_000)
  assert.equal(session.calls.size, 0)
  assert.equal(session.bridge.pending.size, 0)

  const continuation = await postJson(
    base,
    '/v1/chat/completions',
    {
      model: 'gemini-test',
      messages: [
        { role: 'user', content: 'tool mode=tool_early_result' },
        { role: 'assistant', content: null, tool_calls: [call] },
        { role: 'tool', tool_call_id: call.id, content: 'late-result' },
      ],
      tools: [tool('lookup')],
    },
    { 'x-vm2api-session-id': 'early-result-session' },
  )
  assert.equal(continuation.status, 200)
  const rebuilt = [...forwarder.pool.sessions.values()][0]
  assert.notEqual(rebuilt, session)
  assert.ok(rebuilt.agy.alive)
  const rebuiltCall = (await continuation.json()).choices[0].message.tool_calls[0]
  assert.equal(rebuiltCall.function.name, call.function.name)
})

test('one-shot mode retires agy after each completed HTTP turn', async (t) => {
  const { base } = await createHarness(t, { AGY_PROCESS_MODE: 'one-shot' })
  const body = {
    model: 'gemini-test',
    messages: [{ role: 'user', content: 'hello mode=text' }],
  }
  const headers = { 'x-vm2api-session-id': 'one-shot-conversation' }
  const first = await postJson(base, '/v1/chat/completions', body, headers)
  const second = await postJson(base, '/v1/chat/completions', body, headers)
  assert.equal(first.status, 200)
  assert.equal(second.status, 200)
  const firstPid = pidOf((await first.json()).choices[0].message.content)
  const secondPid = pidOf((await second.json()).choices[0].message.content)
  assert.ok(firstPid)
  assert.ok(secondPid)
  assert.notEqual(secondPid, firstPid)
})

test('a result frame followed by immediate agy exit is still delivered', async (t) => {
  const { base } = await createHarness(t)
  const response = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-test',
    messages: [{ role: 'user', content: 'hello mode=exit_after_result' }],
  })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.match(body.choices[0].message.content, /exiting after result/)
})

test('an ERROR result frame followed by immediate agy exit reports the result error', async (t) => {
  const { base } = await createHarness(t)
  const response = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-test',
    messages: [{ role: 'user', content: 'hello mode=exit_after_error' }],
  })
  assert.equal(response.status, 502)
  const body = await response.json()
  assert.equal(body.error.code, 'agy_result_error')
  assert.match(body.error.message, /authentication failed/)
})

test('a terminal result emitted before the first prompt answers that turn', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-startup-'))
  process.env.FAKE_AGY_STARTUP_RESULT = 'ERROR'
  t.after(() => {
    delete process.env.FAKE_AGY_STARTUP_RESULT
    fs.rmSync(directory, { recursive: true, force: true })
  })
  const config = loadConfig({
    AGY_BIN: FAKE_AGY,
    AGY_FORWARD_TOKEN: TOKEN,
    AGY_WORKDIR: directory,
    AGY_SOCKET_DIR: directory,
    AGY_MODELS: 'gemini-test',
    AGY_TURN_TIMEOUT_MS: '5000',
    AGY_FIRST_BYTE_TIMEOUT_MS: '1000',
    AGY_IDLE_TIMEOUT_MS: '1000',
  })
  const agy = new AgyProcess({
    config,
    model: 'gemini-test',
    sessionKey: 'startup-session',
    runtimeDir: path.join(directory, 'runtime'),
    socketPath: path.join(directory, 'bridge.sock'),
    token: 'startup-test-token-0123456789',
    shimPath: path.join(import.meta.dirname, '..', 'shim.mjs'),
    logger: () => {},
  })
  t.after(() => agy.kill().catch(() => {}))
  await agy.spawn()
  // Real agy authenticates at startup, so the error frame and the exit can
  // both land before the HTTP layer asks for a turn.
  await new Promise((resolve) => setTimeout(resolve, 400))
  assert.equal(agy.alive, false)

  const result = await agy.startTurn('hello')
  assert.equal(result.status, 'ERROR')
  assert.match(String(result.error), /authentication failed/)
})

test('a pre-prompt init conversation id is replayed to the first turn', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-preturn-init-'))
  const conversationId = '22222222-2222-4222-8222-222222222222'
  const config = loadConfig({
    AGY_BIN: FAKE_AGY,
    AGY_FORWARD_TOKEN: TOKEN,
    AGY_HOME: directory,
    AGY_WORKDIR: directory,
    AGY_SOCKET_DIR: directory,
    AGY_MODELS: 'gemini-test',
    AGY_TURN_TIMEOUT_MS: '5000',
    AGY_FIRST_BYTE_TIMEOUT_MS: '1000',
    AGY_IDLE_TIMEOUT_MS: '1000',
  })
  const agy = new AgyProcess({
    config,
    model: 'gemini-test',
    sessionKey: 'preturn-init-session',
    runtimeDir: path.join(directory, 'runtime'),
    socketPath: path.join(directory, 'bridge.sock'),
    token: 'preturn-test-token-0123456789',
    shimPath: path.join(import.meta.dirname, '..', 'shim.mjs'),
    logger: () => {},
    env: {
      ...process.env,
      FAKE_AGY_PRETURN_INIT: '1',
      FAKE_AGY_CONVERSATION_ID: conversationId,
    },
  })
  t.after(async () => {
    await agy.kill().catch(() => {})
    fs.rmSync(directory, { recursive: true, force: true })
  })
  await agy.spawn()
  await new Promise((resolve) => setTimeout(resolve, 100))

  const seen = []
  const result = await agy.startTurn('hello mode=text', {
    onInit: (init) => seen.push(init?.conversation_id || ''),
  })
  assert.equal(result.status, 'SUCCESS')
  assert.deepEqual(seen, [conversationId])
  assert.equal(agy.init.conversation_id, conversationId)
})

test('resident mode reuses one agy process across completed HTTP turns', async (t) => {
  const { base } = await createHarness(t, { AGY_PROCESS_MODE: 'resident' })
  const messages = [{ role: 'user', content: 'hello mode=text' }]
  const headers = { 'x-vm2api-session-id': 'resident-conversation' }
  const first = await postJson(base, '/v1/chat/completions', { model: 'gemini-test', messages }, headers)
  assert.equal(first.status, 200)
  const firstJson = await first.json()
  const firstPid = pidOf(firstJson.choices[0].message.content)
  const second = await postJson(
    base,
    '/v1/chat/completions',
    {
      model: 'gemini-test',
      messages: [
        ...messages,
        { role: 'assistant', content: firstJson.choices[0].message.content },
        { role: 'user', content: 'second turn' },
      ],
    },
    headers,
  )
  assert.equal(second.status, 200)
  const secondPid = pidOf((await second.json()).choices[0].message.content)
  assert.ok(firstPid)
  assert.equal(secondPid, firstPid)
})

test('a settled conversation resumes the official agy conversation after the resident process is lost', async (t) => {
  const previousArgs = process.env.FAKE_AGY_ARGS_FILE
  const previousPrompt = process.env.FAKE_AGY_PROMPT_FILE
  const harness = await createHarness(t, { AGY_PROCESS_MODE: 'resident' })
  const argsFile = path.join(harness.directory, 'args.jsonl')
  const promptFile = path.join(harness.directory, 'prompts.jsonl')
  process.env.FAKE_AGY_ARGS_FILE = argsFile
  process.env.FAKE_AGY_PROMPT_FILE = promptFile
  t.after(() => {
    if (previousArgs === undefined) delete process.env.FAKE_AGY_ARGS_FILE
    else process.env.FAKE_AGY_ARGS_FILE = previousArgs
    if (previousPrompt === undefined) delete process.env.FAKE_AGY_PROMPT_FILE
    else process.env.FAKE_AGY_PROMPT_FILE = previousPrompt
  })

  const conversationId = '11111111-1111-4111-8111-111111111111'
  const headers = { 'x-vm2api-session-id': 'resume-conversation' }
  const messages = [{ role: 'user', content: 'hello mode=text' }]
  const first = await (
    await postJson(
      harness.base,
      '/v1/chat/completions',
      {
        model: 'gemini-test',
        messages,
      },
      headers,
    )
  ).json()
  const firstPid = pidOf(first.choices[0].message.content)
  assert.ok(firstPid)

  const conversationDir = path.join(harness.directory, '.gemini', 'antigravity-cli', 'conversations')
  fs.mkdirSync(conversationDir, { recursive: true })
  fs.writeFileSync(path.join(conversationDir, `${conversationId}.db`), '')

  const session = [...harness.forwarder.pool.sessions.values()][0]
  await harness.forwarder.pool.discard(session)

  const secondResponse = await postJson(
    harness.base,
    '/v1/chat/completions',
    {
      model: 'gemini-test',
      messages: [
        ...messages,
        { role: 'assistant', content: first.choices[0].message.content },
        { role: 'user', content: 'follow up' },
      ],
    },
    headers,
  )
  assert.equal(secondResponse.status, 200)
  const second = await secondResponse.json()
  assert.notEqual(pidOf(second.choices[0].message.content), firstPid)

  const spawns = fs
    .readFileSync(argsFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.equal(spawns.length, 2)
  assert.ok(!spawns[0].args.includes('--conversation'))
  const flagIndex = spawns[1].args.indexOf('--conversation')
  assert.ok(flagIndex >= 0)
  assert.equal(spawns[1].args[flagIndex + 1], conversationId)

  const prompts = fs
    .readFileSync(promptFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.equal(prompts[1].prompt, 'follow up')
  assert.equal(harness.forwarder.stats().counters.resumed, 1)
})

test('an account switch clears persisted agy resume bindings', async (t) => {
  const previousArgs = process.env.FAKE_AGY_ARGS_FILE
  const harness = await createHarness(t, { AGY_PROCESS_MODE: 'resident' })
  const argsFile = path.join(harness.directory, 'args.jsonl')
  process.env.FAKE_AGY_ARGS_FILE = argsFile
  t.after(() => {
    if (previousArgs === undefined) delete process.env.FAKE_AGY_ARGS_FILE
    else process.env.FAKE_AGY_ARGS_FILE = previousArgs
  })

  const conversationId = '11111111-1111-4111-8111-111111111111'
  const headers = { 'x-vm2api-session-id': 'drop-resume-conversation' }
  const messages = [{ role: 'user', content: 'hello mode=text' }]
  const first = await (
    await postJson(
      harness.base,
      '/v1/chat/completions',
      {
        model: 'gemini-test',
        messages,
      },
      headers,
    )
  ).json()
  const conversationDir = path.join(harness.directory, '.gemini', 'antigravity-cli', 'conversations')
  fs.mkdirSync(conversationDir, { recursive: true })
  fs.writeFileSync(path.join(conversationDir, `${conversationId}.db`), '')

  await harness.forwarder.dropAllSessions()
  const next = await postJson(
    harness.base,
    '/v1/chat/completions',
    {
      model: 'gemini-test',
      messages: [
        ...messages,
        { role: 'assistant', content: first.choices[0].message.content },
        { role: 'user', content: 'after switch' },
      ],
    },
    headers,
  )
  assert.equal(next.status, 200)
  const spawns = fs
    .readFileSync(argsFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.equal(spawns.length, 2)
  assert.ok(!spawns[1].args.includes('--conversation'))
  assert.equal(harness.forwarder.stats().counters.resumed, 0)
})

test('oversized replay history is compacted instead of rejected', async (t) => {
  const previousPrompt = process.env.FAKE_AGY_PROMPT_FILE
  const harness = await createHarness(t, { AGY_PROCESS_MODE: 'resident', AGY_MAX_REPLAY_BYTES: '2048' })
  const promptFile = path.join(harness.directory, 'prompts.jsonl')
  process.env.FAKE_AGY_PROMPT_FILE = promptFile
  t.after(() => {
    if (previousPrompt === undefined) delete process.env.FAKE_AGY_PROMPT_FILE
    else process.env.FAKE_AGY_PROMPT_FILE = previousPrompt
  })

  const messages = [
    { role: 'user', content: `start-marker ${'a'.repeat(1500)}` },
    { role: 'assistant', content: `middle-marker ${'b'.repeat(1500)}` },
    { role: 'user', content: `tail-marker ${'c'.repeat(1500)}` },
  ]
  const response = await postJson(harness.base, '/v1/chat/completions', {
    model: 'gemini-test',
    messages,
  })
  assert.equal(response.status, 200)
  const prompts = fs
    .readFileSync(promptFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  const prompt = prompts[0].prompt
  assert.ok(Buffer.byteLength(prompt, 'utf8') <= 2048)
  assert.match(prompt, /start-marker/)
  assert.match(prompt, /tail-marker/)
  assert.match(prompt, /\[Earlier transcript omitted: \d+ messages\]/)
})

test('repeating a completed turn rebuilds instead of duplicating it', async (t) => {
  const { base, forwarder } = await createHarness(t, { AGY_PROCESS_MODE: 'resident' })
  const body = {
    model: 'gemini-test',
    messages: [{ role: 'user', content: 'hello mode=text' }],
  }
  const headers = { 'x-vm2api-session-id': 'retry-conversation' }
  const first = await (await postJson(base, '/v1/chat/completions', body, headers)).json()
  const retry = await (await postJson(base, '/v1/chat/completions', body, headers)).json()
  assert.notEqual(pidOf(retry.choices[0].message.content), pidOf(first.choices[0].message.content))
  assert.ok(forwarder.stats().counters.historyMismatch >= 1)
})

test('a client that rewinds or edits history is rebuilt under the same session id', async (t) => {
  const { base, forwarder } = await createHarness(t, { AGY_PROCESS_MODE: 'resident' })
  const headers = { 'x-vm2api-session-id': 'rewind-conversation' }
  const ask = (messages) => postJson(base, '/v1/chat/completions', { model: 'gemini-test', messages }, headers)

  const first = await (await ask([{ role: 'user', content: 'hello mode=text' }])).json()
  const continued = await (
    await ask([
      { role: 'user', content: 'hello mode=text' },
      { role: 'assistant', content: first.choices[0].message.content },
      { role: 'user', content: 'follow up' },
    ])
  ).json()
  assert.equal(pidOf(continued.choices[0].message.content), pidOf(first.choices[0].message.content))

  const rewound = await (
    await ask([
      { role: 'user', content: 'hello mode=text' },
      { role: 'assistant', content: first.choices[0].message.content },
      { role: 'user', content: 'edited follow up' },
    ])
  ).json()
  assert.notEqual(pidOf(rewound.choices[0].message.content), pidOf(continued.choices[0].message.content))
  assert.ok(forwarder.stats().counters.historyMismatch >= 1)
})

test('OpenAI streaming preserves text before a tool call and emits one indexed call chunk', async (t) => {
  const { base } = await createHarness(t)
  const declared = [tool('lookup')]
  const first = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-test',
    messages: [{ role: 'user', content: 'tool mode=tool' }],
    tools: declared,
    stream: true,
  })
  assert.equal(first.status, 200)
  const sessionId = first.headers.get('x-vm2api-session-id')
  assert.ok(sessionId)
  const events = parseSse(await first.text())
  const streamedText = events.map((event) => event.choices?.[0]?.delta?.content || '').join('')
  assert.match(streamedText, /^before-tool pid=\d+$/)
  const callChunks = events.flatMap((event) => event.choices?.[0]?.delta?.tool_calls || [])
  assert.equal(callChunks.length, 1)
  assert.equal(callChunks[0].index, 0)
  assert.equal(callChunks[0].type, 'function')
  assert.equal(callChunks[0].function.name, 'lookup')
  assert.deepEqual(JSON.parse(callChunks[0].function.arguments), { value: 'from-fake-agy' })
  assert.equal(
    events.find((event) => event.choices?.[0]?.finish_reason === 'tool_calls')?.choices[0].finish_reason,
    'tool_calls',
  )

  const completed = await postJson(
    base,
    '/v1/chat/completions',
    {
      model: 'gemini-test',
      messages: [
        { role: 'user', content: 'tool mode=tool' },
        {
          role: 'assistant',
          content: streamedText,
          tool_calls: [callChunks[0]],
        },
        { role: 'tool', tool_call_id: callChunks[0].id, content: 'streamed-result' },
      ],
      tools: declared,
    },
    { 'x-vm2api-session-id': sessionId },
  )
  assert.equal(completed.status, 200)
  assert.match((await completed.json()).choices[0].message.content, /^tool-result:streamed-result pid=\d+$/)
})

test('Gemini functionCall and functionResponse round-trip through the same resident session', async (t) => {
  const { base } = await createHarness(t)
  const functionDeclaration = {
    name: 'lookup',
    description: 'test lookup',
    parameters: { type: 'OBJECT', properties: { value: { type: 'STRING' } }, required: ['value'] },
  }
  const firstBody = {
    contents: [{ role: 'user', parts: [{ text: 'tool mode=tool' }] }],
    tools: [{ functionDeclarations: [functionDeclaration] }],
  }
  const first = await postJson(base, '/v1beta/models/gemini-test:generateContent', firstBody, {
    'x-goog-api-key': TOKEN,
  })
  assert.equal(first.status, 200)
  const sessionId = first.headers.get('x-vm2api-session-id')
  assert.ok(sessionId)
  const firstJson = await first.json()
  const call = firstJson.candidates[0].content.parts.find((part) => part.functionCall)?.functionCall
  assert.equal(call.name, 'lookup')
  assert.deepEqual(call.args, { value: 'from-fake-agy' })

  const completed = await postJson(
    base,
    '/v1beta/models/gemini-test:generateContent',
    {
      contents: [
        firstBody.contents[0],
        { role: 'model', parts: [{ functionCall: call }] },
        {
          role: 'user',
          parts: [{ functionResponse: { id: call.id, name: call.name, response: { result: 'gemini-result' } } }],
        },
      ],
      tools: firstBody.tools,
    },
    { 'x-goog-api-key': TOKEN, 'x-vm2api-session-id': sessionId },
  )
  assert.equal(completed.status, 200)
  const completedJson = await completed.json()
  assert.match(completedJson.candidates[0].content.parts[0].text, /^tool-result:/)
  assert.match(completedJson.candidates[0].content.parts[0].text, /gemini-result/)
})

test('a user prompt after a parked tool result resumes the same agy turn', async (t) => {
  const { base } = await createHarness(t)
  const declaration = {
    name: 'lookup',
    parameters: { type: 'OBJECT', properties: { value: { type: 'STRING' } } },
  }
  const tools = [{ functionDeclarations: [declaration] }]
  const firstBody = { contents: [{ role: 'user', parts: [{ text: 'tool mode=tool' }] }], tools }
  const sessionHeaders = { 'x-goog-api-key': TOKEN, 'x-vm2api-session-id': 'gemini-mixed-continuation' }
  const first = await postJson(base, '/v1beta/models/gemini-test:generateContent', firstBody, {
    ...sessionHeaders,
  })
  assert.equal(first.status, 200)
  const firstJson = await first.json()
  const call = firstJson.candidates[0].content.parts.find((part) => part.functionCall)?.functionCall
  const firstPid = pidOf(firstJson.candidates[0].content.parts.map((part) => part.text || '').join(''))
  assert.ok(call?.id)
  assert.ok(firstPid)

  const completed = await postJson(
    base,
    '/v1beta/models/gemini-test:generateContent',
    {
      contents: [
        firstBody.contents[0],
        { role: 'model', parts: [{ functionCall: call }] },
        {
          role: 'user',
          parts: [{ functionResponse: { id: call.id, name: call.name, response: { result: 'gemini-result' } } }],
        },
        { role: 'user', parts: [{ text: 'continue, allow all' }] },
      ],
      tools,
    },
    sessionHeaders,
  )
  assert.equal(completed.status, 200)
  const text = (await completed.json()).candidates[0].content.parts.map((part) => part.text || '').join('')
  assert.match(text, /Additional user message received after this tool result:/)
  assert.match(text, /continue, allow all/)
  assert.equal(pidOf(text), firstPid)
})

test('a Gemini stream without the pending tool result returns HTTP 409 and keeps the parked turn', async (t) => {
  const { base } = await createHarness(t)
  const declaration = {
    name: 'lookup',
    parameters: { type: 'OBJECT', properties: { value: { type: 'STRING' } } },
  }
  const tools = [{ functionDeclarations: [declaration] }]
  const firstBody = { contents: [{ role: 'user', parts: [{ text: 'tool mode=tool' }] }], tools }
  const parkedHeaders = { 'x-goog-api-key': TOKEN, 'x-vm2api-session-id': 'gemini-parked-409' }
  const first = await postJson(base, '/v1beta/models/gemini-test:generateContent', firstBody, {
    ...parkedHeaders,
  })
  assert.equal(first.status, 200)
  const sessionId = first.headers.get('x-vm2api-session-id')
  const call = (await first.json()).candidates[0].content.parts.find((part) => part.functionCall)?.functionCall
  assert.ok(call?.id)

  // A new user turn without the pending functionResponse: the agy turn is
  // parked, so this must fail with a real HTTP status instead of an empty 200.
  const missing = await postJson(
    base,
    '/v1beta/models/gemini-test:streamGenerateContent',
    {
      contents: [
        firstBody.contents[0],
        { role: 'model', parts: [{ functionCall: call }] },
        { role: 'user', parts: [{ text: 'give up on the tool' }] },
      ],
      tools,
    },
    parkedHeaders,
  )
  assert.equal(missing.status, 409)
  assert.match(missing.headers.get('content-type') || '', /application\/json/)
  const error = await missing.json()
  assert.equal(error.error.details.reason, 'tool_results_required')

  const completed = await postJson(
    base,
    '/v1beta/models/gemini-test:generateContent',
    {
      contents: [
        firstBody.contents[0],
        { role: 'model', parts: [{ functionCall: call }] },
        {
          role: 'user',
          parts: [{ functionResponse: { id: call.id, name: call.name, response: { result: 'after-409' } } }],
        },
      ],
      tools,
    },
    { 'x-goog-api-key': TOKEN, 'x-vm2api-session-id': sessionId },
  )
  assert.equal(completed.status, 200)
  assert.match(
    (await completed.json()).candidates[0].content.parts.map((part) => part.text || '').join(''),
    /after-409/,
  )
})

test('an OpenAI stream without the pending tool result returns HTTP 409', async (t) => {
  const { base } = await createHarness(t)
  const body = {
    model: 'gemini-test',
    stream: true,
    messages: [{ role: 'user', content: 'tool mode=tool' }],
    tools: [tool('lookup')],
  }
  const headers = { 'x-vm2api-session-id': 'openai-parked-409' }
  const first = await postJson(base, '/v1/chat/completions', body, headers)
  assert.equal(first.status, 200)
  await first.text()

  const missing = await postJson(
    base,
    '/v1/chat/completions',
    {
      ...body,
      messages: [...body.messages, { role: 'user', content: 'give up on the tool' }],
    },
    headers,
  )
  assert.equal(missing.status, 409)
  assert.match(missing.headers.get('content-type') || '', /application\/json/)
  assert.equal((await missing.json()).error.code, 'tool_results_required')
})

test('Gemini can answer a pending function call by name without echoing its id', async (t) => {
  const { base } = await createHarness(t)
  const declaration = {
    name: 'lookup',
    parameters: { type: 'OBJECT', properties: { value: { type: 'STRING' } } },
  }
  const tools = [{ functionDeclarations: [declaration] }]
  const first = await postJson(
    base,
    '/v1beta/models/gemini-test:generateContent',
    {
      contents: [{ role: 'user', parts: [{ text: 'tool mode=tool' }] }],
      tools,
    },
    { 'x-goog-api-key': TOKEN },
  )
  assert.equal(first.status, 200)
  const sessionId = first.headers.get('x-vm2api-session-id')
  const call = (await first.json()).candidates[0].content.parts.find((part) => part.functionCall)?.functionCall
  assert.ok(call?.id)

  const completed = await postJson(
    base,
    '/v1beta/models/gemini-test:generateContent',
    {
      contents: [
        { role: 'user', parts: [{ text: 'tool mode=tool' }] },
        {
          role: 'user',
          parts: [{ functionResponse: { name: call.name, response: { result: 'name-only-result' } } }],
        },
      ],
      tools,
    },
    { 'x-goog-api-key': TOKEN, 'x-vm2api-session-id': sessionId },
  )
  assert.equal(completed.status, 200)
  assert.match((await completed.json()).candidates[0].content.parts[0].text, /name-only-result/)
})

test('idle and first-byte timeouts fail closed', async (t) => {
  const idleHarness = await createHarness(t)
  const idle = await postJson(idleHarness.base, '/v1/chat/completions', {
    model: 'gemini-test',
    messages: [{ role: 'user', content: 'mode=slow' }],
  })
  assert.equal(idle.status, 504)
  assert.equal((await idle.json()).error.code, 'agy_idle_timeout')

  const firstByteHarness = await createHarness(t)
  const firstByte = await postJson(firstByteHarness.base, '/v1/chat/completions', {
    model: 'gemini-test',
    messages: [{ role: 'user', content: 'mode=noinit' }],
  })
  assert.equal(firstByte.status, 504)
  assert.equal((await firstByte.json()).error.code, 'agy_first_byte_timeout')
})

test('Gemini JSON array streaming fails closed without a false closing bracket', async (t) => {
  const { base } = await createHarness(t, { AGY_IDLE_TIMEOUT_MS: '1000' })
  const response = await postJson(
    base,
    '/v1beta/models/gemini-test:streamGenerateContent',
    {
      contents: [{ role: 'user', parts: [{ text: 'mode=slow' }] }],
    },
    { 'x-goog-api-key': TOKEN },
  )
  assert.equal(response.status, 200)
  const raw = await response.text()
  assert.ok(raw.startsWith('['))
  assert.match(raw, /"partial"/)
  assert.match(raw, /"error"/)
  assert.equal(raw.endsWith(']'), false)
  assert.throws(() => JSON.parse(raw))
})

test('contradictory and denied agy result frames fail closed', async (t) => {
  const { base } = await createHarness(t)
  const contradictory = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-test',
    messages: [{ role: 'user', content: 'mode=success_error' }],
  })
  assert.equal(contradictory.status, 502)
  assert.equal((await contradictory.json()).error.code, 'agy_invalid_output')

  const denied = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-test',
    messages: [{ role: 'user', content: 'mode=denied_object' }],
  })
  assert.equal(denied.status, 502)
  assert.equal((await denied.json()).error.code, 'agy_tool_denied')
})

test('client disconnect cancels the active agy turn and the key can be recreated', async (t) => {
  const { base, forwarder } = await createHarness(t)
  const controller = new AbortController()
  const pending = fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      'content-type': 'application/json',
      'x-vm2api-session-id': 'abort-recovery',
    },
    body: JSON.stringify({ model: 'gemini-test', messages: [{ role: 'user', content: 'mode=hang' }] }),
    signal: controller.signal,
  }).catch((error) => error)
  const session = await waitFor(() => [...forwarder.pool.sessions.values()][0], 2_000)
  controller.abort()
  assert.ok((await pending) instanceof Error)
  await waitFor(() => session.dead && session.closed, 3_000)

  const recovered = await postJson(
    base,
    '/v1/chat/completions',
    { model: 'gemini-test', messages: [{ role: 'user', content: 'mode=text' }] },
    { 'x-vm2api-session-id': 'abort-recovery' },
  )
  assert.equal(recovered.status, 200)
  assert.match((await recovered.json()).choices[0].message.content, /^hello world pid=\d+$/)
  assert.notEqual([...forwarder.pool.sessions.values()][0], session)
})

test('client disconnect while queued does not lease or submit another turn', async (t) => {
  const { base, forwarder } = await createHarness(t)
  const firstController = new AbortController()
  const first = fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      'content-type': 'application/json',
      'x-vm2api-session-id': 'queued-abort',
    },
    body: JSON.stringify({ model: 'gemini-test', messages: [{ role: 'user', content: 'mode=hang' }] }),
    signal: firstController.signal,
  }).catch((error) => error)

  const session = await waitFor(() => [...forwarder.pool.sessions.values()][0], 2_000)
  await waitFor(() => session.leased && session.turnCount === 1, 2_000)

  const queuedController = new AbortController()
  const queued = fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      'content-type': 'application/json',
      'x-vm2api-session-id': 'queued-abort',
    },
    body: JSON.stringify({ model: 'gemini-test', messages: [{ role: 'user', content: 'mode=hang' }] }),
    signal: queuedController.signal,
  }).catch((error) => error)
  await new Promise((resolve) => setTimeout(resolve, 100))
  queuedController.abort()
  assert.ok((await queued) instanceof Error)
  await new Promise((resolve) => setTimeout(resolve, 150))

  assert.equal(session.turnCount, 1)
  assert.equal(session.leased, true)
  assert.equal(session.dead, false)
  assert.equal(session.agy?.alive, true)

  firstController.abort()
  assert.ok((await first) instanceof Error)
  await waitFor(() => session.dead && session.closed, 3_000)
})

test('a destroyed response still cancels the active agy turn', async (t) => {
  // The turn fails on its own idle timeout while the disconnect grace is still
  // waiting; that failed transcript must be retired, not kept warm.
  const { base, forwarder } = await createHarness(t, {
    AGY_IDLE_TIMEOUT_MS: '1000',
    AGY_FIRST_BYTE_TIMEOUT_MS: '1000',
    AGY_DISCONNECT_GRACE_MS: '3000',
  })
  const url = new URL(base)
  const client = http.request(
    {
      hostname: url.hostname,
      port: url.port,
      path: '/v1/chat/completions',
      method: 'POST',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
        connection: 'close',
        'x-vm2api-session-id': 'destroyed-response',
      },
    },
    () => {},
  )
  client.once('error', () => {})
  client.end(JSON.stringify({ model: 'gemini-test', stream: true, messages: [{ role: 'user', content: 'mode=hang' }] }))
  const session = await waitFor(() => [...forwarder.pool.sessions.values()][0], 2_000)
  // Success headers are now deferred until the first output, so this test
  // cannot wait for a response chunk: wait for the agy turn itself, then drop
  // the socket. The request body was fully consumed by now, so req 'aborted'
  // is not guaranteed; the server must use the response close/destroyed path.
  await waitFor(() => session.state === 'running' && Boolean(session.inflight), 2_000)
  client.destroy()
  await waitFor(() => session.dead && session.closed, 6_000)
})

test('key model permission and empty or failed catalogs fail closed independently', async (t) => {
  const empty = await createHarness(
    t,
    {},
    {
      modelCatalog: { list: async () => [] },
      authorizeModel: async (model) => model === 'gemini-test',
    },
  )

  const denied = await postJson(empty.base, '/v1/chat/completions', {
    model: 'gemini-test-two',
    messages: [{ role: 'user', content: 'hello mode=text' }],
  })
  assert.equal(denied.status, 400)
  assert.equal((await denied.json()).error.code, 'api_key_model_not_allowed')

  const emptyCatalog = await postJson(empty.base, '/v1/chat/completions', {
    model: 'gemini-test',
    messages: [{ role: 'user', content: 'hello mode=text' }],
  })
  assert.equal(emptyCatalog.status, 503)
  assert.equal((await emptyCatalog.json()).error.code, 'agy_model_catalog_empty')

  const listed = await getJson(empty.base, '/v1/models')
  assert.equal(listed.status, 200)
  assert.deepEqual((await listed.json()).data, [])

  const failed = await createHarness(
    t,
    {},
    {
      modelCatalog: {
        list: async () => {
          throw new Error('catalog offline')
        },
      },
      authorizeModel: async () => true,
    },
  )
  const unavailable = await postJson(failed.base, '/v1/chat/completions', {
    model: 'gemini-test',
    messages: [{ role: 'user', content: 'hello mode=text' }],
  })
  assert.equal(unavailable.status, 503)
  assert.equal((await unavailable.json()).error.code, 'agy_model_catalog_unavailable')
})

test('a dead agy process is evicted instead of reused', async (t) => {
  const { base, forwarder } = await createHarness(t)
  const headers = { 'x-vm2api-session-id': 'dead-process-recovery' }
  const failed = await postJson(
    base,
    '/v1/chat/completions',
    {
      model: 'gemini-test',
      messages: [{ role: 'user', content: 'mode=exit' }],
    },
    headers,
  )
  assert.equal(failed.status, 502)
  assert.match((await failed.json()).error.message, /agy exited/)

  const recovered = await postJson(
    base,
    '/v1/chat/completions',
    {
      model: 'gemini-test',
      messages: [{ role: 'user', content: 'mode=text' }],
    },
    headers,
  )
  assert.equal(recovered.status, 200)
  assert.match((await recovered.json()).choices[0].message.content, /^hello world pid=\d+$/)
  assert.equal(forwarder.pool.size, 1)
})

test('malformed agy output fails closed and does not poison the next process', async (t) => {
  const { base, forwarder } = await createHarness(t)
  const headers = { 'x-vm2api-session-id': 'malformed-recovery' }
  const malformed = await postJson(
    base,
    '/v1/chat/completions',
    {
      model: 'gemini-test',
      messages: [{ role: 'user', content: 'mode=malformed' }],
    },
    headers,
  )
  assert.equal(malformed.status, 502)
  assert.equal((await malformed.json()).error.code, 'agy_invalid_json')

  const recovered = await postJson(
    base,
    '/v1/chat/completions',
    {
      model: 'gemini-test',
      messages: [{ role: 'user', content: 'mode=text' }],
    },
    headers,
  )
  assert.equal(recovered.status, 200)
  assert.equal(forwarder.pool.size, 1)
})

test('a failed agy result retires the process before the client retries', async (t) => {
  const { base, forwarder } = await createHarness(t, { AGY_PROCESS_MODE: 'resident' })
  const headers = { 'x-vm2api-session-id': 'failed-turn-retirement' }
  const failed = await postJson(
    base,
    '/v1/chat/completions',
    {
      model: 'gemini-test',
      messages: [{ role: 'user', content: 'mode=status_error' }],
    },
    headers,
  )
  assert.equal(failed.status, 502)
  assert.equal((await failed.json()).error.code, 'agy_result_error')
  assert.equal(forwarder.pool.size, 0)

  const recovered = await postJson(
    base,
    '/v1/chat/completions',
    {
      model: 'gemini-test',
      messages: [{ role: 'user', content: 'hello mode=text' }],
    },
    headers,
  )
  assert.equal(recovered.status, 200)
  assert.equal(forwarder.pool.size, 1)
})

test('session policy honors rebuild, passthrough, and the forwarder session header', () => {
  const config = {
    sessionPolicy: 'rebuild',
    routing: {},
  }
  const body = { model: 'gemini-test', messages: [{ role: 'user', content: 'stable' }] }
  const one = resolveSessionKey({ config, body, headers: {}, model: 'gemini-test', tokenId: 'key' })
  const two = resolveSessionKey({ config, body, headers: {}, model: 'gemini-test', tokenId: 'key' })
  assert.equal(one.sessionId, two.sessionId)

  const passthrough = resolveSessionKey({
    config: { ...config, sessionPolicy: 'passthrough' },
    body,
    headers: { 'x-vm2api-session-id': 'caller-session' },
    model: 'gemini-test',
    tokenId: 'key',
  })
  assert.equal(passthrough.sessionId, 'caller-session')
  assert.notEqual(passthrough.key, one.key)

  const sameSessionOtherToken = resolveSessionKey({
    config: { ...config, sessionPolicy: 'passthrough' },
    body,
    headers: { 'x-vm2api-session-id': 'caller-session' },
    model: 'gemini-test',
    tokenId: 'other-key',
  })
  assert.equal(sameSessionOtherToken.sessionId, passthrough.sessionId)
  assert.notEqual(sameSessionOtherToken.key, passthrough.key)

  const rebuiltOne = { 'x-vm2api-session-id': 'gateway-session' }
  const rebuilt = resolveSessionKey({ config, body, headers: rebuiltOne, model: 'gemini-test', tokenId: 'key' })
  const rebuiltOtherToken = resolveSessionKey({
    config,
    body,
    headers: rebuiltOne,
    model: 'gemini-test',
    tokenId: 'other-key',
  })
  assert.equal(rebuilt.sessionId, rebuiltOtherToken.sessionId)
  assert.notEqual(rebuilt.key, rebuiltOtherToken.key)

  const unicode = resolveSessionKey({
    config: { ...config, sessionPolicy: 'passthrough' },
    body,
    headers: { 'x-vm2api-session-id': '会话-emoji-🙂' },
    model: 'gemini-test',
    tokenId: 'key',
  })
  assert.match(unicode.sessionId, /^[A-Za-z0-9._:-]+$/)
  assert.notEqual(unicode.sessionId, '会话-emoji-🙂')
})

test('AGY_SESSION_IDENTITY=full hashes the whole transcript, not only the first question', () => {
  const config = { sessionPolicy: 'rebuild', routing: {}, sessionIdentity: 'full' }
  const first = {
    model: 'gemini-test',
    messages: [
      { role: 'user', content: 'same opening' },
      { role: 'assistant', content: 'answer one' },
      { role: 'user', content: 'conversation A' },
    ],
  }
  const second = {
    model: 'gemini-test',
    messages: [
      { role: 'user', content: 'same opening' },
      { role: 'assistant', content: 'answer two' },
      { role: 'user', content: 'conversation B' },
    ],
  }
  const a = resolveSessionKey({ config, body: first, headers: {}, model: 'gemini-test', tokenId: 'key' })
  const b = resolveSessionKey({ config, body: second, headers: {}, model: 'gemini-test', tokenId: 'key' })
  const aAgain = resolveSessionKey({ config, body: first, headers: {}, model: 'gemini-test', tokenId: 'key' })
  assert.notEqual(a.sessionId, b.sessionId)
  assert.equal(a.sessionId, aAgain.sessionId)
})

test('standard agy Conversation ID anchors resident sessions across history growth', () => {
  const config = { sessionPolicy: 'rebuild', routing: {} }
  const idA = '4e05da92-eb78-460e-8d7f-cbf5ba87cfb5'
  const idB = 'f1b92aeb-7f14-4b58-8c2c-38ec56c782f3'
  const first = { role: 'user', parts: [{ text: 'same opening question' }] }
  const instruction = (id, artifactId = id) => ({
    parts: [
      {
        text: [
          '<user_information>',
          `Conversation ID: ${id}`,
          `Artifact Directory Path: /tmp/agy/.gemini/antigravity-cli/brain/${artifactId}`,
          '</user_information>',
        ].join('\n'),
      },
    ],
  })
  const bodyA1 = { contents: [first], systemInstruction: instruction(idA) }
  const bodyA2 = {
    contents: [first, { role: 'model', parts: [{ text: 'answer' }] }, { role: 'user', parts: [{ text: 'follow up' }] }],
    systemInstruction: instruction(idA),
  }
  const bodyB1 = { contents: [first], systemInstruction: instruction(idB) }

  const a1 = resolveSessionKey({ config, body: bodyA1, headers: {}, model: 'gemini-test', tokenId: 'key' })
  const a2 = resolveSessionKey({ config, body: bodyA2, headers: {}, model: 'gemini-test', tokenId: 'key' })
  const b1 = resolveSessionKey({ config, body: bodyB1, headers: {}, model: 'gemini-test', tokenId: 'key' })
  assert.equal(a1.caller, idA)
  assert.equal(a2.caller, idA)
  assert.equal(a1.sessionId, a2.sessionId)
  assert.notEqual(a1.sessionId, b1.sessionId)

  const spoofed = resolveSessionKey({
    config,
    body: { contents: [first], systemInstruction: instruction(idA, idB) },
    headers: {},
    model: 'gemini-test',
    tokenId: 'key',
  })
  assert.equal(spoofed.caller, '')

  const explicit = resolveSessionKey({
    config: { ...config, sessionPolicy: 'passthrough' },
    body: bodyA1,
    headers: { 'x-session-id': 'explicit-caller-session' },
    model: 'gemini-test',
    tokenId: 'key',
  })
  assert.equal(explicit.sessionId, 'explicit-caller-session')
})

test('sticky settings control caller keys, TTL, rebuild mode, and stateless reuse', () => {
  const routing = {
    sticky: {
      enabled: true,
      header_keys: ['x-team-session'],
      body_keys: ['conversationId'],
      session_ttl_seconds: 45,
      outbound_session: 'passthrough',
    },
  }
  const config = { sessionPolicy: 'inherit', routing }
  const body = { model: 'gemini-test', messages: [{ role: 'user', content: 'hello' }] }
  const byHeader = resolveSessionKey({
    config,
    body,
    headers: { 'x-team-session': 'team-a' },
    model: 'gemini-test',
    tokenId: 'key',
  })
  const byBody = resolveSessionKey({
    config,
    body: { ...body, conversationId: 'body-a' },
    headers: {},
    model: 'gemini-test',
    tokenId: 'key',
  })
  assert.equal(byHeader.sessionId, 'team-a')
  assert.equal(byBody.sessionId, 'body-a')
  assert.equal(byHeader.ttlMs, 45_000)

  const disabled = { sessionPolicy: 'inherit', routing: { sticky: { enabled: false } } }
  const one = resolveSessionKey({ config: disabled, body, headers: {}, model: 'gemini-test', tokenId: 'key' })
  const two = resolveSessionKey({ config: disabled, body, headers: {}, model: 'gemini-test', tokenId: 'key' })
  assert.notEqual(one.sessionId, two.sessionId)

  const continued = resolveSessionKey({
    config: disabled,
    body,
    headers: { 'x-vm2api-session-id': 'tool-continuation' },
    model: 'gemini-test',
    tokenId: 'key',
  })
  assert.equal(continued.sessionId, 'tool-continuation')
})

test('inherit reloads AGY_ROUTING_FILE without restarting the forwarder', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agyf-routing-'))
  const routingFile = path.join(directory, 'routing.json')
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))

  fs.writeFileSync(routingFile, JSON.stringify({ sticky: { outbound_session: 'rebuild' } }))
  const config = {
    sessionPolicy: 'inherit',
    routing: { sticky: { outbound_session: 'rebuild' } },
    routingFile,
  }
  const body = { model: 'gemini-test', conversation_id: 'caller-session' }
  const rebuilt = resolveSessionKey({ config, body, headers: {}, model: 'gemini-test', tokenId: 'key' })
  assert.notEqual(rebuilt.sessionId, 'caller-session')

  fs.writeFileSync(routingFile, JSON.stringify({ sticky: { outbound_session: 'passthrough' } }))
  const passedThrough = resolveSessionKey({
    config,
    body,
    headers: {},
    model: 'gemini-test',
    tokenId: 'key',
  })
  assert.equal(passedThrough.mode, 'passthrough')
  assert.equal(passedThrough.sessionId, 'caller-session')
})

test('health and model discovery never invent model IDs', async (t) => {
  const { base } = await createHarness(t, { AGY_MODELS: '' })
  const models = await getJson(base, '/v1/models')
  assert.deepEqual((await models.json()).data, [])
})

test('agy child environment keeps login and proxy settings but drops gateway secrets', () => {
  const env = childEnvironment({
    PATH: '/usr/bin',
    HOME: '/home/tester',
    HTTPS_PROXY: 'http://127.0.0.1:1080',
    AGY_FORWARD_TOKEN: 'gateway-secret',
    AGY_BRIDGE_SOCKET: '/tmp/bridge.sock',
    AGY_BRIDGE_TOKEN: 'bridge-secret',
    AGY_BRIDGE_SESSION: 'session-hash',
    VM2API_ADMIN_PASSWORD: 'admin-secret',
    KIN_DB_SECRET: 'db-secret',
    DATABASE_URL: 'postgresql://user:pass@example/db',
    AWS_SECRET_ACCESS_KEY: 'cloud-secret',
    OPENAI_API_KEY: 'provider-secret',
    NODE_EXTRA_CA_CERTS: '/etc/ssl/private-ca.pem',
  })
  assert.equal(env.PATH, '/usr/bin')
  assert.equal(env.HOME, '/home/tester')
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:1080')
  assert.equal(env.NODE_EXTRA_CA_CERTS, '/etc/ssl/private-ca.pem')
  for (const key of ['AGY_FORWARD_TOKEN', 'AGY_BRIDGE_SOCKET', 'AGY_BRIDGE_TOKEN', 'AGY_BRIDGE_SESSION']) {
    assert.equal(Object.hasOwn(env, key), false, `${key} must not reach the agy child`)
  }
  for (const key of [
    'VM2API_ADMIN_PASSWORD',
    'KIN_DB_SECRET',
    'DATABASE_URL',
    'AWS_SECRET_ACCESS_KEY',
    'OPENAI_API_KEY',
  ]) {
    assert.equal(Object.hasOwn(env, key), false, `${key} must not reach the agy child`)
  }
})

test('startup cleanup reaps dead-owner agy groups without touching a live owner', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agyf-orphan-'))
  const children = []
  t.after(() => {
    for (const child of children) {
      if (child.exitCode == null && child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {}
      }
    }
    fs.rmSync(directory, { recursive: true, force: true })
  })

  const exitedOwner = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  const ownerPid = exitedOwner.pid
  await new Promise((resolve, reject) => {
    exitedOwner.once('exit', resolve)
    exitedOwner.once('error', reject)
  })

  const orphan = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
  })
  children.push(orphan)
  await new Promise((resolve, reject) => {
    orphan.once('spawn', resolve)
    orphan.once('error', reject)
  })
  const orphanDir = path.join(directory, `a-${ownerPid}-orphan`)
  fs.mkdirSync(orphanDir)
  assert.equal(recordAgyProcessIdentity(orphanDir, orphan.pid), true)

  const live = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
  })
  children.push(live)
  await new Promise((resolve, reject) => {
    live.once('spawn', resolve)
    live.once('error', reject)
  })
  const liveDir = path.join(directory, `a-${process.pid}-live`)
  fs.mkdirSync(liveDir)
  assert.equal(recordAgyProcessIdentity(liveDir, live.pid), true)

  const result = await reapOrphanedAgySessions(directory, { graceMs: 100 })
  assert.deepEqual(result, { scanned: 1, killed: 1, removed: 1 })
  assert.equal(fs.existsSync(orphanDir), false)
  assert.throws(
    () => process.kill(-orphan.pid, 0),
    (error) => error.code === 'ESRCH',
  )
  assert.equal(fs.existsSync(liveDir), true)
  assert.doesNotThrow(() => process.kill(-live.pid, 0))
})

test('startup cleanup never signals a reused PID with a mismatched start time', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agyf-pid-reuse-'))
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
  })
  t.after(() => {
    if (unrelated.exitCode == null && unrelated.pid) {
      try {
        process.kill(-unrelated.pid, 'SIGKILL')
      } catch {}
    }
    fs.rmSync(directory, { recursive: true, force: true })
  })
  await new Promise((resolve, reject) => {
    unrelated.once('spawn', resolve)
    unrelated.once('error', reject)
  })

  const runtimeDir = path.join(directory, 'a-999999-pid-reuse')
  fs.mkdirSync(runtimeDir)
  assert.equal(recordAgyProcessIdentity(runtimeDir, unrelated.pid), true)
  const identityFile = path.join(runtimeDir, 'agy-process.json')
  const identity = JSON.parse(fs.readFileSync(identityFile, 'utf8'))
  identity.start_ticks += 1
  fs.writeFileSync(identityFile, `${JSON.stringify(identity)}\n`)

  const result = await reapOrphanedAgySessions(directory, { graceMs: 100 })
  assert.deepEqual(result, { scanned: 1, killed: 0, removed: 1 })
  assert.equal(fs.existsSync(runtimeDir), false)
  assert.doesNotThrow(() => process.kill(-unrelated.pid, 0))
})

test('startup cleanup rechecks identity before escalating to SIGKILL', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agyf-sigkill-recheck-'))
  const stubborn = spawn(
    process.execPath,
    ['-e', "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"],
    { detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
  )
  t.after(() => {
    if (stubborn.exitCode == null && stubborn.pid) {
      try {
        process.kill(-stubborn.pid, 'SIGKILL')
      } catch {}
    }
    fs.rmSync(directory, { recursive: true, force: true })
  })
  await new Promise((resolve, reject) => {
    stubborn.stdout.once('data', resolve)
    stubborn.once('error', reject)
  })

  const runtimeDir = path.join(directory, 'a-999999-sigkill-recheck')
  fs.mkdirSync(runtimeDir)
  assert.equal(recordAgyProcessIdentity(runtimeDir, stubborn.pid), true)
  const procStatPath = `/proc/${stubborn.pid}/stat`
  const originalReadFileSync = fs.readFileSync
  const originalStat = originalReadFileSync.call(fs, procStatPath, 'utf8')
  const end = originalStat.lastIndexOf(')')
  const fields = originalStat.slice(end + 2).split(/\s+/)
  fields[19] = String(Number(fields[19]) + 1)
  const reusedStat = `${originalStat.slice(0, end + 2)}${fields.join(' ')}`
  let simulatePidReuse = false
  // Tests in this file run sequentially; the patch remains scoped to this PID.
  t.after(() => {
    fs.readFileSync = originalReadFileSync
  })
  fs.readFileSync = function (file, ...args) {
    if (simulatePidReuse && String(file) === procStatPath) return reusedStat
    return originalReadFileSync.call(this, file, ...args)
  }

  const reap = reapOrphanedAgySessions(directory, { graceMs: 100 })
  setTimeout(() => {
    simulatePidReuse = true
  }, 25)

  const result = await reap
  assert.deepEqual(result, { scanned: 1, killed: 0, removed: 0 })
  assert.equal(fs.existsSync(runtimeDir), true)
  assert.doesNotThrow(() => process.kill(-stubborn.pid, 0))
})

test('closing the session pool while a session is starting rejects with pool_closed', async (t) => {
  const originalStart = Session.prototype.start
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  Session.prototype.start = async function startBehindGate() {
    await gate
    return this
  }
  t.after(() => {
    Session.prototype.start = originalStart
  })
  const config = loadConfig({
    AGY_FORWARD_TOKEN: TOKEN,
    AGY_MODELS: 'gemini-test',
  })
  const pool = new SessionPool({
    config,
    shimPath: 'unused-in-this-test',
    logger: () => {},
  })

  const pending = pool.acquire({ key: 'close-race', model: 'gemini-test' })
  const rejected = assert.rejects(pending, (error) => error.code === 'pool_closed')
  await new Promise((resolve) => setTimeout(resolve, 20))
  const closing = pool.close()
  release()
  await closing
  await rejected
  assert.equal(pool.size, 0)
  assert.equal(pool.creating.size, 0)
})

test('dropAll kills live sessions without closing the pool', async (t) => {
  const config = loadConfig({
    AGY_FORWARD_TOKEN: TOKEN,
    AGY_MODELS: 'gemini-test',
  })
  const pool = new SessionPool({
    config,
    shimPath: 'unused-in-this-test',
    logger: () => {},
  })
  t.after(() => pool.close())
  const closedKeys = []
  pool.sessions.set('idle', {
    key: 'idle',
    state: 'idle',
    leased: false,
    close: async () => closedKeys.push('idle'),
  })
  pool.sessions.set('parked', {
    key: 'parked',
    state: 'awaiting_tools',
    leased: true,
    close: async () => closedKeys.push('parked'),
  })

  await pool.dropAll()
  assert.deepEqual(closedKeys.sort(), ['idle', 'parked'])
  assert.equal(pool.size, 0)
  assert.equal(pool.closed, false, 'dropAll must keep the pool usable')

  await pool.dropAll()
  assert.deepEqual(closedKeys.sort(), ['idle', 'parked'])
})

test('dropAll prevents a session that was starting from surviving the epoch switch', async (t) => {
  const originalStart = Session.prototype.start
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  Session.prototype.start = async function startBehindGate() {
    await gate
    return this
  }
  t.after(() => {
    Session.prototype.start = originalStart
  })
  const config = loadConfig({
    AGY_FORWARD_TOKEN: TOKEN,
    AGY_MODELS: 'gemini-test',
  })
  const pool = new SessionPool({
    config,
    shimPath: 'unused-in-this-test',
    logger: () => {},
  })
  t.after(() => pool.close())

  const pending = pool.create('drop-race', 'gemini-test')
  await new Promise((resolve) => setTimeout(resolve, 20))
  const dropping = pool.dropAll()
  release()
  await assert.rejects(pending, (error) => error.code === 'session_dropped')
  await dropping
  assert.equal(pool.size, 0)
})

test('a create waits for an in-flight drop before registering a task', async (t) => {
  const originalStart = Session.prototype.start
  Session.prototype.start = async function startWithoutProcess() {
    return this
  }
  t.after(() => {
    Session.prototype.start = originalStart
  })
  const config = loadConfig({
    AGY_FORWARD_TOKEN: TOKEN,
    AGY_MODELS: 'gemini-test',
  })
  const pool = new SessionPool({
    config,
    shimPath: 'unused-in-this-test',
    logger: () => {},
  })
  t.after(() => pool.close())

  let release
  pool.dropBarrier = new Promise((resolve) => {
    release = resolve
  })
  const pending = pool.create('barrier-race', 'gemini-test')
  await Promise.resolve()
  assert.equal(pool.creating.size, 0, 'create must not register before the drop barrier clears')
  release()
  await pending
  assert.equal(pool.size, 1)
})

test('resident sessions survive until their idle TTL expires', async (t) => {
  const config = loadConfig({
    AGY_FORWARD_TOKEN: TOKEN,
    AGY_MODELS: 'gemini-test',
    AGY_PROCESS_MODE: 'resident',
    AGY_SESSION_TTL_MS: '60000',
  })
  const pool = new SessionPool({
    config,
    shimPath: 'unused-in-this-test',
    logger: () => {},
  })
  t.after(() => pool.close())
  const closed = []
  const session = {
    key: 'warm',
    state: 'idle',
    leased: false,
    closed: false,
    dead: false,
    agy: { alive: true },
    lastUsed: Date.now(),
    close: async () => closed.push('warm'),
  }
  pool.sessions.set(session.key, session)

  pool.reap()
  assert.equal(pool.sessions.has('warm'), true)
  assert.deepEqual(closed, [])

  session.lastUsed = Date.now() - 60_001
  pool.reap()
  assert.equal(pool.sessions.has('warm'), false)
  assert.deepEqual(closed, ['warm'])
})

test('eviction charges the key holding the most resident sessions first', async (t) => {
  const config = loadConfig({
    AGY_FORWARD_TOKEN: TOKEN,
    AGY_MODELS: 'gemini-test',
    AGY_MAX_SESSIONS: '3',
    AGY_MAX_SESSIONS_PER_KEY: '2',
  })
  const pool = new SessionPool({ config, shimPath: 'unused-in-this-test', logger: () => {} })
  t.after(() => pool.close())
  const closed = []
  const fake = (key, tenant, lastUsed) => ({
    key,
    tenant,
    state: 'idle',
    leased: false,
    closed: false,
    dead: false,
    agy: { alive: true },
    lastUsed,
    close: async () => closed.push(key),
  })
  pool.sessions.set('a1', fake('a1', 'key-a', 1_000))
  pool.sessions.set('a2', fake('a2', 'key-a', 2_000))
  pool.sessions.set('b1', fake('b1', 'key-b', 3_000))
  assert.equal(pool.countSessions('key-a'), 2)

  assert.equal(pool.evictOldest(), true)
  assert.deepEqual(closed, ['a1'], 'the older extra session of the busiest key goes first')
  assert.equal(pool.sessions.has('b1'), true)

  assert.equal(pool.evictOldest({ tenant: 'key-a' }), true)
  assert.deepEqual(closed, ['a1', 'a2'])
  assert.equal(pool.sessions.has('a2'), false)
  assert.equal(pool.evictOldest({ tenant: 'key-c' }), false)
})

test('runtime config changes reach live sessions without a restart', async (t) => {
  const config = loadConfig({
    AGY_FORWARD_TOKEN: TOKEN,
    AGY_MODELS: 'gemini-test',
    AGY_MAX_SESSIONS: '3',
    AGY_SESSION_TTL_MS: '60000',
  })
  const pool = new SessionPool({ config, shimPath: 'unused-in-this-test', logger: () => {} })
  t.after(() => pool.close())
  const closed = []
  const session = {
    key: 'warm',
    tenant: 'key-a',
    state: 'idle',
    leased: false,
    closed: false,
    dead: false,
    config,
    agy: { alive: true },
    lastUsed: Date.now(),
    close: async () => closed.push('warm'),
  }
  pool.sessions.set('warm', session)

  const next = Object.freeze({ ...config, maxSessions: 1, maxSessionsPerKey: 1, sessionTtlMs: 300_000 })
  pool.replaceConfig(next)
  assert.equal(session.config, next, 'live child processes must read the applied config')

  const extra = { ...session, key: 'extra', close: async () => closed.push('extra') }
  pool.sessions.set('extra', extra)
  pool.trim()
  assert.equal(pool.sessions.size, 1)
  assert.deepEqual(closed, ['warm'])
})

async function waitFor(read, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = read()
    if (value) return value
    if (Date.now() >= deadline) throw new Error('condition was not met before the deadline')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

test('a turn emits phase timings for the AGY latency accounting', async (t) => {
  const lines = []
  const { base } = await createHarness(
    t,
    {},
    {
      logger: (message, detail) => {
        if (message === 'agy turn timing') lines.push(detail)
      },
    },
  )
  const first = await postJson(base, '/v1/chat/completions', {
    model: 'gemini-test',
    messages: [{ role: 'user', content: 'hi' }],
  })
  assert.equal(first.status, 200)
  assert.equal(lines.length, 1)
  const timing = lines[0]
  assert.equal(timing.reused, false)
  assert.equal(typeof timing.total_ms, 'number')
  assert.equal(typeof timing.spawn_ms, 'number')
  assert.equal(typeof timing.queue_ms, 'number')
  assert.equal(timing.status, 'ok')
  assert.equal(timing.stage, 'settled')
})

test('the bridge guide is injected once per tool set and survives warm turns', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agyf-guide-'))
  const promptFile = path.join(directory, 'prompts.jsonl')
  const previous = process.env.FAKE_AGY_PROMPT_FILE
  process.env.FAKE_AGY_PROMPT_FILE = promptFile
  t.after(() => {
    if (previous === undefined) delete process.env.FAKE_AGY_PROMPT_FILE
    else process.env.FAKE_AGY_PROMPT_FILE = previous
    fs.rmSync(directory, { recursive: true, force: true })
  })
  const { base } = await createHarness(t)
  const headers = { 'x-vm2api-session-id': 'tool-guide' }
  const declared = [tool('lookup')]
  const messages = [{ role: 'user', content: 'hello mode=text' }]
  const first = await (
    await postJson(base, '/v1/chat/completions', { model: 'gemini-test', messages, tools: declared }, headers)
  ).json()
  const second = await (
    await postJson(
      base,
      '/v1/chat/completions',
      {
        model: 'gemini-test',
        messages: [
          ...messages,
          { role: 'assistant', content: first.choices[0].message.content },
          { role: 'user', content: 'second mode=text' },
        ],
        tools: declared,
      },
      headers,
    )
  ).json()
  assert.equal(second.choices[0].message.content.includes('hello'), true)
  const expanded = await (
    await postJson(
      base,
      '/v1/chat/completions',
      {
        model: 'gemini-test',
        messages: [
          ...messages,
          { role: 'assistant', content: first.choices[0].message.content },
          { role: 'user', content: 'second mode=text' },
          { role: 'assistant', content: second.choices[0].message.content },
          { role: 'user', content: 'third mode=text' },
        ],
        tools: [...declared, tool('other')],
      },
      headers,
    )
  ).json()
  assert.equal(expanded.choices[0].message.content.includes('hello'), true)

  const prompts = fs
    .readFileSync(promptFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line).prompt)
  assert.equal(prompts.length, 3)
  assert.match(prompts[0], /call_mcp_tool/)
  assert.match(prompts[0], /- lookup\(value\)/)
  assert.equal(prompts[1].includes('call_mcp_tool'), false)
  assert.match(prompts[2], /- other\(value\)/)
})
