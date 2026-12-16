import test from 'node:test'
import assert from 'node:assert/strict'

import { createAgyConfigController } from '../../src/lib/agy-forwarder/config-controller.mjs'

function harness(overrides = {}) {
  const calls = []
  const account = []
  const config = Object.freeze({
    processMode: 'resident',
    historyMode: 'delta',
    sessionTtlMs: 60_000,
    maxSessions: 8,
    maxSessionsPerKey: 8,
    agyBin: '/old/agy',
    ...overrides,
  })
  let current = config
  const controller = createAgyConfigController({
    config,
    replaceForwarder: async (next, options) => calls.push({ next, options }),
    setAccountConfig: (next) => account.push(next),
    persistRuntime: async (settings) => calls.push({ persisted: settings }),
    onConfig: (next) => {
      current = next
    },
  })
  return { config, controller, calls, account, current: () => current }
}

test('runtime persistence failure restores the forwarder and account config', async () => {
  const calls = []
  const account = []
  const config = {
    processMode: 'resident',
    historyMode: 'delta',
    sessionTtlMs: 60_000,
    maxSessions: 8,
    maxSessionsPerKey: 8,
  }
  const controller = createAgyConfigController({
    config,
    replaceForwarder: async (next, options) => calls.push({ next, options }),
    setAccountConfig: (next) => account.push(next),
    persistRuntime: async () => {
      throw new Error('database unavailable')
    },
  })
  await assert.rejects(
    controller.updateRuntime({
      process_mode: 'resident',
      history_mode: 'delta',
      session_ttl_seconds: 120,
      max_sessions: 8,
      max_sessions_per_key: 8,
    }),
    (error) =>
      error.code === 'agy_runtime_persist_failed' &&
      error.message === 'failed to persist AGY runtime settings' &&
      error.sessions_dropped === false &&
      error.cause?.message === 'database unavailable' &&
      !error.message.includes('database unavailable'),
  )
  assert.equal(controller.current, config)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].next.sessionTtlMs, 120_000)
  assert.equal(calls[1].next, config)
  assert.equal(calls[1].options.dropSessions, false)
  assert.equal(account.at(-1), config)
})

test('a mode switch reports dropped sessions when persistence fails', async () => {
  const h = harness()
  h.controller = createAgyConfigController({
    config: h.config,
    replaceForwarder: async (next, options) => h.calls.push({ next, options }),
    setAccountConfig: (next) => h.account.push(next),
    persistRuntime: async () => {
      throw new Error('write failed')
    },
  })
  await assert.rejects(
    h.controller.updateRuntime({
      process_mode: 'one-shot',
      history_mode: 'replay',
      session_ttl_seconds: 60,
      max_sessions: 8,
      max_sessions_per_key: 8,
    }),
    (error) => error.sessions_dropped === true,
  )
  assert.equal(h.calls[0].options.dropSessions, true)
  assert.equal(h.calls[1].options.dropSessions, false)
})

test('runtime updates and installer swaps are serialized', async () => {
  const order = []
  let release
  const blocked = new Promise((resolve) => {
    release = resolve
  })
  const config = {
    processMode: 'resident',
    historyMode: 'delta',
    sessionTtlMs: 60_000,
    maxSessions: 8,
    maxSessionsPerKey: 8,
    agyBin: '/old/agy',
  }
  const controller = createAgyConfigController({
    config,
    replaceForwarder: async (next, options) => {
      order.push({ bin: next.agyBin, ttl: next.sessionTtlMs, options })
      if (order.length === 1) await blocked
    },
    persistRuntime: async () => {},
  })
  const update = controller.updateRuntime({
    process_mode: 'resident',
    history_mode: 'delta',
    session_ttl_seconds: 120,
    max_sessions: 8,
    max_sessions_per_key: 8,
  })
  const install = controller.activateBinary('/new/agy')
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(order.length, 1)
  release()
  await Promise.all([update, install])
  assert.deepEqual(
    order.map((entry) => [entry.bin, entry.ttl]),
    [
      ['/old/agy', 120_000],
      ['/new/agy', 120_000],
    ],
  )
})

test('a partially applied forwarder replacement is rolled back', async () => {
  const calls = []
  const config = {
    processMode: 'resident',
    historyMode: 'delta',
    sessionTtlMs: 60_000,
    maxSessions: 8,
    maxSessionsPerKey: 8,
  }
  const controller = createAgyConfigController({
    config,
    replaceForwarder: async (next, options) => {
      calls.push({ next, options })
      if (calls.length === 1) {
        // Model the forwarder's assignment before pool.replaceConfig throws.
        throw new Error('pool replacement failed')
      }
    },
  })

  await assert.rejects(
    controller.updateRuntime({
      process_mode: 'resident',
      history_mode: 'delta',
      session_ttl_seconds: 120,
      max_sessions: 8,
      max_sessions_per_key: 8,
    }),
    (error) => error.message === 'pool replacement failed' && error.sessions_dropped === false,
  )
  assert.equal(calls.length, 2)
  assert.equal(calls[0].next.sessionTtlMs, 120_000)
  assert.equal(calls[1].next, config)
  assert.equal(calls[1].options.dropSessions, false)
  assert.equal(controller.current, config)
})
