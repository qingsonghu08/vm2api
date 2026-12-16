import assert from 'node:assert/strict'
import test from 'node:test'

import {
  applyAgyRuntime,
  effectiveAgyRuntime,
  mergeStoredAgyRuntime,
  normalizeAgyRuntimePatch,
} from '../../src/lib/agy-forwarder/runtime-settings.mjs'

const base = Object.freeze({
  processMode: 'one-shot',
  historyMode: 'auto',
  sessionTtlMs: 30 * 60_000,
  maxSessions: 8,
  model: 'gemini-test',
})

test('effective runtime summary matches the config', () => {
  assert.deepEqual(effectiveAgyRuntime(base), {
    process_mode: 'one-shot',
    history_mode: 'auto',
    session_ttl_seconds: 1800,
    max_sessions: 8,
    max_sessions_per_key: 8,
  })
})

test('resident sessions can keep a longer TTL and a larger pool', () => {
  const { settings, problems } = normalizeAgyRuntimePatch(
    { process_mode: 'resident', session_ttl_seconds: 3600, max_sessions: 16 },
    base,
  )
  assert.deepEqual(problems, [])
  assert.deepEqual(settings, {
    process_mode: 'resident',
    history_mode: 'auto',
    session_ttl_seconds: 3600,
    max_sessions: 16,
    max_sessions_per_key: 8,
  })
  const next = applyAgyRuntime(base, settings)
  assert.equal(next.processMode, 'resident')
  assert.equal(next.sessionTtlMs, 3_600_000)
  assert.equal(next.maxSessions, 16)
  assert.equal(next.model, 'gemini-test')
})

test('one-shot cannot use delta history', () => {
  const { settings, problems } = normalizeAgyRuntimePatch({ process_mode: 'one-shot', history_mode: 'delta' }, base)
  assert.equal(settings, null)
  assert.ok(problems.some((problem) => problem.includes('one-shot')))
})

test('bounds and unknown keys are rejected', () => {
  const { settings, problems } = normalizeAgyRuntimePatch(
    { max_sessions: 0, session_ttl_seconds: 10, extra: true },
    base,
  )
  assert.equal(settings, null)
  assert.equal(problems.length, 3)
})

test('stored overrides are merged and invalid values keep the environment config', () => {
  const merged = mergeStoredAgyRuntime(base, {
    process_mode: 'resident',
    history_mode: 'auto',
    session_ttl_seconds: 3600,
    max_sessions: 12,
  })
  assert.deepEqual(merged.problems, [])
  assert.equal(merged.config.processMode, 'resident')
  assert.equal(merged.config.maxSessions, 12)

  const rejected = mergeStoredAgyRuntime(base, { process_mode: 'resident', max_sessions: 0 })
  assert.equal(rejected.config.processMode, 'one-shot')
  assert.equal(rejected.config.maxSessions, 8)
  assert.ok(rejected.problems.length > 0)
})
