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

test('AGY status remains available before installation and reports installer state', async (t) => {
  const installer = {
    status: async () => installStatus,
    startInstall() {
      throw new Error('not used')
    },
  }
  const h = harness({ installer })
  t.after(h.cleanup)
  await h.handlePanel({ method: 'GET', headers: {} }, {}, new URL('http://localhost/api/panel/agy/status'))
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
  await h.handlePanel({ method: 'POST', headers: {} }, {}, new URL('http://localhost/api/panel/agy/install'))
  assert.equal(h.response.status, 202)
  assert.deepEqual(h.response.body.data.job, job)
})

test('AGY install endpoints reject non-admin users', async (t) => {
  const h = harness({
    role: 'user',
    installer: { status: async () => installStatus, startInstall: () => ({}) },
  })
  t.after(h.cleanup)
  await h.handlePanel({ method: 'POST', headers: {} }, {}, new URL('http://localhost/api/panel/agy/install'))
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
  await h.handlePanel({ method: 'GET', headers: {} }, {}, new URL('http://localhost/api/panel/agy/runtime'))
  assert.equal(h.response.status, 200)
  assert.deepEqual(h.response.body.data.effective, {
    process_mode: 'one-shot',
    history_mode: 'auto',
    session_ttl_seconds: 1800,
    max_sessions: 8,
  })
})

test('AGY runtime settings reject an invalid mode combination', async (t) => {
  const h = harness({
    forwarderConfig: runtimeConfig,
    applyAgyRuntimeSettings: async () => runtimeConfig,
    body: { process_mode: 'one-shot', history_mode: 'delta' },
  })
  t.after(h.cleanup)
  await h.handlePanel({ method: 'PUT', headers: {} }, {}, new URL('http://localhost/api/panel/agy/runtime'))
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
  await h.handlePanel({ method: 'PUT', headers: {} }, {}, new URL('http://localhost/api/panel/agy/runtime'))
  assert.equal(h.response.status, 200)
  assert.deepEqual(applied, {
    process_mode: 'resident',
    history_mode: 'auto',
    session_ttl_seconds: 3600,
    max_sessions: 16,
  })
  assert.equal(h.response.body.data.effective.max_sessions, 16)
})

