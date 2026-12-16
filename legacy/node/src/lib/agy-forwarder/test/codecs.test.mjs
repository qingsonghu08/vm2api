import assert from 'node:assert/strict'
import test from 'node:test'

import {
  composeAgyUsage,
  consumeAgyUsage,
  extractToolContinuation,
  geminiUsage,
  openAIUsage,
  parseGemini,
  parseOpenAI,
  renderPrompt,
  renderToolGuide,
  stripNativeSystem,
  toolSignature,
  usageFromAgy,
} from '../codecs.mjs'

const config = { model: 'gemini-test' }

test('Gemini function schemas become JSON Schema that an MCP client can validate', () => {
  const turn = parseGemini(
    {
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
      tools: [
        {
          functionDeclarations: [
            {
              name: 'lookup',
              parameters: {
                type: 'OBJECT',
                properties: {
                  count: { type: 'INTEGER' },
                  tags: { type: 'ARRAY', items: { type: 'STRING' } },
                },
                required: ['count'],
              },
            },
          ],
        },
      ],
    },
    config,
    'gemini-test',
  )
  assert.deepEqual(turn.tools[0].parameters, {
    type: 'object',
    properties: {
      count: { type: 'integer' },
      tags: { type: 'array', items: { type: 'string' } },
    },
    required: ['count'],
  })
})

test('built-in Gemini tools are dropped instead of failing the whole request', () => {
  const mixed = parseGemini(
    {
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
      tools: [{ functionDeclarations: [{ name: 'lookup', parameters: { type: 'object' } }] }, { google_search: {} }],
    },
    config,
    'gemini-test',
  )
  assert.deepEqual(
    mixed.tools.map((tool) => tool.name),
    ['lookup'],
  )
  assert.equal(mixed.toolWarnings.length, 1)
  assert.match(mixed.toolWarnings[0], /google_search/)

  const builtinOnly = parseGemini(
    {
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
      tools: [{ googleSearch: {} }, { urlContext: {} }],
    },
    config,
    'gemini-test',
  )
  assert.deepEqual(builtinOnly.tools, [])
  assert.equal(builtinOnly.toolWarnings.length, 2)

  assert.throws(
    () =>
      parseGemini(
        {
          contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
          tools: [{ unknown_tool: {} }],
        },
        config,
        'gemini-test',
      ),
    /only functionDeclarations/,
  )
})

test('prompt rendering replays full history for cold sessions and only the new text for resident turns', () => {
  const turn = parseOpenAI(
    {
      model: 'gemini-test',
      messages: [
        { role: 'system', content: 'system rules' },
        { role: 'user', content: 'first question' },
        { role: 'assistant', content: 'first answer' },
        { role: 'user', content: 'second question' },
      ],
    },
    config,
  )
  assert.match(
    renderPrompt(turn, { mode: 'auto', hasSession: false }),
    /system rules[\s\S]*first question[\s\S]*first answer[\s\S]*second question/,
  )
  assert.equal(renderPrompt(turn, { mode: 'auto', hasSession: true }), 'second question')
})

test('generation fields that cannot cross the agy stdin protocol are reported instead of dropped', () => {
  const openai = parseOpenAI(
    {
      model: 'gemini-test',
      messages: [{ role: 'user', content: 'hello' }],
      seed: 7,
      response_format: { type: 'json_object' },
    },
    config,
  )
  assert.deepEqual(openai.unsupportedControls, ['response_format', 'seed'])

  const textFormat = parseOpenAI(
    {
      model: 'gemini-test',
      messages: [{ role: 'user', content: 'hello' }],
      response_format: { type: 'text' },
    },
    config,
  )
  assert.deepEqual(textFormat.unsupportedControls, [])

  const gemini = parseGemini(
    {
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
      generationConfig: {
        candidateCount: 1,
        thinkingConfig: { thinkingBudget: 128 },
        responseMimeType: 'application/json',
      },
      safetySettings: [{ category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' }],
    },
    config,
    'gemini-test',
  )
  assert.equal(gemini.effort, 'low')
  assert.deepEqual(gemini.unsupportedControls, ['generationConfig.responseMimeType', 'safetySettings'])
})

test('Gemini prompt counts include cache and are reduced once', () => {
  const usage = usageFromAgy({
    promptTokenCount: 1000,
    cachedContentTokenCount: 600,
    candidatesTokenCount: 50,
    thoughtsTokenCount: 30,
  })
  assert.deepEqual(usage, {
    uncachedInput: 400,
    cacheRead: 600,
    cacheWrite: 0,
    output: 50,
    thinking: 30,
    prompt: 1000,
    completion: 80,
    input: 1000,
    total: 1080,
    thinkingIncludedInOutput: false,
  })
})

test('Anthropic-style input is not reduced twice', () => {
  const usage = usageFromAgy({
    input_tokens: 400,
    cache_read_input_tokens: 600,
    cache_creation_input_tokens: 100,
    output_tokens: 50,
  })
  assert.equal(usage.uncachedInput, 400)
  assert.equal(usage.cacheRead, 600)
  assert.equal(usage.cacheWrite, 100)
  assert.equal(usage.prompt, 1100)
  // AGY's output_tokens is the complete completion and already contains
  // thinking. It must not be added again when thinking is also present.
  assert.equal(usage.completion, 50)
  assert.equal(usage.total, 1150)
  assert.equal(usage.thinkingIncludedInOutput, true)
})

test('missing cache fields default to zero and oversized cache clamps', () => {
  assert.deepEqual(usageFromAgy({ promptTokenCount: 10, candidatesTokenCount: 2 }), {
    uncachedInput: 10,
    cacheRead: 0,
    cacheWrite: 0,
    output: 2,
    thinking: 0,
    prompt: 10,
    completion: 2,
    input: 10,
    total: 12,
    thinkingIncludedInOutput: false,
  })
  assert.equal(usageFromAgy({ promptTokenCount: 10, cachedContentTokenCount: 20 }).uncachedInput, 0)
})

test('AGY output_tokens already contains thinking', () => {
  const usage = usageFromAgy({
    input_tokens: 2206,
    cache_read_tokens: 16741,
    output_tokens: 51,
    thinking_tokens: 14,
  })
  assert.equal(usage.uncachedInput, 2206)
  assert.equal(usage.prompt, 18947)
  assert.equal(usage.completion, 51)
  assert.equal(usage.total, 18998)
  assert.equal(usage.thinkingIncludedInOutput, true)

  assert.deepEqual(openAIUsage(usage), {
    prompt_tokens: 18947,
    completion_tokens: 51,
    total_tokens: 18998,
    prompt_tokens_details: { cached_tokens: 16741 },
    completion_tokens_details: { reasoning_tokens: 14 },
  })
  assert.deepEqual(geminiUsage(usage), {
    promptTokenCount: 18947,
    candidatesTokenCount: 37,
    totalTokenCount: 18998,
    cachedContentTokenCount: 16741,
    thoughtsTokenCount: 14,
  })
})

test('Gemini-style exclusive thinking stays additive downstream', () => {
  const usage = usageFromAgy({
    promptTokenCount: 1000,
    cachedContentTokenCount: 600,
    candidatesTokenCount: 50,
    thoughtsTokenCount: 30,
  })
  assert.deepEqual(openAIUsage(usage), {
    prompt_tokens: 1000,
    completion_tokens: 80,
    total_tokens: 1080,
    prompt_tokens_details: { cached_tokens: 600 },
    completion_tokens_details: { reasoning_tokens: 30 },
  })
  assert.deepEqual(geminiUsage(usage), {
    promptTokenCount: 1000,
    candidatesTokenCount: 50,
    totalTokenCount: 1080,
    cachedContentTokenCount: 600,
    thoughtsTokenCount: 30,
  })
})

test('cumulative resident snapshots are diffed into per-turn usage', () => {
  const frames = [
    { input_tokens: 18684, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 29, thinking_tokens: 0 },
    { input_tokens: 37495, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 111, thinking_tokens: 0 },
    {
      input_tokens: 39701,
      cache_read_tokens: 16741,
      cache_creation_tokens: 0,
      output_tokens: 162,
      thinking_tokens: 0,
    },
    {
      input_tokens: 41880,
      cache_read_tokens: 33639,
      cache_creation_tokens: 0,
      output_tokens: 267,
      thinking_tokens: 0,
    },
  ]
  const sum = { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, thinking: 0 }
  let cursor = null
  let last = null
  for (const frame of frames) {
    const consumed = consumeAgyUsage(frame, cursor)
    assert.ok(consumed)
    cursor = consumed.cursor
    for (const field of Object.keys(sum)) sum[field] += consumed.usage[field]
    last = consumed.usage
  }
  assert.deepEqual(sum, cursor)
  assert.equal(last.uncachedInput, 2179)
  assert.equal(last.cacheRead, 16898)
  assert.equal(last.output, 105)
})

test('a missing optional counter keeps its cursor instead of resetting it', () => {
  const first = consumeAgyUsage({ input_tokens: 1000, cache_read_tokens: 400, output_tokens: 10 }, null)
  const second = consumeAgyUsage({ input_tokens: 1800, output_tokens: 20 }, first.cursor)
  assert.equal(second.usage.uncachedInput, 800)
  assert.equal(second.usage.cacheRead, 0)
  assert.equal(second.usage.output, 10)
  assert.equal(second.cursor.cacheRead, 400)
})

test('one counter moving backwards resets only that counter', () => {
  const first = consumeAgyUsage({ input_tokens: 30000, cache_read_tokens: 10000 }, null)
  const second = consumeAgyUsage({ input_tokens: 32000, cache_read_tokens: 0 }, first.cursor)
  assert.equal(second.usage.uncachedInput, 2000)
  assert.equal(second.usage.cacheRead, 0)
  assert.equal(second.cursor.cacheRead, 0)
})

test('compose clamps an impossible thinking-inclusive frame to the split form', () => {
  const usage = composeAgyUsage({ uncachedInput: 10, cacheRead: 0, cacheWrite: 0, output: 2, thinking: 14 }, true)
  assert.equal(usage.thinkingIncludedInOutput, false)
  assert.equal(usage.completion, 16)
  assert.equal(usage.total, 26)
})

const NATIVE_PROMPT = [
  '<identity>',
  'You are Antigravity, a powerful agentic AI assistant designed by the Google Deepmind team.',
  '</identity>',
  '<artifacts>',
  'Write artifacts to <appDataDir>/brain/<conversation-id>.',
  '</artifacts>',
  '<conversation_transcript>',
  '<label>Conversation</label>',
  '</conversation_transcript>',
  '<cli_overrides>',
  'none',
  '</cli_overrides>',
  '<user_information>',
  "The USER's OS version is windows.",
  'Conversation ID: 9730672c-b783-46c3-a3a5-30d6f0f1fe2a',
  '</user_information>',
].join('\n')

test('a downstream copy of the agy system prompt is dropped because agy renders its own', () => {
  const decision = stripNativeSystem(NATIVE_PROMPT)
  assert.equal(decision.stripped, true)
  assert.equal(decision.text, '')
  assert.equal(decision.droppedChars, NATIVE_PROMPT.length)

  const turn = parseGemini(
    {
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      systemInstruction: { parts: [{ text: NATIVE_PROMPT }] },
    },
    { model: 'gemini-test', systemPrompt: 'strip-native' },
    'gemini-test',
  )
  assert.equal(turn.system, '')
  assert.equal(turn.systemDroppedChars, NATIVE_PROMPT.length)
  assert.equal(turn.systemDropReason, 'agy-native')
  assert.equal(renderPrompt(turn, { mode: 'replay', hasSession: false }), 'User: hi')
})

test('custom system prompts and agy prompts with foreign blocks are kept intact', () => {
  assert.equal(stripNativeSystem('Always respond in Chinese.').stripped, false)

  const withMemory = `${NATIVE_PROMPT}\n<user_memory>\nAlways respond in Chinese.\n</user_memory>`
  const kept = stripNativeSystem(withMemory)
  assert.equal(kept.stripped, false)
  assert.equal(kept.text, withMemory)
  assert.match(kept.reason, /foreign-blocks:user_memory/)

  const trailing = `${NATIVE_PROMPT}\nAlways answer briefly.`
  assert.equal(stripNativeSystem(trailing).stripped, false)

  const keepPolicy = parseGemini(
    {
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      systemInstruction: { parts: [{ text: NATIVE_PROMPT }] },
    },
    { model: 'gemini-test', systemPrompt: 'keep' },
    'gemini-test',
  )
  assert.equal(keepPolicy.system, NATIVE_PROMPT)
  assert.equal(keepPolicy.systemDroppedChars, 0)
})

const GUIDE_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'get_weather',
      description: 'reads the forecast',
      parameters: { type: 'object', properties: { city: { type: 'string' }, unit: { type: 'string' } } },
    },
  },
]

test('the bridge guide names the meta tool and the declared tools', () => {
  const turn = parseOpenAI(
    { model: 'gemini-test', messages: [{ role: 'user', content: 'weather?' }], tools: GUIDE_TOOLS },
    config,
  )
  const guided = renderPrompt(turn, { mode: 'replay', hasSession: false, toolGuide: true })
  assert.match(guided, /call_mcp_tool/)
  assert.match(guided, /server_name "vm2api"/)
  assert.match(guided, /- get_weather\(city, unit\)/)
  assert.doesNotMatch(guided, /reads the forecast/)

  const plain = renderPrompt(turn, { mode: 'replay', hasSession: false })
  assert.equal(plain.includes('call_mcp_tool'), false)
  assert.equal(plain, 'User: weather?')

  const delta = renderPrompt(turn, { mode: 'delta', hasSession: true, toolGuide: true })
  assert.equal(delta, `weather?\n\n${renderToolGuide(turn.tools)}`)
})

test('no tool guide is rendered without declared tools', () => {
  const turn = parseOpenAI({ model: 'gemini-test', messages: [{ role: 'user', content: 'hi' }] }, config)
  assert.equal(renderToolGuide([]), '')
  assert.equal(renderPrompt(turn, { mode: 'replay', toolGuide: true }), 'User: hi')
})

test('the tool signature is stable per schema and changes with the tool set', () => {
  const parse = (tools) =>
    parseOpenAI({ model: 'gemini-test', messages: [{ role: 'user', content: 'hi' }], tools }, config).tools
  const renamed = [{ ...GUIDE_TOOLS[0], function: { ...GUIDE_TOOLS[0].function, name: 'get_forecast' } }]
  const reschemaed = [
    {
      ...GUIDE_TOOLS[0],
      function: {
        ...GUIDE_TOOLS[0].function,
        parameters: {
          type: 'object',
          properties: { city: { type: 'string' }, unit: { type: 'string' }, days: { type: 'integer' } },
        },
      },
    },
  ]
  assert.equal(toolSignature(parse(GUIDE_TOOLS)), toolSignature(parse(structuredClone(GUIDE_TOOLS))))
  assert.notEqual(toolSignature(parse(GUIDE_TOOLS)), toolSignature(parse(renamed)))
  assert.notEqual(toolSignature(parse(GUIDE_TOOLS)), toolSignature(parse(reschemaed)))
})

test('a user prompt appended after tool results stays a parked continuation', () => {
  const turn = parseGemini(
    {
      contents: [
        { role: 'user', parts: [{ text: 'run it' }] },
        { role: 'model', parts: [{ functionCall: { id: '9', name: 'run', args: {} } }] },
        { role: 'user', parts: [{ functionResponse: { id: '9', name: 'run', response: { ok: true } } }] },
        { role: 'user', parts: [{ text: 'continue, allow all' }] },
      ],
    },
    config,
  )
  const continuation = extractToolContinuation(turn)
  assert.equal(continuation.kind, 'tools_with_user')
  assert.deepEqual(
    continuation.toolResults.map((result) => result.id),
    ['9'],
  )
  assert.deepEqual(continuation.followingUserMessages, ['continue, allow all'])
})

test('pure tool results keep the existing continuation shape', () => {
  const turn = parseGemini(
    {
      contents: [
        { role: 'user', parts: [{ text: 'run it' }] },
        { role: 'model', parts: [{ functionCall: { id: '9', name: 'run', args: {} } }] },
        { role: 'user', parts: [{ functionResponse: { id: '9', name: 'run', response: { ok: true } } }] },
      ],
    },
    config,
  )
  const continuation = extractToolContinuation(turn)
  assert.equal(continuation.kind, 'tools')
  assert.deepEqual(continuation.followingUserMessages, [])
})

test('a tool result and trailing text inside one content keep the text', () => {
  const turn = parseGemini(
    {
      contents: [
        { role: 'user', parts: [{ text: 'run it' }] },
        { role: 'model', parts: [{ functionCall: { id: '9', name: 'run', args: {} } }] },
        {
          role: 'model',
          parts: [
            { functionResponse: { id: '9', name: 'run', response: { ok: true } } },
            { text: 'continue, allow all' },
          ],
        },
      ],
    },
    config,
  )
  const continuation = extractToolContinuation(turn)
  assert.equal(continuation.kind, 'tools_with_user')
  assert.deepEqual(continuation.followingUserMessages, ['continue, allow all'])
})

test('text placed before a tool result in one content is rejected instead of dropped', () => {
  assert.throws(
    () =>
      parseGemini(
        {
          contents: [
            { role: 'user', parts: [{ text: 'run it' }] },
            {
              role: 'user',
              parts: [
                { text: 'continue, allow all' },
                { functionResponse: { id: '9', name: 'run', response: { ok: true } } },
              ],
            },
          ],
        },
        config,
      ),
    (error) => error.code === 'unsupported_part',
  )
})
