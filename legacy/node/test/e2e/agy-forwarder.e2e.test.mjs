/**
 * Embedded AGY channel: a `gemini_channel=agy` key must be answered by the
 * in-process forwarder and the official `agy` process, never by the CRAG
 * scheduler. The `agy` here is a fixture that speaks the real stream-json and
 * MCP bridge protocol, so the tool loop below is the production code path.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { startGateway } from '../harness.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FAKE_AGY = path.join(HERE, '../../../../test/fixtures/fake-agy-gateway.mjs')
const MODEL = 'gemini-4-hydrogen-low'
const CONVERSATION_ID = 'f1b92aeb-7f14-4b58-8c2c-38ec56c782f3'

async function panel(gw, method, p, body) {
  const res = await fetch(gw.baseUrl + p, {
    method,
    headers: {
      authorization: `Bearer ${gw.apiKey}`,
      'content-type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: res.status, json, text, headers: res.headers }
}

async function createKey(gw, extra) {
  const res = await panel(gw, 'POST', '/api/panel/api-keys', {
    name: `e2e-${extra.gemini_channel}`,
    group_type: 'gemini',
    max_concurrency: 1,
    rpm: 30,
    ...extra,
  })
  assert.equal(res.status, 201, res.text)
  assert.ok(res.json?.item?.key, res.text)
  return res.json.item
}

async function inference(gw, key, method, p, body, extraHeaders = {}) {
  const res = await fetch(gw.baseUrl + p, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
      ...extraHeaders,
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: res.status, json, text, headers: res.headers }
}

function readCalls(logFile) {
  try {
    return fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean)
  } catch {
    return []
  }
}

async function waitForUsageRows(pgUrl, apiKeyId, sessionId, urlPath, count) {
  const client = new pg.Client({ connectionString: pgUrl })
  await client.connect()
  try {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const { rows } = await client.query(
        `SELECT session_id, outbound_session_id, model, path, via, request_id, status
           FROM usage_logs
          WHERE api_key_id = $1 AND session_id = $2 AND path = $3
          ORDER BY created_at DESC, id DESC
          LIMIT $4`,
        [apiKeyId, sessionId, urlPath, count],
      )
      if (rows.length === count) return rows
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    return []
  } finally {
    await client.end().catch(() => {})
  }
}

async function waitForUsageLogRows(pgUrl, apiKeyId, whereSql, params, count) {
  const client = new pg.Client({ connectionString: pgUrl })
  await client.connect()
  try {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const { rows } = await client.query(
        `SELECT path, protocol, stream, has_tools, via
           FROM usage_logs
          WHERE api_key_id = $1 AND ${whereSql}
          ORDER BY created_at DESC, id DESC
          LIMIT $${params.length + 2}`,
        [apiKeyId, ...params, count],
      )
      if (rows.length === count) return rows
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    return []
  } finally {
    await client.end().catch(() => {})
  }
}

test('embedded AGY channel serves Gemini through agy and never falls back to CRAG', async (t) => {
  const agyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-e2e-home-'))
  const callLog = path.join(agyHome, 'agy-calls.log')
  const gw = await startGateway({
    env: {
      AGY_BIN: FAKE_AGY,
      AGY_HOME: agyHome,
      AGY_MODELS: `${MODEL},claude-sonnet-4-5`,
      AGY_MODEL: MODEL,
      AGY_TURN_TIMEOUT_MS: '60000',
      AGY_FIRST_BYTE_TIMEOUT_MS: '30000',
      AGY_IDLE_TIMEOUT_MS: '30000',
      AGY_TOOL_TIMEOUT_MS: '30000',
      FAKE_AGY_LOG: callLog,
      FAKE_AGY_CONVERSATION_ID: CONVERSATION_ID,
    },
  })
  t.after(async () => {
    await gw.stop().catch(() => {})
    fs.rmSync(agyHome, { recursive: true, force: true })
  })

  // Panel account status comes from the same agy home the forwarder uses.
  const status = await panel(gw, 'GET', '/api/panel/agy/status')
  assert.equal(status.status, 200, status.text)
  assert.equal(status.json.data.signedIn, true)
  assert.equal(status.json.data.email, 'e2e@example.com')
  assert.deepEqual(status.json.data.models, [MODEL])
  assert.equal(status.json.data.install.installed, true)
  assert.equal(status.json.data.install.source, 'configured')
  assert.equal(status.json.data.install.binary, FAKE_AGY)
  assert.doesNotMatch(status.text, /access_token|refresh_token|authorization_code/)

  const key = await createKey(gw, { gemini_channel: 'agy', allowed_models: [MODEL] })
  assert.equal(key.gemini_channel, 'agy')
  const plain = key.key

  // A key allow-list intersects with the Gemini-only agy catalog.
  const models = await inference(gw, plain, 'GET', '/v1/models')
  assert.equal(models.status, 200, models.text)
  const ids = (models.json?.data || []).map((entry) => entry.id)
  assert.ok(ids.includes(MODEL), models.text)
  assert.ok(!ids.some((id) => id.includes('claude')), models.text)

  // OpenAI chat completions go through agy.
  const chat = await inference(gw, plain, 'POST', '/v1/chat/completions', {
    model: MODEL,
    messages: [{ role: 'user', content: 'Reply with OK' }],
  })
  assert.equal(chat.status, 200, chat.text)
  assert.match(chat.json.choices[0].message.content, /hello world/)
  assert.ok(Number.isFinite(chat.json.usage?.total_tokens))

  const chatStream = await inference(gw, plain, 'POST', '/v1/chat/completions', {
    model: MODEL,
    stream: true,
    messages: [{ role: 'user', content: 'Reply with streamed text' }],
  })
  assert.equal(chatStream.status, 200, chatStream.text)
  assert.match(chatStream.text, /"content":"hello"/)
  assert.match(chatStream.text, /"content":" world"/)

  // A model the key may not use fails closed on the key's own permission
  // check, even though the catalog hook already filtered other models out.
  // The concurrency slot is released: the next request still succeeds.
  const denied = await inference(gw, plain, 'POST', '/v1/chat/completions', {
    model: 'claude-sonnet-4-5',
    messages: [{ role: 'user', content: 'nope' }],
  })
  assert.equal(denied.status, 400, denied.text)
  assert.equal(denied.json?.error?.code, 'api_key_model_not_allowed', denied.text)
  const afterDenied = await inference(gw, plain, 'POST', '/v1/chat/completions', {
    model: MODEL,
    messages: [{ role: 'user', content: 'still alive' }],
  })
  assert.equal(afterDenied.status, 200, afterDenied.text)

  // Gemini generateContent and streaming.
  const gen = await inference(gw, plain, 'POST', `/v1beta/models/${MODEL}:generateContent`, {
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
  })
  assert.equal(gen.status, 200, gen.text)
  assert.match(JSON.stringify(gen.json.candidates), /hello/)

  const stream = await inference(gw, plain, 'POST', `/v1beta/models/${MODEL}:streamGenerateContent?alt=sse`, {
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
  })
  assert.equal(stream.status, 200, stream.text)
  assert.match(stream.text, /hello/)

  // A Gemini key never crosses into another protocol family: depending on
  // which guard runs first it is a group mismatch or an unsupported-channel
  // answer, but it is never handed to the Anthropic/CRAG path.
  const unsupported = await inference(gw, plain, 'POST', '/v1/messages', { model: MODEL })
  assert.ok([403, 501].includes(unsupported.status), unsupported.text)
  assert.ok(
    ['key_group_mismatch', 'agy_protocol_unsupported'].includes(unsupported.json?.error?.code),
    unsupported.text,
  )
  // Gemini verbs the channel does not implement are rejected by the key's
  // protocol scope or the router; either way they never reach CRAG.
  const unknownVerb = await inference(gw, plain, 'POST', `/v1beta/models/${MODEL}:countTokens`, {
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
  })
  assert.ok([403, 404, 501].includes(unknownVerb.status), unknownVerb.text)
  assert.notEqual(unknownVerb.status, 200, unknownVerb.text)

  // Downstream tool call round-trips through the private MCP bridge.
  const declaredTools = [
    {
      type: 'function',
      function: {
        name: 'lookup',
        description: 'look something up',
        parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
      },
    },
  ]
  const toolTurn = await inference(gw, plain, 'POST', '/v1/chat/completions', {
    model: MODEL,
    messages: [{ role: 'user', content: 'mode=tool please' }],
    tools: declaredTools,
  })
  assert.equal(toolTurn.status, 200, toolTurn.text)
  const call = toolTurn.json.choices[0].message.tool_calls?.[0]
  assert.ok(call, toolTurn.text)
  assert.equal(call.function.name, 'lookup')
  const sessionId = toolTurn.headers.get('x-vm2api-session-id')
  assert.ok(sessionId, 'tool turn must return a continuation session header')

  const continuation = await inference(
    gw,
    plain,
    'POST',
    '/v1/chat/completions',
    {
      model: MODEL,
      messages: [
        { role: 'user', content: 'mode=tool please' },
        { role: 'assistant', content: call.function.arguments || '', tool_calls: [call] },
        { role: 'tool', tool_call_id: call.id, content: 'pong-result' },
      ],
      tools: declaredTools,
    },
    { 'x-vm2api-session-id': sessionId },
  )
  assert.equal(continuation.status, 200, continuation.text)
  assert.match(continuation.json.choices[0].message.content, /tool-result:pong-result/)

  const openAiStreamLogs = await waitForUsageLogRows(
    gw.pgUrl,
    key.id,
    "path = '/v1/chat/completions' AND stream = 1",
    [],
    1,
  )
  assert.equal(openAiStreamLogs.length, 1)
  assert.deepEqual(openAiStreamLogs[0], {
    path: '/v1/chat/completions',
    protocol: 'openai',
    stream: 1,
    has_tools: null,
    via: 'agy',
  })

  const toolLogs = await waitForUsageLogRows(gw.pgUrl, key.id, "path = '/v1/chat/completions' AND has_tools = 1", [], 2)
  assert.equal(toolLogs.length, 2)
  for (const row of toolLogs) {
    assert.equal(row.stream, 0)
    assert.equal(row.has_tools, 1)
    assert.equal(row.via, 'agy')
  }

  const geminiStreamLogs = await waitForUsageLogRows(
    gw.pgUrl,
    key.id,
    'path = $2',
    [`/v1beta/models/${MODEL}:streamGenerateContent`],
    1,
  )
  assert.equal(geminiStreamLogs.length, 1)
  assert.deepEqual(geminiStreamLogs[0], {
    path: `/v1beta/models/${MODEL}:streamGenerateContent`,
    protocol: 'gemini',
    stream: 1,
    has_tools: null,
    via: 'agy',
  })

  // The AGY key's traffic reached agy; a CRAG key must not.
  const callsBefore = readCalls(callLog).length
  assert.ok(callsBefore > 0)

  // A standard agy client in custom-endpoint mode sends no session header.
  // Its generated <user_information> block carries the stable local
  // Conversation ID while its Gemini contents array grows. Two turns must
  // reuse one resident agy process, expose one gateway affinity id, and log
  // the agy-generated conversation id that is used for provider cache reuse.
  const firstPart = { role: 'user', parts: [{ text: 'same agy opening question' }] }
  const systemInstruction = {
    parts: [
      {
        text: [
          '<user_information>',
          `Conversation ID: ${CONVERSATION_ID}`,
          `Artifact Directory Path: /tmp/agy/.gemini/antigravity-cli/brain/${CONVERSATION_ID}`,
          '</user_information>',
        ].join('\n'),
      },
    ],
  }
  const callsBeforeConversation = readCalls(callLog).length
  const agyTurn1 = await inference(
    gw,
    plain,
    'POST',
    `/v1beta/models/${MODEL}:generateContent`,
    {
      contents: [firstPart],
      systemInstruction,
    },
    { 'x-kin-log': 'debug' },
  )
  assert.equal(agyTurn1.status, 200, agyTurn1.text)
  const agyTurn2 = await inference(
    gw,
    plain,
    'POST',
    `/v1beta/models/${MODEL}:generateContent`,
    {
      contents: [
        firstPart,
        { role: 'model', parts: [{ text: 'hello world' }] },
        { role: 'user', parts: [{ text: 'follow up' }] },
      ],
      systemInstruction,
    },
    { 'x-kin-log': 'debug' },
  )
  assert.equal(agyTurn2.status, 200, agyTurn2.text)
  const session1 = agyTurn1.headers.get('x-vm2api-session-id')
  const session2 = agyTurn2.headers.get('x-vm2api-session-id')
  assert.ok(session1)
  assert.equal(session2, session1)
  const pid1 = /pid=(\d+)/.exec(JSON.stringify(agyTurn1.json.candidates))?.[1]
  const pid2 = /pid=(\d+)/.exec(JSON.stringify(agyTurn2.json.candidates))?.[1]
  assert.ok(pid1)
  assert.equal(pid2, pid1, 'the conversation must stay on one resident agy process')
  assert.equal(
    readCalls(callLog).length - callsBeforeConversation,
    1,
    'two turns with one Conversation ID must spawn exactly one agy process',
  )

  const usageRows = await waitForUsageRows(
    gw.pgUrl,
    key.id,
    CONVERSATION_ID,
    `/v1beta/models/${MODEL}:generateContent`,
    2,
  )
  assert.equal(usageRows.length, 2, JSON.stringify({ session1, session2, usageRows }))
  for (const row of usageRows) {
    assert.equal(row.session_id, CONVERSATION_ID)
    assert.equal(row.outbound_session_id, session1)
    assert.equal(row.model, MODEL)
  }
  const debugClient = new pg.Client({ connectionString: gw.pgUrl })
  await debugClient.connect()
  try {
    const { rows } = await debugClient.query(
      'SELECT record_json FROM request_log_debug WHERE request_id = ANY($1::text[]) ORDER BY ts',
      [usageRows.map((row) => row.request_id)],
    )
    assert.equal(rows.length, 2)
    for (const [index, row] of rows.entries()) {
      const record = JSON.parse(row.record_json)
      assert.deepEqual(record.inbound_body?.systemInstruction, systemInstruction)
      assert.equal(record.inbound_body?.contents?.length, index === 0 ? 1 : 3)
      assert.equal(record.inbound_body?.model, MODEL)
    }
  } finally {
    await debugClient.end().catch(() => {})
  }

  const callsBeforeCrag = readCalls(callLog).length
  const cragKey = await createKey(gw, { gemini_channel: 'crag' })
  assert.equal(cragKey.gemini_channel, 'crag')
  assert.equal(readCalls(callLog).length, callsBeforeCrag)
})
