import test from 'node:test'
import assert from 'node:assert/strict'

import { usageFromAgy } from '../codecs.mjs'
import { agyRequestLogUsage, agyUsageRecord, isAgySelectedKey } from '../key-routing.mjs'
import { publicKeyView } from '../../admin/api-keys.mjs'
import { normalizeGeminiChannel } from '../../admin/api-keys.mjs'

test('panel key views keep non-Gemini channels neutral', () => {
  assert.equal(
    publicKeyView({
      id: 'key_neutral',
      group_type: 'all',
      gemini_channel: 'agy',
      status: 'active',
    }).gemini_channel,
    'crag',
  )
  assert.equal(
    publicKeyView({
      id: 'key_gemini',
      group_type: 'gemini',
      gemini_channel: 'agy',
      status: 'active',
    }).gemini_channel,
    'agy',
  )
})

test('empty channel patches preserve the current legacy channel', () => {
  assert.equal(normalizeGeminiChannel('', { current: 'crag' }), 'crag')
  assert.equal(normalizeGeminiChannel(undefined, { current: 'crag' }), 'crag')
  assert.equal(normalizeGeminiChannel('', { current: 'agy' }), 'agy')
  assert.equal(normalizeGeminiChannel('', { current: null, env: { VM2API_CRAG_ENABLED: '0' } }), 'agy')
})

test('legacy CRAG keys are never routed to AGY by CRAG availability', () => {
  const previous = process.env.VM2API_CRAG_ENABLED
  try {
    for (const value of [undefined, '0', '1']) {
      if (value === undefined) delete process.env.VM2API_CRAG_ENABLED
      else process.env.VM2API_CRAG_ENABLED = value
      assert.equal(
        isAgySelectedKey({
          apiKeyKind: 'managed',
          apiKeyRecord: { group_type: 'gemini', gemini_channel: 'crag' },
        }),
        false,
      )
      assert.equal(
        isAgySelectedKey({
          apiKeyKind: 'managed',
          apiKeyRecord: { group_type: 'gemini', gemini_channel: null },
        }),
        false,
      )
    }
  } finally {
    if (previous === undefined) delete process.env.VM2API_CRAG_ENABLED
    else process.env.VM2API_CRAG_ENABLED = previous
  }
})

test('only managed Gemini AGY keys select the AGY forwarder', () => {
  assert.equal(
    isAgySelectedKey({
      apiKeyKind: 'managed',
      apiKeyRecord: { group_type: 'gemini', gemini_channel: 'agy' },
    }),
    true,
  )
  assert.equal(
    isAgySelectedKey({
      apiKeyKind: 'master',
      apiKeyRecord: { group_type: 'gemini', gemini_channel: 'agy' },
    }),
    false,
  )
  assert.equal(
    isAgySelectedKey({
      apiKeyKind: 'managed',
      apiKeyRecord: { group_type: 'all', gemini_channel: 'agy' },
    }),
    false,
  )
})

test('AGY usage maps thinking to billed output', () => {
  assert.deepEqual(
    agyUsageRecord({
      uncachedInput: 60,
      output: 10,
      thinking: 5,
      cacheRead: 40,
      cacheWrite: 0,
    }),
    {
      input_tokens: 60,
      output_tokens: 15,
      cache_read_input_tokens: 40,
      cache_creation_input_tokens: 0,
    },
  )
})

test('request logs use the same uncached-input and thinking totals as billing', () => {
  const usage = usageFromAgy({
    promptTokenCount: 100,
    cachedContentTokenCount: 40,
    candidatesTokenCount: 10,
    thoughtsTokenCount: 5,
  })
  assert.deepEqual(agyUsageRecord(usage), {
    input_tokens: 60,
    output_tokens: 15,
    cache_read_input_tokens: 40,
    cache_creation_input_tokens: 0,
  })
  assert.deepEqual(agyRequestLogUsage(usage), {
    input_tokens: 60,
    output_tokens: 15,
    cache_read_tokens: 40,
    cache_creation_tokens: 0,
    thinking_tokens: 5,
    total_tokens: 115,
  })
})

test('AGY output_tokens already includes thinking and is billed once', () => {
  const usage = usageFromAgy({
    input_tokens: 60,
    cache_read_tokens: 40,
    output_tokens: 15,
    thinking_tokens: 5,
  })
  assert.deepEqual(agyUsageRecord(usage), {
    input_tokens: 60,
    output_tokens: 15,
    cache_read_input_tokens: 40,
    cache_creation_input_tokens: 0,
  })
  assert.deepEqual(agyRequestLogUsage(usage), {
    input_tokens: 60,
    output_tokens: 15,
    cache_read_tokens: 40,
    cache_creation_tokens: 0,
    thinking_tokens: 5,
    total_tokens: 115,
  })
})
