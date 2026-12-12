import crypto from 'node:crypto'
import path from 'node:path'

import { AgyProcess, bridgeToolDirectory } from './agy.mjs'
import { McpBridge } from './mcp.mjs'
import { fail, deferred, randomId, sleep, isPlainObject } from './util.mjs'

const TOOL_CALL_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/
const TOOL_SERVER_KEYS = new Set([
  'server_name',
  'servername',
  'mcp_server',
  'mcpserver',
  'mcp_server_name',
  'mcpservername',
  'server',
  'serverid',
])
const TOOL_NAME_KEYS = new Set(['tool_name', 'toolname', 'tool', 'toolid', 'name'])

function inspectToolPayload(payload) {
  const servers = []
  const names = []
  const seen = new Set()
  const visit = (value, depth, parentKey = '') => {
    if (depth > 5 || value == null || typeof value !== 'object' || seen.has(value) || seen.size > 512) return
    seen.add(value)
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1, parentKey)
      return
    }
    for (const [rawKey, child] of Object.entries(value)) {
      const key = rawKey.replace(/[_-]/g, '').toLowerCase()
      if (typeof child === 'string' && TOOL_SERVER_KEYS.has(key)) servers.push(child)
      if (typeof child === 'string' && TOOL_NAME_KEYS.has(key)) names.push(child)
      if (isPlainObject(child) && TOOL_SERVER_KEYS.has(key)) {
        if (typeof child.name === 'string') servers.push(child.name)
        if (typeof child.id === 'string') servers.push(child.id)
      }
      visit(child, depth + 1, key)
    }
  }
  visit(payload, 0)
  return { servers, names }
}

/**
 * One resident conversation: an official agy child plus the MCP bridge that
 * carries its tool calls to the downstream client.
 */
export class Session {
  constructor({ config, key, model, effort = null, shimPath, logger }) {
    this.config = config
    this.key = key
    this.model = model
    this.effort = effort
    this.shimPath = shimPath
    this.logger = logger
    this.id = randomId('ses')
    this.state = 'idle'
    this.leased = false
    this.lastUsed = Date.now()
    this.createdAt = Date.now()
    this.inflight = null
    this.batch = null
    this.batchTimer = null
    this.sink = null
    this.calls = new Map()
    this.printable = []
    this.lastBatchIds = []
    this.closed = false
    this.dead = false
    this.turnCount = 0
    this.stickyTtlMs = null
    this.closePromise = null
    this.bridge = null
    this.agy = null
    this.bridgeToolDirectory = null
  }

  get available() {
    return (
      !this.closed &&
      !this.dead &&
      this.agy?.alive === true &&
      !this.leased &&
      (this.state === 'idle' || this.state === 'awaiting_tools')
    )
  }

  async start() {
    // A dead session can still be inside asynchronous cleanup while the pool
    // starts its replacement. Keep runtime files unique per process object so
    // the old cleanup can never unlink the new bridge socket.
    const runtimeDir = path.join(this.config.socketDir, `a-${process.pid}-${this.id.slice(4)}`)
    this.bridgeToolDirectory = bridgeToolDirectory(path.join(runtimeDir, 'home'))
    const token = randomId('tok')
    // Environment values and the bridge handshake never carry the raw session
    // key, which can contain NUL separators and caller-controlled text.
    const bridgeSession = crypto.createHash('sha256').update(String(this.key)).digest('hex')
    this.bridge = new McpBridge({
      socketDir: runtimeDir,
      logger: this.logger,
      onToolCall: (call) => this.onToolCall(call),
      onClientClosed: ({ calls }) => {
        this.logger('MCP client disconnected with pending tool calls', calls.length)
        this.rejectCalls('MCP client disconnected before supplying tool results')
        this.agy?.failActive(
          fail('mcp_bridge_closed', 'agy MCP client disconnected before the tool batch completed', {
            status: 502,
          }),
        )
      },
      token,
      sessionKey: bridgeSession,
    })
    const socketPath = await this.bridge.listen()
    this.agy = new AgyProcess({
      config: this.config,
      model: this.model,
      effort: this.effort,
      sessionKey: bridgeSession,
      runtimeDir,
      socketPath,
      token,
      shimPath: this.shimPath,
      logger: this.logger,
    })
    this.agy.onGone = () => {
      this.dead = true
      this.closed = true
      this.state = 'closed'
      this.rejectCalls('agy process exited')
      this.bridge?.close().catch(() => {})
      this.agy?.cleanupFiles()
    }
    this.agy.onNativeEvent = ({ kind, payload }) => this.onNativeEvent(kind, payload)
    this.agy.onBeforeResult = () => this.calls.size > 0 || (this.bridge?.pending?.size || 0) > 0
    await this.agy.spawn().catch(async (error) => {
      await this.bridge.close().catch(() => {})
      throw error
    })
    return this
  }

  tryLease() {
    if (!this.available) return false
    this.leased = true
    this.lastUsed = Date.now()
    return true
  }

  release() {
    this.leased = false
    this.lastUsed = Date.now()
  }

  setStickyTtl(ttlMs) {
    if (Number.isSafeInteger(ttlMs) && ttlMs > 0) this.stickyTtlMs = ttlMs
  }

  /**
   * Runs one request against this session. Returns either
   * `{ type: 'result', result }` or `{ type: 'tool_calls', calls }`.
   */
  async run(turn, { onDelta, onNotice, onInit, signal, prompt }) {
    if (this.closed) throw fail('session_closed', 'session is closed', { status: 503 })

    if (this.state === 'awaiting_tools') {
      if (!this.inflight) {
        throw fail('tool_continuation_expired', 'the waiting agy turn is no longer active', { status: 410 })
      }
      if (!turn.toolResults.length) {
        throw fail('tool_results_required', 'this session is waiting for tool results', { status: 409 })
      }
      this.sink = { onDelta, onNotice }
      this.beginSegment()
      try {
        this.submitResults(turn.toolResults)
      } catch (error) {
        this.sink = null
        throw error
      }
      return this.raceSegment(signal)
    }

    if (turn.toolResults.length) {
      throw fail('tool_results_without_pending_call', 'tool results do not match a pending agy tool call', {
        status: 409,
      })
    }
    if (this.state !== 'idle') throw fail('session_busy', 'session is busy', { status: 409 })
    // startTurn owns the final liveness decision: a process that just exited
    // may still have a terminal result buffered for this turn.
    if (!this.agy) throw fail('agy_not_running', 'agy process is not running', { status: 503 })
    if (typeof prompt !== 'string' || !prompt.trim()) throw fail('empty_prompt', 'the prompt is empty', { status: 400 })

    this.sink = { onDelta, onNotice }
    this.bridge.setTools(turn.tools || [])
    this.state = 'running'
    this.turnCount += 1
    this.beginSegment()
    const inflight = this.agy
      .startTurn(prompt, {
        onDelta: (text) => this.sink?.onDelta?.(text),
        onNotice: (notice) => this.sink?.onNotice?.(notice),
        onInit,
      })
      .finally(() => {
        this.inflight = null
        this.state = this.closed || this.dead ? 'closed' : 'idle'
        this.sink = null
        this.clearBatch()
      })
    this.inflight = inflight
    return this.raceSegment(signal)
  }

  beginSegment() {
    this.clearBatch()
    this.batch = deferred()
    this.batch.settled = false
    const original = this.batch
    const wrap = (fn) => (value) => {
      if (original.settled) return
      original.settled = true
      fn(value)
    }
    this.batch.resolve = wrap(this.batch.resolve)
    this.batch.reject = wrap(this.batch.reject)
    if (this.printable.length > 0) this.flushBatch()
  }

  clearBatch() {
    if (this.batchTimer) {
      clearTimeout(this.batchTimer)
      this.batchTimer = null
    }
    this.batch = null
  }

  flushBatch() {
    if (this.batchTimer) {
      clearTimeout(this.batchTimer)
      this.batchTimer = null
    }
    if (!this.batch || this.batch.settled) return
    if (this.printable.length === 0) return
    const calls = this.printable.splice(0)
    this.lastBatchIds = calls.map((call) => call.id)
    this.batch.resolve(calls)
  }

  async raceSegment(signal) {
    if (signal?.aborted) {
      await this.cancel('client disconnected')
      throw fail('cancelled', 'request cancelled', { status: 499 })
    }
    const inflight = this.inflight
    const batch = this.batch
    let onAbort = null
    const aborted = new Promise((_, reject) => {
      if (!signal) return
      onAbort = () => {
        this.cancel('client disconnected').catch(() => {})
        reject(fail('cancelled', 'request cancelled', { status: 499 }))
      }
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      const winner = await Promise.race([
        inflight.then((result) => ({ kind: 'result', result })),
        batch.promise.then((calls) => ({ kind: 'tools', calls })),
        aborted,
      ])
      if (winner.kind === 'result') {
        this.sink = null
        this.clearBatch()
        this.retireOneShot()
        return winner
      }
      this.state = 'awaiting_tools'
      this.sink = null
      this.clearBatch()
      const timer = setTimeout(() => this.expireCalls(), this.config.toolTimeoutMs)
      timer.unref?.()
      this.toolTimer = timer
      return { type: 'tool_calls', calls: winner.calls }
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort)
    }
  }

  onToolCall(call) {
    if (this.closed || this.dead) {
      return Promise.resolve({ content: [{ type: 'text', text: 'agy session is closed' }], isError: true })
    }
    const id = String(call.id)
    if (!TOOL_CALL_ID_RE.test(id)) {
      this.agy?.failActive(fail('agy_invalid_tool_id', 'agy supplied an unusable MCP request id'))
      return Promise.resolve({ content: [{ type: 'text', text: 'invalid tool call id' }], isError: true })
    }
    if (this.calls.has(id)) {
      return Promise.resolve({ content: [{ type: 'text', text: 'duplicate tool call id' }], isError: true })
    }
    const promise = deferred()
    const entry = {
      ...call,
      id,
      resolve: promise.resolve,
      reject: promise.reject,
      promise: promise.promise,
    }
    this.calls.set(id, entry)
    this.printable.push(entry)
    if (this.state === 'running') {
      if (!this.batchTimer) {
        this.batchTimer = setTimeout(() => this.flushBatch(), this.config.toolBatchMs)
        this.batchTimer.unref?.()
      }
    } else {
      this.agy?.failActive(fail('unexpected_tool_call', 'agy requested a tool while no downstream turn was active'))
    }
    return promise.promise
  }

  onNativeEvent(kind, payload) {
    if (this.config.nativeTools === 'observe') {
      this.sink?.onNotice?.({ kind: 'agy_native_event', event: kind, payload })
      return
    }
    if (this.isBridgeToolActivity(kind, payload)) {
      this.sink?.onNotice?.({ kind: 'agy_bridge_tool_event', event: kind })
      return
    }
    this.logger('native tool event on a bridge session', kind)
    this.agy?.failActive(
      fail('agy_native_tool', `agy raised a native ${kind} event; the MCP bridge is not active for this turn`),
    )
  }

  isBridgeToolActivity(kind, payload) {
    const type = String(kind || '').toLowerCase()
    if (type.startsWith('permission_request') || type.startsWith('subagent')) return false
    if (this.isBridgeToolDescriptorRead(payload)) return true
    const inspected = inspectToolPayload(payload)
    if (inspected.servers.some((server) => String(server).trim().toLowerCase() === 'vm2api')) return true
    const rawNames = inspected.names.map((value) => value.trim()).filter(Boolean)
    const declared = this.bridge?.toolNames instanceof Set ? this.bridge.toolNames : new Set()
    for (const raw of rawNames) {
      if (declared.has(raw)) return true
      for (const name of declared) {
        if (
          raw === `mcp__vm2api__${name}` ||
          raw === `mcp_vm2api_${name}` ||
          raw === `mcp__vm2api.${name}` ||
          raw === `vm2api__${name}` ||
          raw === `vm2api:${name}`
        ) {
          return true
        }
      }
    }
    return false
  }

  isBridgeToolDescriptorRead(payload) {
    if (!this.bridgeToolDirectory) return false
    const toolName = String(payload?.tool_name || payload?.tool_info?.name || payload?.name || '').toLowerCase()
    if (toolName !== 'read_file' && toolName !== 'view_file') return false
    const parameters = payload?.tool_info?.parameters || payload?.parameters || {}
    const candidates = [parameters.Path, parameters.path, parameters.file_path, parameters.file]
      .filter((value) => typeof value === 'string' && value.trim())
      .map((value) => path.resolve(value))
    const root = path.resolve(this.bridgeToolDirectory)
    return candidates.some((candidate) => candidate === root || candidate.startsWith(`${root}${path.sep}`))
  }

  submitResults(results) {
    if (this.state !== 'awaiting_tools') {
      throw fail('no_pending_tool_call', 'this session is not waiting for tool results', { status: 409 })
    }
    if (!Array.isArray(results) || results.length === 0) {
      throw fail('invalid_tool_result', 'tool results must be a non-empty array', { status: 400 })
    }
    if (this.lastBatchIds.length === 0) {
      throw fail('no_pending_tool_batch', 'no tool batch is awaiting results', { status: 409 })
    }
    const expected = new Set(this.lastBatchIds)
    const seen = new Set()
    const normalized = []
    for (const result of results) {
      let id = String(result.id || '')
      if (id && expected.has(id) && seen.has(id)) {
        throw fail('duplicate_tool_result', `tool result ${id} was submitted twice`, { status: 400 })
      }
      if (!id || !expected.has(id)) {
        const name = typeof result.name === 'string' ? result.name : ''
        const candidates = name
          ? this.lastBatchIds.filter((candidate) => !seen.has(candidate) && this.calls.get(candidate)?.name === name)
          : []
        if (candidates.length === 1) {
          id = candidates[0]
        } else if (candidates.length > 1) {
          throw fail('ambiguous_tool_result', `tool result name ${name} matches more than one pending call`, {
            status: 409,
          })
        } else {
          throw fail('unknown_tool_result', `no pending tool call ${id || name || '(unnamed)'}`, { status: 409 })
        }
      }
      if (!TOOL_CALL_ID_RE.test(id)) throw fail('invalid_tool_result', 'tool result id is malformed', { status: 400 })
      if (seen.has(id)) throw fail('duplicate_tool_result', `tool result ${id} was submitted twice`, { status: 400 })
      const entry = this.calls.get(id)
      if (!entry || !expected.has(id)) throw fail('unknown_tool_result', `no pending tool call ${id}`, { status: 409 })
      seen.add(id)
      normalized.push({
        id,
        content: String(result.content ?? ''),
        isError: result.isError === true,
      })
    }
    const missing = [...expected].filter((id) => !seen.has(id))
    if (missing.length > 0) {
      throw fail('incomplete_tool_batch', 'not every tool call in the batch was answered', {
        status: 400,
        details: { missing },
      })
    }

    for (const result of normalized) {
      const entry = this.calls.get(result.id)
      this.calls.delete(result.id)
      entry.resolve({ content: [{ type: 'text', text: result.content }], isError: result.isError === true })
    }
    this.lastBatchIds = []
    this.state = 'running'
    if (this.toolTimer) {
      clearTimeout(this.toolTimer)
      this.toolTimer = null
    }
  }

  expireCalls() {
    if (this.state !== 'awaiting_tools') return
    this.logger('tool batch timed out', this.id)
    this.rejectCalls('tool results were not supplied in time')
    this.cancel('tool timeout').catch(() => {})
  }

  rejectCalls(reason) {
    for (const entry of this.calls.values()) {
      entry.resolve({ content: [{ type: 'text', text: reason }], isError: true })
    }
    this.calls.clear()
    this.printable = []
    this.lastBatchIds = []
    if (this.batchTimer) {
      clearTimeout(this.batchTimer)
      this.batchTimer = null
    }
    if (this.toolTimer) {
      clearTimeout(this.toolTimer)
      this.toolTimer = null
    }
  }

  async cancel(reason) {
    this.rejectCalls(reason)
    this.dead = true
    await this.agy?.cancel(reason).catch(() => {})
    await this.bridge?.close().catch(() => {})
    this.agy?.cleanupFiles()
    this.closed = true
    this.state = 'closed'
  }

  async close() {
    if (this.closePromise) return this.closePromise
    this.closePromise = (async () => {
      this.closed = true
      this.dead = true
      this.rejectCalls('session closed')
      this.state = 'closed'
      await this.agy?.kill().catch(() => {})
      await this.bridge?.close().catch(() => {})
      this.agy?.cleanupFiles()
    })()
    return this.closePromise
  }

  retireOneShot() {
    if (this.config.processMode !== 'one-shot' || this.closed || this.dead) return
    // The final result ends this process. Tool continuations are different:
    // they return tool_calls while the same agy turn is still parked, so the
    // session remains available until that turn reaches its final result.
    this.closed = true
    this.state = 'retired'
    this.close().catch((error) => this.logger('one-shot agy cleanup failed', error?.message))
  }
}

/**
 * Bounded pool of resident sessions keyed by conversation. A key is busy while
 * a request holds a lease, so concurrent callers either wait briefly or fail
 * with 429 instead of interleaving two prompts on one agy process.
 */
export class SessionPool {
  constructor({ config, shimPath, logger = () => {} }) {
    this.config = config
    this.shimPath = shimPath
    this.logger = logger
    this.sessions = new Map()
    this.creating = new Map()
    this.closed = false
    this.reaper = setInterval(() => this.reap(), Math.min(60_000, Math.max(5_000, config.sessionTtlMs / 4)))
    this.reaper.unref?.()
  }

  get size() {
    return this.sessions.size
  }

  replaceConfig(config) {
    if (!config || config === this.config) return
    this.config = config
  }

  async acquire({ key, model, effort = null, ttlMs = null, waitMs = this.config.queueWaitMs }) {
    if (this.closed) throw fail('pool_closed', 'session pool is closed', { status: 503 })
    const deadline = Date.now() + Math.max(0, waitMs)
    for (;;) {
      if (this.closed) throw fail('pool_closed', 'session pool is closed', { status: 503 })
      let session = this.sessions.get(key)
      if (session && (session.closed || session.dead || !session.agy?.alive)) {
        this.sessions.delete(key)
        session.close().catch(() => {})
        session = undefined
      }
      if (!session) {
        session = await this.create(key, model, effort, ttlMs)
      }
      session.setStickyTtl(ttlMs)
      if (session.tryLease()) return session
      if (Date.now() >= deadline) {
        throw fail('session_busy', 'the conversation is busy with another request', { status: 429, retryable: true })
      }
      await sleep(50)
    }
  }

  async create(key, model, effort = null, ttlMs = null) {
    const pending = this.creating.get(key)
    if (pending) return pending
    if (this.sessions.size + this.creating.size >= this.config.maxSessions) {
      this.evictOldest()
      if (this.sessions.size + this.creating.size >= this.config.maxSessions) {
        throw fail('session_limit', 'the session pool is full', { status: 429, retryable: true })
      }
    }
    const task = (async () => {
      const session = new Session({
        config: this.config,
        key,
        model,
        effort,
        shimPath: this.shimPath,
        logger: this.logger,
      })
      session.setStickyTtl(ttlMs)
      await session.start().catch((error) => {
        session.close().catch(() => {})
        throw error
      })
      if (this.closed) {
        await session.close().catch(() => {})
        throw fail('pool_closed', 'session pool is closed', { status: 503 })
      }
      this.sessions.set(key, session)
      return session
    })()
    this.creating.set(key, task)
    try {
      return await task
    } finally {
      this.creating.delete(key)
    }
  }

  evictOldest() {
    let oldest = null
    for (const session of this.sessions.values()) {
      if (session.leased) continue
      if (session.closed || session.dead || !session.agy?.alive) {
        this.sessions.delete(session.key)
        session.close().catch(() => {})
        return true
      }
      if (session.state !== 'idle') continue
      if (!oldest || session.lastUsed < oldest.lastUsed) oldest = session
    }
    if (!oldest) return false
    this.sessions.delete(oldest.key)
    oldest.close().catch(() => {})
    return true
  }

  reap() {
    if (this.closed) return
    for (const [key, session] of this.sessions) {
      if (session.closed || session.dead || !session.agy?.alive) {
        this.sessions.delete(key)
        session.close().catch(() => {})
        continue
      }
      if (session.leased) continue
      const ttlMs = Math.min(this.config.sessionTtlMs, session.stickyTtlMs || this.config.sessionTtlMs)
      const cutoff = Date.now() - ttlMs
      if (session.lastUsed > cutoff) continue
      if (session.state !== 'idle') continue
      this.sessions.delete(key)
      session.close().catch(() => {})
    }
  }

  async close() {
    this.closed = true
    clearInterval(this.reaper)
    await Promise.allSettled([...this.creating.values()])
    const sessions = [...this.sessions.values()]
    this.sessions.clear()
    await Promise.all(sessions.map((session) => session.close().catch(() => {})))
  }

  /**
   * Kill every live agy process after an account change (logout or re-login)
   * without closing the pool itself, so the next request starts a fresh one.
   * Parked tool sessions die too: their agy turn no longer belongs to a valid
   * account, so continuing it would be wrong.
   */
  async dropAll() {
    await Promise.allSettled([...this.creating.values()])
    const sessions = [...this.sessions.values()]
    this.sessions.clear()
    await Promise.all(sessions.map((session) => session.close().catch(() => {})))
  }
}

export function normalizeToolResults(body) {
  const raw = Array.isArray(body)
    ? body
    : isPlainObject(body)
      ? (body.tool_results ?? body.toolResults ?? body.results)
      : null
  if (!Array.isArray(raw)) throw fail('invalid_tool_result', 'tool results must be an array', { status: 400 })
  return raw.map((entry) => {
    if (!isPlainObject(entry)) throw fail('invalid_tool_result', 'each tool result must be an object', { status: 400 })
    const id = String(entry.tool_call_id ?? entry.id ?? '')
    const content = typeof entry.content === 'string' ? entry.content : JSON.stringify(entry.content ?? '')
    return { id, content, isError: entry.is_error === true || entry.isError === true }
  })
}
