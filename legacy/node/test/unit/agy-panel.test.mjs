import assert from 'node:assert/strict'
import test from 'node:test'

import { createAgyPanelService, maskAgyEmail, pickAgyUsageFields } from '../../src/lib/admin/agy-panel.mjs'

function accountManager(overrides = {}) {
  return {
    cachedStatus: () => ({
      signedIn: true,
      email: 'alice@example.com',
      checked_at: '2026-12-12T00:00:00.000Z',
    }),
    cachedModels: () => ['gemini-4-hydrogen-low'],
    loginState: () => ({
      active: false,
      url: null,
      started_at: null,
    }),
    usage: async () => ({ plan: 'Pro', remaining: 10 }),
    ...overrides,
  }
}

test('AGY panel status and overview never launch the CLI or expose session identifiers', async () => {
  let statusCalls = 0
  let modelCalls = 0
  const manager = accountManager({
    status: async () => {
      statusCalls += 1
      throw new Error('must not run')
    },
    listModels: async () => {
      modelCalls += 1
      throw new Error('must not run')
    },
    loginState: () => ({
      active: true,
      url: 'https://accounts.google.com/authorize?code=private',
      started_at: '2026-12-12T00:00:00.000Z',
    }),
  })
  const forwarder = {
    stats: ({ includeSessions } = {}) => ({
      live: 1,
      sessions: includeSessions ? [{ id: 'private-session' }] : [{ id: 'private-session' }],
    }),
  }
  const panel = createAgyPanelService({
    manager,
    forwarder,
    getConfig: () => ({ models: ['gemini-4-hydrogen-low'] }),
  })

  const status = await panel.status()
  assert.equal(status.signedIn, true)
  assert.deepEqual(status.models, ['gemini-4-hydrogen-low'])
  assert.deepEqual(status.login, { active: true, started_at: '2026-12-12T00:00:00.000Z' })
  assert.equal(status.runtime.sessions, undefined)
  assert.equal(statusCalls, 0)
  assert.equal(modelCalls, 0)

  const overview = await panel.overview()
  assert.equal(overview.account.email, 'al***@example.com')
  assert.equal(overview.account.signed_in, true)
  assert.equal(overview.runtime.sessions, undefined)
  assert.deepEqual(overview.models, ['gemini-4-hydrogen-low'])
})

test('AGY panel explicit refresh updates the cached account and model snapshots', async () => {
  let statusCalls = 0
  let modelCalls = 0
  const manager = accountManager({
    status: async ({ force }) => {
      statusCalls += 1
      assert.equal(force, true)
      return { signedIn: true, email: 'new@example.com', checked_at: '2026-12-12T01:00:00.000Z' }
    },
    listModels: async ({ force }) => {
      modelCalls += 1
      assert.equal(force, true)
      return ['gemini-4-hydrogen-low']
    },
  })
  const panel = createAgyPanelService({ manager })
  const status = await panel.status({ force: true })
  assert.equal(status.email, 'new@example.com')
  assert.equal(status.known, true)
  assert.equal(statusCalls, 1)
  assert.equal(modelCalls, 1)
})

test('AGY panel usage is filtered, single-flight and cached for its TTL', async () => {
  let now = 1_000
  let calls = 0
  let release
  const manager = accountManager({
    usage: async () => {
      calls += 1
      if (calls === 1) {
        return new Promise((resolve) => {
          release = resolve
        })
      }
      return { plan: 'Pro', remaining: 5 }
    },
  })
  const panel = createAgyPanelService({
    manager,
    usageMaxAgeMs: 1_000,
    now: () => now,
  })

  const first = panel.usage()
  const second = panel.usage()
  assert.equal(calls, 1)
  release({
    plan: 'Pro',
    remaining: 10,
    project_id: 'private',
    access_token: 'private-token',
    daily: { quota: 20, email: 'alice@example.com' },
  })
  const [left, right] = await Promise.all([first, second])
  assert.deepEqual(left, right)
  assert.deepEqual(left.usage, { plan: 'Pro', remaining: 10, daily: { quota: 20 } })

  now += 500
  assert.deepEqual((await panel.usage()).usage, left.usage)
  assert.equal(calls, 1)

  now += 2_000
  assert.deepEqual((await panel.usage()).usage, { plan: 'Pro', remaining: 5 })
  assert.equal(calls, 2)
})

test('an in-flight usage probe cannot repopulate cache after invalidation', async () => {
  let calls = 0
  let release
  const manager = accountManager({
    usage: async () => {
      calls += 1
      if (calls === 1) {
        return new Promise((resolve) => {
          release = resolve
        })
      }
      return { plan: 'Current', remaining: 9 }
    },
  })
  const panel = createAgyPanelService({ manager })

  const stale = panel.usage()
  panel.invalidate()
  release({ plan: 'Previous', remaining: 1 })
  await stale
  assert.equal((await panel.status()).usage_cached, null)

  assert.deepEqual((await panel.usage()).usage, { plan: 'Current', remaining: 9 })
  assert.equal(calls, 2)
})

test('AGY panel usage reports stable failure codes without leaking CLI errors', async () => {
  const panel = createAgyPanelService({
    manager: accountManager({
      usage: async () => {
        const error = new Error('token=private access_token=private')
        error.code = 'agy_usage_invalid'
        throw error
      },
    }),
  })
  const usage = await panel.usage()
  assert.equal(usage.usage, null)
  assert.equal(usage.error_code, 'agy_usage_invalid')
  assert.equal(JSON.stringify(usage).includes('private'), false)
})

test('AGY email and usage projections never retain account identifiers', () => {
  assert.equal(maskAgyEmail('alice@example.com'), 'al***@example.com')
  assert.equal(maskAgyEmail('al@example.com'), 'al@example.com')
  assert.equal(maskAgyEmail('not-an-email'), null)
  assert.deepEqual(
    pickAgyUsageFields({
      plan: 'Pro',
      name: 'projects/p-123',
      tier: 'p-123',
      email: 'alice@example.com',
      project_id: 'private-project',
      quota: { used: 2, limit: 10, token: 'secret' },
    }),
    { plan: 'Pro', quota: { used: 2, limit: 10 } },
  )
})

test('AGY usage projection keeps cache metrics and quota buckets without CLI diagnostics', () => {
  assert.deepEqual(
    pickAgyUsageFields({
      conversation_id: 'conversation-private',
      status: 'SUCCESS',
      response: 'private response',
      duration_seconds: 12.5,
      num_turns: 2,
      usage: {
        input_tokens: 1000,
        output_tokens: 80,
        thinking_tokens: 20,
        cache_read_tokens: 600,
        total_tokens: 1100,
        access_token: 'private-token',
      },
      command: {
        name: 'usage',
        data: {
          description: 'Gemini quota',
          groups: [
            {
              name: 'Gemini',
              description: 'Model quota',
              buckets: [
                {
                  id: 'five_hour',
                  name: 'Five hour',
                  window: '5h',
                  remaining_fraction: 0.75,
                  reset_time: '2026-12-12T18:00:00.000Z',
                  email: 'alice@example.com',
                },
              ],
            },
          ],
        },
      },
    }),
    {
      status: 'SUCCESS',
      duration_seconds: 12.5,
      num_turns: 2,
      usage: {
        input_tokens: 1000,
        output_tokens: 80,
        thinking_tokens: 20,
        cache_read_tokens: 600,
        total_tokens: 1100,
      },
      command: {
        name: 'usage',
        data: {
          description: 'Gemini quota',
          groups: [
            {
              name: 'Gemini',
              description: 'Model quota',
              buckets: [
                {
                  id: 'five_hour',
                  name: 'Five hour',
                  window: '5h',
                  remaining_fraction: 0.75,
                  reset_time: '2026-12-12T18:00:00.000Z',
                },
              ],
            },
          ],
        },
      },
    },
  )
})

test('AGY usage projection rejects UUID-shaped bucket ids but keeps stable enums', () => {
  assert.deepEqual(
    pickAgyUsageFields({
      groups: [
        {
          name: 'Gemini',
          buckets: [
            {
              id: '123e4567-e89b-42d3-a456-426614174000',
              name: 'Conversation quota',
              remaining_fraction: 0.5,
            },
            {
              id: '123e4567-e89b-92d3-a456-426614174000',
              name: 'Future UUID quota',
              remaining_fraction: 0.4,
            },
            {
              id: 'five_hour',
              name: 'Five hour',
              remaining_fraction: 0.75,
            },
            {
              id: '0123456789abcdef0123456789abcdef',
              name: 'Opaque quota',
              remaining_fraction: 0.25,
            },
            {
              id: 'bucket_0123456789abcdef0123456789abcdef',
              name: 'Prefixed opaque quota',
              remaining_fraction: 0.2,
            },
          ],
        },
      ],
    }),
    {
      groups: [
        {
          name: 'Gemini',
          buckets: [
            { name: 'Conversation quota', remaining_fraction: 0.5 },
            { name: 'Future UUID quota', remaining_fraction: 0.4 },
            { id: 'five_hour', name: 'Five hour', remaining_fraction: 0.75 },
            { name: 'Opaque quota', remaining_fraction: 0.25 },
            { name: 'Prefixed opaque quota', remaining_fraction: 0.2 },
          ],
        },
      ],
    },
  )
})

test('AGY overview marks an old account check as unknown instead of persistently eligible', async () => {
  const panel = createAgyPanelService({
    manager: accountManager({
      cachedStatus: () => ({
        signedIn: true,
        email: 'alice@example.com',
        checked_at: '2026-12-12T00:00:00.000Z',
        cache_age_ms: 11 * 60_000,
      }),
    }),
  })
  const overview = await panel.overview()
  assert.deepEqual(overview.health.credential, { kind: 'unknown' })
  assert.deepEqual(overview.health.schedulability, { kind: 'blocked' })
  assert.equal(overview.health.findings[0].code, 'agy_account_status_stale')
})
