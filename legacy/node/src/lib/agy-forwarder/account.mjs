import { spawn } from 'node:child_process'
import fs from 'node:fs'

import { agyChildEnvironment } from './agy.mjs'
import { MODEL_RE } from './config.mjs'
import { fail, redactSecrets } from './util.mjs'

const STATUS_TIMEOUT_MS = 20_000
const MODEL_TIMEOUT_MS = 45_000
const USAGE_TIMEOUT_MS = 45_000
const LOGIN_URL_TIMEOUT_MS = 45_000
const LOGIN_COMPLETE_TIMEOUT_MS = 120_000
// `agy models` is a full CLI cold start (auth + catalog), so the directory is
// served stale while a background refresh runs instead of blocking a turn.
const MODEL_CACHE_MS = 30 * 60_000
const STATUS_CACHE_MS = 5_000
const MAX_CAPTURE_BYTES = 1024 * 1024
const ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]/g

function cleanOutput(text) {
  return redactSecrets(String(text || '').replace(ANSI_RE, '')).trim()
}

function nowIso() {
  return new Date().toISOString()
}

/**
 * Diagnostic tail for a failed CLI run. OAuth callback URLs carry their
 * authorization code in the query string, and CLI failures sometimes echo
 * bare tokens. Redact both before keeping a short suffix.
 */
export function safeOutputTail(text, max = 400) {
  const cleaned = redactSecrets(String(text || ''))
    .replace(/https?:\/\/[^\s"'<>]+/gi, (url) => {
      try {
        const parsed = new URL(url)
        return `${parsed.origin}${parsed.pathname}`
      } catch {
        return '[url]'
      }
    })
    .replace(/\b(code|access_token|refresh_token|id_token|token|state)=([^\s&"'<>]+)/gi, '$1=[redacted]')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[redacted-token]')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned.length > max ? `...${cleaned.slice(-max)}` : cleaned
}

function runCapture(config, args, { timeoutMs, allowExitCodes = [0] } = {}) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(config.home, { recursive: true, mode: 0o700 })
    const child = spawn(config.agyBin, args, {
      cwd: config.workdir,
      env: {
        ...agyChildEnvironment(config, process.env),
        HOME: config.home,
        AGY_CLI_DISABLE_AUTO_UPDATE: process.env.AGY_CLI_DISABLE_AUTO_UPDATE || '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const stdout = []
    const stderr = []
    let bytes = 0
    let settled = false
    let timer = null
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      fn(value)
    }
    const collect = (target) => (chunk) => {
      if (bytes >= MAX_CAPTURE_BYTES) return
      const text = chunk.toString('utf8')
      bytes += Buffer.byteLength(text, 'utf8')
      target.push(text)
    }
    child.stdout.on('data', collect(stdout))
    child.stderr.on('data', collect(stderr))
    child.once('error', (error) =>
      finish(reject, fail('agy_cli_failed', `cannot start ${config.agyBin}: ${error.message}`, { status: 503 })),
    )
    child.once('close', (code, signal) => {
      const result = {
        code: code ?? null,
        signal: signal || null,
        stdout: cleanOutput(stdout.join('')),
        stderr: cleanOutput(stderr.join('')),
      }
      if (code === 0 || allowExitCodes.includes(code)) finish(resolve, result)
      else {
        finish(
          reject,
          fail('agy_cli_failed', result.stderr || result.stdout || `agy exited with code ${code}`, {
            status: 503,
            details: { code, signal },
          }),
        )
      }
    })
    timer = setTimeout(() => {
      try {
        child.kill('SIGTERM')
      } catch {}
      finish(reject, fail('agy_cli_timeout', `agy ${args.join(' ')} timed out`, { status: 504 }))
    }, timeoutMs)
    timer.unref?.()
  })
}

export function parseAgyModels(text) {
  const models = []
  const seen = new Set()
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || /^fetching\b/i.test(line)) continue
    const first = line.split(/\t|\s{2,}|\s+/)[0]?.replace(/^models\//, '') || ''
    if (!MODEL_RE.test(first) || !first.startsWith('gemini-') || seen.has(first)) continue
    seen.add(first)
    models.push(first)
  }
  return models
}

function parseStatus(stdout, stderr, code) {
  const message = cleanOutput(`${stdout}\n${stderr}`)
  const signedIn = code === 0 || /signed in as/i.test(message)
  const email = /signed in as\s+([^\s()]+@[^\s()]+)/i.exec(message)?.[1] || null
  return { signedIn, email, message, checked_at: nowIso() }
}

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

export class AgyAccountManager {
  constructor({ config, logger = () => {} }) {
    this.config = config
    this.logger = logger
    this.statusCache = null
    this.modelCache = null
    this.modelRefresh = null
    this.login = null
  }

  setConfig(config) {
    if (!config || config === this.config) return
    const previous = this.config
    this.config = config
    if (
      previous?.agyBin !== config.agyBin ||
      previous?.home !== config.home ||
      previous?.proxyId !== config.proxyId
    ) {
      this.cancelLogin()
      this.statusCache = null
      this.modelCache = null
      this.modelRefresh = null
    }
  }

  async status({ force = false } = {}) {
    if (!force && this.statusCache && Date.now() - this.statusCache.at < STATUS_CACHE_MS) {
      return this.statusCache.value
    }
    try {
      const result = await runCapture(this.config, ['login', '--status'], { timeoutMs: STATUS_TIMEOUT_MS })
      const value = parseStatus(result.stdout, result.stderr, result.code)
      this.statusCache = { at: Date.now(), value }
      return value
    } catch (error) {
      const value = {
        signedIn: false,
        email: null,
        message: error?.message || 'agy is unavailable',
        checked_at: nowIso(),
        unavailable: true,
      }
      this.statusCache = { at: Date.now(), value }
      return value
    }
  }

  /** Panel-safe view of the last account probe; never runs the CLI. */
  cachedStatus() {
    if (!this.statusCache) return null
    return { ...this.statusCache.value, cache_age_ms: Math.max(0, Date.now() - this.statusCache.at) }
  }

  async listModels({ force = false } = {}) {
    const cached = this.modelCache
    if (!force && cached && Date.now() - cached.at < MODEL_CACHE_MS) return cached.value
    if (!force && cached) {
      // Serving the stale directory keeps the turn on the fast path; the refresh
      // only matters for models added upstream since the last run.
      this.refreshModels().catch(() => {})
      return cached.value
    }
    return this.refreshModels()
  }

  /** Coalesced `agy models` probe; a cold run costs 5-28s, so never run two. */
  refreshModels() {
    if (this.modelRefresh) return this.modelRefresh
    this.modelRefresh = (async () => {
      try {
        const result = await runCapture(this.config, ['models'], { timeoutMs: MODEL_TIMEOUT_MS })
        const models = parseAgyModels(`${result.stdout}\n${result.stderr}`)
        if (!models.length) {
          throw fail('agy_models_empty', 'agy did not report any Gemini models', { status: 503 })
        }
        this.modelCache = { at: Date.now(), value: models }
        return models
      } finally {
        this.modelRefresh = null
      }
    })()
    return this.modelRefresh
  }

  /** Panel-safe view of the last model directory; never runs the CLI. */
  cachedModels() {
    return this.modelCache ? [...this.modelCache.value] : []
  }

  async usage() {
    const result = await runCapture(this.config, ['usage', '--json'], { timeoutMs: USAGE_TIMEOUT_MS })
    try {
      return JSON.parse(result.stdout)
    } catch {
      throw fail('agy_usage_invalid', 'agy usage output was not valid JSON', { status: 502 })
    }
  }

  loginState() {
    if (!this.login) return { active: false, url: null, started_at: null }
    return { active: true, url: this.login.url, started_at: this.login.startedAt }
  }

  async startLogin({ switchAccount = false } = {}) {
    if (this.login) return { ...this.loginState(), message: 'Login is already in progress' }
    const current = await this.status({}).catch(() => null)
    if (current?.signedIn && !switchAccount) {
      throw fail(
        'agy_login_already_signed_in',
        'an agy account is already signed in; request an account switch explicitly',
        { status: 409 },
      )
    }
    fs.mkdirSync(this.config.home, { recursive: true, mode: 0o700 })
    const child = spawn(this.config.agyBin, ['login', '--no-browser'], {
      cwd: this.config.workdir,
      env: {
        ...agyChildEnvironment(this.config, process.env),
        HOME: this.config.home,
        AGY_CLI_DISABLE_AUTO_UPDATE: process.env.AGY_CLI_DISABLE_AUTO_UPDATE || '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const state = { child, url: null, startedAt: nowIso(), output: '', exit: null }
    this.login = state
    const collect = (chunk) => {
      if (state.output.length > MAX_CAPTURE_BYTES) return
      state.output += cleanOutput(chunk.toString('utf8')) + '\n'
      if (!state.url) {
        const match = /https:\/\/[^\s"'<>]+/i.exec(state.output)
        if (match) state.url = match[0]
      }
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    const exited = new Promise((resolve) => {
      child.once('close', (code, signal) => {
        state.exit = { code, signal }
        resolve(state.exit)
      })
    })
    state.exited = exited
    child.once('error', (error) => {
      state.exit = { error: error.message }
    })
    const deadline = Date.now() + LOGIN_URL_TIMEOUT_MS
    while (!state.url && !state.exit && Date.now() < deadline) await delay(100)
    if (!state.url) {
      if (state.exit) {
        this.login = null
        throw fail('agy_login_failed', safeOutputTail(state.output) || 'agy login exited before printing a URL', {
          status: 502,
        })
      }
      return { ...this.loginState(), message: 'agy is still starting; poll status for the authorization URL' }
    }
    return this.loginState()
  }

  async completeLogin(code) {
    if (!this.login) throw fail('agy_login_not_started', 'start agy login first', { status: 409 })
    const value = String(code || '').trim()
    if (!value || value.length > 16 * 1024 || value.includes('\u0000')) {
      throw fail('invalid_authorization_code', 'authorization code or callback URL is invalid', { status: 400 })
    }
    const state = this.login
    state.child.stdin.write(`${value}\n`)
    const timeout = delay(LOGIN_COMPLETE_TIMEOUT_MS).then(() => {
      throw fail('agy_login_timeout', 'agy login did not finish in time', { status: 504 })
    })
    try {
      const exit = await Promise.race([state.exited, timeout])
      this.login = null
      if (exit?.error || exit?.code !== 0) {
        throw fail('agy_login_failed', 'agy rejected the authorization code', {
          status: 502,
          details: { code: exit?.code ?? null, signal: exit?.signal ?? null },
        })
      }
      this.statusCache = null
      this.modelCache = null
      return await this.status({ force: true })
    } catch (error) {
      if (this.login === state) this.login = null
      try {
        state.child.kill('SIGTERM')
      } catch {}
      throw error
    }
  }

  cancelLogin() {
    if (!this.login) return { active: false }
    const state = this.login
    this.login = null
    try {
      state.child.kill('SIGTERM')
    } catch {}
    return { active: false }
  }

  async logout() {
    this.cancelLogin()
    await runCapture(this.config, ['logout'], { timeoutMs: STATUS_TIMEOUT_MS, allowExitCodes: [0] })
    this.statusCache = null
    this.modelCache = null
    return this.status({ force: true })
  }

  /** Drop cached status and models, e.g. after an account switch. */
  clearCaches() {
    this.statusCache = null
    this.modelCache = null
  }

  close() {
    this.cancelLogin()
  }
}

export function createAgyAccountManager(options) {
  return new AgyAccountManager(options)
}
