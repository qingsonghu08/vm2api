import assert from 'node:assert/strict'
import test from 'node:test'

import { parseGemini, parseOpenAI, renderPrompt } from '../codecs.mjs'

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
