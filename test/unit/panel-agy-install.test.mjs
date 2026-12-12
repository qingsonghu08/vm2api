import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createPanelHandler } from '../../src/lib/admin/panel-routes.mjs'

function harness({
  role = 'admin',
  manager = null,
  installer = null,
  forwarder = null,
  forwarderConfig = null,
  applyAgyRuntimeSettings = null,
  body = {},
} = {}) {
  const response = {}
  const calls = []
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-agy-panel-'))
  const handlePanel = createPanelHandler({
    cfg: { paths: { project: projectRoot } },
    requireAuth(req) {
      req.panelRole = role
      req.panelUser = role === 'admin' ? 'admin' : 'user'
      return true
    },
    json(_res, status, payload) {
      response.status = status
      response.body = payload
      return true
    },
    readBody: async () => body,
    agyAccountManager: manager,
    agyInstaller: installer,
    agyForwarder: forwarder,
    get agyForwarderConfig() {
      return forwarderConfig
    },
    applyAgyRuntimeSettings,
  })
  return {
    handlePanel,
    response,
    calls,
    cleanup: () => fs.rmSync(projectRoot, { recursive: true, force: true }),
  }
}

const installStatus = {
  supported: true,
  installed: false,
  version: null,
  binary: null,
  source: 'missing',
  root: '/tmp/agy',
  platform: 'linux-x64',
  installing: false,
  job: null,
}

const panelHeaders = { host: 'localhost', origin: 'http://localhost' }

test('AGY status remains available before installation and reports installer state', async (t) => {
  const installer = {
    status: async () => installStatus,
    startInstall() {
      throw new Error('not used')
    },
  }
  const h = harness({ installer })
  t.after(h.cleanup)
  await h.handlePanel({ method: 'GET', headers: panelHeaders }, {}, new URL('http://localhost/api/panel/agy/status'))
  assert.equal(h.response.status, 200)
  assert.equal(h.response.body.data.signedIn, false)
  assert.equal(h.response.body.data.unavailable, true)
  assert.deepEqual(h.response.body.data.install, installStatus)
})

test('AGY install endpoint starts a background installer job for administrators', async (t) => {
  const job = { id: 'job-1', state: 'running', started_at: new Date().toISOString() }
  const installer = {
    status: async () => ({ ...installStatus, installing: true, job }),
    startInstall() {
      return job
    },
  }
  const h = harness({ installer })
  t.after(h.cleanup)
  await h.handlePanel({ method: 'POST', headers: panelHeaders }, {}, new URL('http://localhost/api/panel/agy/install'))
  assert.equal(h.response.status, 202)
  assert.deepEqual(h.response.body.data.job, job)
})

test('AGY install endpoints reject non-admin users', async (t) => {
  const h = harness({
    role: 'user',
    installer: { status: async () => installStatus, startInstall: () => ({}) },
  })
  t.after(h.cleanup)
  await h.handlePanel({ method: 'POST', headers: panelHeaders }, {}, new URL('http://localhost/api/panel/agy/install'))
  assert.equal(h.response.status, 403)
  assert.equal(h.response.body.error.code, 'forbidden')
})

const runtimeConfig = Object.freeze({
  processMode: 'one-shot',
  historyMode: 'auto',
  sessionTtlMs: 30 * 60_000,
  maxSessions: 8,
})

test('AGY runtime settings are readable by administrators', async (t) => {
  const h = harness({ forwarderConfig: runtimeConfig })
  t.after(h.cleanup)
  await h.handlePanel({ method: 'GET', headers: panelHeaders }, {}, new URL('http://localhost/api/panel/agy/runtime'))
  assert.equal(h.response.status, 200)
  assert.deepEqual(h.response.body.data.effective, {
    process_mode: 'one-shot',
    history_mode: 'auto',
    session_ttl_seconds: 1800,
    max_sessions: 8,
    max_sessions_per_key: 8,
  })
})

test('AGY runtime settings reject an invalid mode combination', async (t) => {
  const h = harness({
    forwarderConfig: runtimeConfig,
    applyAgyRuntimeSettings: async () => runtimeConfig,
    body: { process_mode: 'one-shot', history_mode: 'delta' },
  })
  t.after(h.cleanup)
  await h.handlePanel({ method: 'PUT', headers: panelHeaders }, {}, new URL('http://localhost/api/panel/agy/runtime'))
  assert.equal(h.response.status, 400)
  assert.equal(h.response.body.error.code, 'invalid_agy_runtime')
})

test('AGY runtime settings apply resident mode through the callback', async (t) => {
  let applied = null
  const h = harness({
    forwarderConfig: runtimeConfig,
    applyAgyRuntimeSettings: async (settings) => {
      applied = settings
      return {
        ...runtimeConfig,
        processMode: settings.process_mode,
        historyMode: settings.history_mode,
        sessionTtlMs: settings.session_ttl_seconds * 1000,
        maxSessions: settings.max_sessions,
      }
    },
    body: { process_mode: 'resident', session_ttl_seconds: 3600, max_sessions: 16 },
  })
  t.after(h.cleanup)
  await h.handlePanel({ method: 'PUT', headers: panelHeaders }, {}, new URL('http://localhost/api/panel/agy/runtime'))
  assert.equal(h.response.status, 200)
  assert.deepEqual(applied, {
    process_mode: 'resident',
    history_mode: 'auto',
    session_ttl_seconds: 3600,
    max_sessions: 16,
    max_sessions_per_key: 8,
  })
  assert.equal(h.response.body.data.effective.max_sessions, 16)
})

test('AGY status is a read-only projection without OAuth URL, usage probe or sessions', async (t) => {
  let statusCalls = 0
  let modelCalls = 0
  let usageCalls = 0
  const manager = {
    cachedStatus: () => ({
      signedIn: true,
      email: 'alice@example.com',
      checked_at: '2026-12-12T00:00:00.000Z',
    }),
    cachedModels: () => ['gemini-4-hydrogen-low'],
    status: async () => {
      statusCalls += 1
      return { signedIn: true }
    },
    listModels: async () => {
      modelCalls += 1
      return []
    },
    loginState: () => ({
      active: true,
      url: 'https://accounts.google.com/o/oauth2/v2/auth?code=secret',
      started_at: '2026-12-12T00:00:00.000Z',
    }),
    usage: async () => {
      usageCalls += 1
      return {}
    },
  }
  const forwarder = {
    stats: () => ({
      max_sessions: 8,
      live: 1,
      sessions: [{ id: 'session-1', state: 'idle' }],
    }),
  }
  const h = harness({
    manager,
    installer: { status: async () => installStatus },
    forwarder,
  })
  t.after(h.cleanup)
  await h.handlePanel(
    { method: 'GET', headers: panelHeaders },
    {},
    new URL('http://localhost/api/panel/agy/status?usage=1'),
  )
  assert.equal(h.response.status, 200)
  assert.equal(h.response.body.data.signedIn, true)
  assert.deepEqual(h.response.body.data.models, ['gemini-4-hydrogen-low'])
  assert.equal(h.response.body.data.login.active, true)
  assert.equal(h.response.body.data.login.url, undefined)
  assert.equal(h.response.body.data.runtime.sessions, undefined)
  assert.equal('usage' in h.response.body.data, false)
  assert.equal(statusCalls, 0)
  assert.equal(modelCalls, 0)
  assert.equal(usageCalls, 0)
})

test('AGY overview masks the account email and remains administrator-only', async (t) => {
  const manager = {
    cachedStatus: () => ({
      signedIn: true,
      email: 'alice@example.com',
      checked_at: '2026-12-12T00:00:00.000Z',
    }),
    cachedModels: () => [],
    loginState: () => ({ active: false, url: null, started_at: null }),
  }
  const h = harness({ manager })
  t.after(h.cleanup)
  await h.handlePanel({ method: 'GET', headers: panelHeaders }, {}, new URL('http://localhost/api/panel/agy/overview'))
  assert.equal(h.response.status, 200)
  assert.equal(h.response.body.data.account.email, 'al***@example.com')
  assert.equal(h.response.body.data.account.signed_in, true)

  const denied = harness({ role: 'user', manager })
  t.after(denied.cleanup)
  await denied.handlePanel(
    { method: 'GET', headers: panelHeaders },
    {},
    new URL('http://localhost/api/panel/agy/overview'),
  )
  assert.equal(denied.response.status, 403)
})

test('AGY sessions are a separate administrator-only read-only view', async (t) => {
  const forwarder = {
    stats: ({ includeSessions } = {}) => ({
      live: includeSessions ? 1 : 0,
      sessions: includeSessions ? [{ id: 'session-1', state: 'idle', turns: 2 }] : [],
    }),
  }
  const h = harness({ forwarder })
  t.after(h.cleanup)
  await h.handlePanel({ method: 'GET', headers: panelHeaders }, {}, new URL('http://localhost/api/panel/agy/sessions'))
  assert.equal(h.response.status, 200)
  assert.deepEqual(h.response.body.data.sessions, [{ id: 'session-1', state: 'idle', turns: 2 }])

  const denied = harness({ role: 'user', forwarder })
  t.after(denied.cleanup)
  await denied.handlePanel(
    { method: 'GET', headers: panelHeaders },
    {},
    new URL('http://localhost/api/panel/agy/sessions'),
  )
  assert.equal(denied.response.status, 403)
})

test('AGY usage is a CSRF-protected POST that filters CLI fields', async (t) => {
  let calls = 0
  const manager = {
    cachedStatus: () => null,
    cachedModels: () => [],
    loginState: () => ({ active: false, url: null, started_at: null }),
    usage: async () => {
      calls += 1
      return {
        plan: 'Pro',
        remaining: 42,
        project_id: 'private-project',
        access_token: 'secret-token',
        nested: { quota: 10, email: 'alice@example.com' },
      }
    },
  }
  const h = harness({ manager })
  t.after(h.cleanup)
  await h.handlePanel(
    { method: 'POST', headers: { host: 'localhost' } },
    {},
    new URL('http://localhost/api/panel/agy/usage'),
  )
  assert.equal(h.response.status, 403)
  assert.equal(calls, 0)

  await h.handlePanel({ method: 'POST', headers: panelHeaders }, {}, new URL('http://localhost/api/panel/agy/usage'))
  assert.equal(h.response.status, 200)
  assert.equal(calls, 1)
  assert.deepEqual(h.response.body.data.usage, { plan: 'Pro', remaining: 42 })
})

test('AGY login URL is exposed only while login is active', async (t) => {
  let active = false
  const manager = {
    cachedStatus: () => null,
    cachedModels: () => [],
    loginState: () => ({
      active,
      url: active ? 'https://accounts.google.com/o/oauth2/v2/auth?state=private' : null,
      started_at: active ? '2026-12-12T00:00:00.000Z' : null,
    }),
  }
  const h = harness({ manager })
  t.after(h.cleanup)
  await h.handlePanel({ method: 'GET', headers: panelHeaders }, {}, new URL('http://localhost/api/panel/agy/login'))
  assert.deepEqual(h.response.body.data.login, { active: false, url: null, started_at: null })

  active = true
  await h.handlePanel({ method: 'GET', headers: panelHeaders }, {}, new URL('http://localhost/api/panel/agy/login'))
  assert.match(h.response.body.data.login.url, /^https:\/\/accounts\.google\.com\//)
})
