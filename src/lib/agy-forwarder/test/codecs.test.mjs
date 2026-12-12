import assert from 'node:assert/strict'
import test from 'node:test'

import { parseGemini, parseOpenAI, renderPrompt, usageFromAgy } from '../codecs.mjs'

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
    input: 1000,
    output: 50,
    total: 1080,
    cacheRead: 600,
    cacheWrite: 0,
    thinking: 30,
    inputIncludesCache: true,
    uncachedInput: 400,
  })
})

test('Anthropic-style input is not reduced twice', () => {
  const usage = usageFromAgy({
    input_tokens: 400,
    cache_read_input_tokens: 600,
    cache_creation_input_tokens: 100,
    output_tokens: 50,
  })
  assert.equal(usage.inputIncludesCache, false)
  assert.equal(usage.uncachedInput, 400)
  assert.equal(usage.cacheRead, 600)
  assert.equal(usage.cacheWrite, 100)
})

test('missing cache fields default to zero and oversized cache clamps', () => {
  assert.deepEqual(usageFromAgy({ promptTokenCount: 10, candidatesTokenCount: 2 }), {
    input: 10,
    output: 2,
    total: 12,
    cacheRead: 0,
    cacheWrite: 0,
    thinking: 0,
    inputIncludesCache: true,
    uncachedInput: 10,
  })
  assert.equal(usageFromAgy({ promptTokenCount: 10, cachedContentTokenCount: 20 }).uncachedInput, 0)
})
