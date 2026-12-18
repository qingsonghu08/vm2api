import crypto from 'node:crypto'
import path from 'node:path'

import { AgyProcess, bridgeToolDirectory } from './agy.mjs'
import { consumeAgyUsage } from './codecs.mjs'
import { McpBridge } from './mcp.mjs'
import { ResumeStore, conversationDbExists, validConversationId } from './resume-store.mjs'
import { fail, deferred, randomId, sleep, isPlainObject } from './util.mjs'
import { chainContinues } from './session-key.mjs'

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
const NATIVE_TOOL_NAME_RE = /^[A-Za-z0-9_.:()-]{1,128}$/

/** Best-effort, content-free name for an agy native tool event. */
function nativeToolName(payload) {
  const raw = payload?.tool_name ?? payload?.tool_info?.name ?? payload?.name ?? ''
  const name = typeof raw === 'string' ? raw.trim() : ''
  return name && NATIVE_TOOL_NAME_RE.test(name) ? name : ''
}

function cancelledError() {
  return fail('cancelled', 'request cancelled', { status: 499 })
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw cancelledError()
}

function abortable(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(cancelledError())
  let onAbort
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(cancelledError())
    signal.addEventListener('abort', onAbort, { once: true })
  })
  return Promise.race([promise, aborted]).finally(() => {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  })
}

const FOLLOW_UP_USER_TEXT_MAX_BYTES = 32 * 1024

/**
 * Collapses user messages that a client appended after a parked tool result.
 * The size cap keeps a runaway retry loop from growing a single MCP result
 * beyond what agy will consume; an oversized prompt is rejected, never cut.
 */
function followUpUserText(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return ''
  const text = messages
    .map((message) => String(message ?? '').trim())
    .filter(Boolean)
    .join('\n\n')
  if (!text) return ''
  if (Buffer.byteLength(text, 'utf8') > FOLLOW_UP_USER_TEXT_MAX_BYTES) {
    throw fail('tool_follow_up_too_large', 'the user message after a tool result is too large', { status: 400 })
  }
  return text
}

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
  constructor({ config, key, model, effort = null, shimPath, logger, resume = null }) {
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
    // Anonymous identifiers for one logical downstream turn and each of its
    // tool-continuation segments. They only exist so logs can join the HTTP
    // requests of a parked tool turn without carrying conversation content.
    this.turnId = ''
    this.segment = 0
    // Fingerprint of the tool set whose bridge guide is already in this
    // conversation, so the guidance is injected once instead of every turn.
    this.toolGuideSignature = ''
    // Rolling user-turn chain this process has consumed. A later turn must
    // strictly extend it, otherwise the client rewound, edited or compacted
    // history and the process holds a different conversation.
    this.userTurnCount = 0
    this.userTurnHash = ''
    // For a stateless client, the assistant branch is the only way to tell two
    // conversations with the same opening apart. The normalized fingerprint is
    // refreshed after every completed turn and compared on the next acquire.
    this.lastAssistantItems = []
    this.lastAssistantHash = ''
    // Cumulative usage counters reported by this resident process. The cursor
    // belongs to the Session instance: a rebuilt process starts a fresh one,
    // so a smaller first frame is a new baseline, not a counter regression.
    this.usageCursor = null
    // True once the current turn's prompt or tool results reached agy. A
    // client-side validation failure before that point leaves the session
    // reusable; any later failure must retire it.
    this.turnInputAccepted = false
    // API key that owns the conversation, for per-key admission fairness.
    this.tenant = ''
    this.stickyTtlMs = null
    this.closePromise = null
    this.bridge = null
    this.agy = null
    this.bridgeToolDirectory = null
    this.conversationId = ''
    this.resumeConversationId = ''
    this.resumed = false
    this.onBindingInvalidate = null
    if (resume && validConversationId(resume.conversationId)) {
      this.resumed = true
      this.conversationId = resume.conversationId
      this.resumeConversationId = resume.conversationId
      this.turnCount = Math.max(1, Number(resume.turnCount) || 1)
      this.userTurnCount = Math.max(1, Number(resume.userTurnCount) || 1)
      this.userTurnHash = String(resume.userTurnHash || '')
      this.lastAssistantHash = String(resume.lastAssistantHash || '')
      this.toolGuideSignature = String(resume.toolGuideSignature || '')
    }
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
      conversationId: this.resumeConversationId || this.conversationId || null,
    })
    this.agy.onConversationId = (conversationId) => {
      this.conversationId = conversationId
    }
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

  setConversationId(conversationId) {
    const id = typeof conversationId === 'string' ? conversationId.trim() : ''
    if (id) this.conversationId = id
  }

  /**
   * Converts the cumulative usage frame from the resident process into this
   * turn's usage. Callers must invoke this only after a successful final
   * result and before releasing the lease, so concurrent turns cannot
   * interleave cursor updates.
   */
  consumeUsage(raw) {
    const consumed = consumeAgyUsage(raw, this.usageCursor)
    if (!consumed) return null
    this.usageCursor = consumed.cursor
    return consumed.usage
  }

  /**
   * Runs one request against this session. Returns either
   * `{ type: 'result', result }` or `{ type: 'tool_calls', calls }`.
   */
  async run(turn, { onDelta, onNotice, onInit, signal, prompt }) {
    throwIfAborted(signal)
    if (this.closed) throw fail('session_closed', 'session is closed', { status: 503 })
    this.turnInputAccepted = false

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
        throwIfAborted(signal)
        this.submitResults(turn.toolResults, { followingUserMessages: turn.followingUserMessages })
        this.segment += 1
        this.turnInputAccepted = true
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
    throwIfAborted(signal)

    this.sink = { onDelta, onNotice }
    this.bridge.setTools(turn.tools || [])
    this.state = 'running'
    this.turnCount += 1
    this.turnId = randomId('turn')
    this.segment = 1
    this.beginSegment()
    const inflight = this.agy
      .startTurn(prompt, {
        onDelta: (text) => this.sink?.onDelta?.(text),
        onNotice: (notice) => this.sink?.onNotice?.(notice),
        onInit,
        onPromptAccepted: () => {
          this.turnInputAccepted = true
          this.onBindingInvalidate?.()
        },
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
      await this.cancelAfterDisconnect()
      throw fail('cancelled', 'request cancelled', { status: 499 })
    }
    const inflight = this.inflight
    const batch = this.batch
    let onAbort = null
    const aborted = new Promise((_, reject) => {
      if (!signal) return
      onAbort = () => {
        this.cancelAfterDisconnect().catch(() => {})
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
    const event = String(kind || '').toLowerCase()
    if (this.config.nativeTools === 'observe') {
      this.sink?.onNotice?.({ kind: 'agy_native_event', event: kind, payload })
      return
    }
    if (this.isBridgeToolActivity(kind, payload)) {
      this.sink?.onNotice?.({ kind: 'agy_bridge_tool_event', event: kind })
      return
    }
    const tool = nativeToolName(payload)
    // Structured and content-free: enough to tell a native CLI tool from a
    // bridge call, joined to the HTTP turn by the anonymous turn id.
    this.logger('agy native tool event denied', {
      event,
      tool: tool || null,
      turn: this.turnId || null,
      segment: this.segment || null,
      declared: this.bridge?.toolNames instanceof Set ? this.bridge.toolNames.size : 0,
    })
    this.agy?.failActive(
      fail(
        'agy_native_tool',
        `agy raised a native ${event}${tool ? ` (${tool})` : ''} event; tools for this turn run only through the vm2api MCP bridge`,
        { details: { tool: tool || undefined, source: 'agy_native' } },
      ),
    )
  }

  isBridgeToolActivity(kind, payload) {
    const type = String(kind || '').toLowerCase()
    if (type.startsWith('permission_request') || type.startsWith('subagent')) return false
    if (this.isBridgeToolDescriptorRead(payload)) return true
    const inspected = inspectToolPayload(payload)
    const servers = new Set(inspected.servers.map((server) => String(server).trim().toLowerCase()).filter(Boolean))
    // The private bridge is the only MCP server this forwarder configures. An
    // event that names another server is not a bridged call, so it must stay
    // on the deny side even when it also says call_mcp_tool.
    if (servers.size > 0 && !servers.has('vm2api')) return false
    if (servers.has('vm2api')) return true
    const declared = this.bridge?.toolNames instanceof Set ? this.bridge.toolNames : new Set()
    for (const raw of inspected.names) {
      const name = raw.trim()
      if (!name) continue
      // call_mcp_tool is the only meta-tool that reaches an MCP server, and the
      // private bridge is the only configured server unless the operator opts
      // into more. A bare tool name is NOT bridge evidence: agy's native tools
      // share names with downstream declarations (search_web, read_file, ...),
      // and treating those as bridge activity let native tools run upstream.
      if (name === 'call_mcp_tool') return true
      for (const tool of declared) {
        if (
          name === `mcp__vm2api__${tool}` ||
          name === `mcp_vm2api_${tool}` ||
          name === `mcp__vm2api.${tool}` ||
          name === `vm2api__${tool}` ||
          name === `vm2api:${tool}`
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

  submitResults(results, { followingUserMessages = [] } = {}) {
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

    const followUp = followUpUserText(followingUserMessages)
    const carrierId = this.lastBatchIds[this.lastBatchIds.length - 1]

    for (const result of normalized) {
      const entry = this.calls.get(result.id)
      this.calls.delete(result.id)
      const content = [{ type: 'text', text: result.content }]
      if (followUp && result.id === carrierId) {
        // The user kept typing while the tool was running. agy is parked inside
        // the MCP call, so the only channel that reaches the live turn is the
        // tool result itself; append the prompt as a second text block exactly
        // once, on the last call of the batch.
        content.push({
          type: 'text',
          text: `Additional user message received after this tool result:\n${followUp}`,
        })
      }
      entry.resolve({ content, isError: result.isError === true })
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

  /**
   * Downstreams commonly close the socket as soon as the last delta lands, while
   * the terminal result frame is still in flight. Killing the child in that
   * window throws away a warm conversation, so the next request pays a full cold
   * start. Wait out a short grace period and only cancel a turn that is still
   * running (or a tool batch nobody can answer any more).
   */
  async cancelAfterDisconnect() {
    const grace = Math.max(0, Number(this.config.disconnectGraceMs) || 0)
    let settled = false
    const hadInflight = Boolean(this.inflight)
    if (grace > 0) {
      // Wait for the turn to settle instead of sleeping blind: the terminal
      // frame usually lands a few seconds after the last delta, and a settled
      // turn means the conversation is still worth keeping.
      const inflight = this.inflight
      if (inflight) {
        let timer = null
        const timeout = new Promise((resolve) => {
          timer = setTimeout(resolve, grace)
          timer.unref?.()
        })
        await Promise.race([
          inflight.then(
            () => {
              settled = true
            },
            () => {
              settled = false
            },
          ),
          timeout,
        ])
        if (timer) clearTimeout(timer)
      } else {
        await sleep(grace)
      }
    }
    if (this.closed || this.dead) return false
    // A turn that was still running when the client went away has now failed
    // on its own (idle/first-byte timeout) and dropped back to idle. That
    // transcript never produced a downstream result, so it must not stay warm.
    if (hadInflight && !settled) {
      await this.cancel('client disconnected')
      return true
    }
    if (this.state !== 'running' && this.state !== 'awaiting_tools') return false
    // A tool batch that never got its results can never resume; retire it.
    await this.cancel('client disconnected')
    return true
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
  constructor({ config, shimPath, logger = () => {}, startupBarrier = Promise.resolve() }) {
    this.config = config
    this.shimPath = shimPath
    this.logger = logger
    this.resumeStore = new ResumeStore({ file: config.resumeStateFile, logger })
    this.sessions = new Map()
    this.creating = new Map()
    this.creatingTenants = new Map()
    // Account changes invalidate every process that was started before the
    // drop. Creation waits behind this barrier and checks its epoch before it
    // can publish a session, so a spawn that races an account switch cannot
    // survive into the next account.
    this.epoch = 0
    this.dropBarrier = Promise.resolve()
    this.startupBarrier = Promise.resolve(startupBarrier).catch((error) => {
      this.logger('AGY startup cleanup failed', error?.message)
    })
    this.closed = false
    this.counters = {
      created: 0,
      reused: 0,
      evicted: 0,
      expired: 0,
      historyMismatch: 0,
      resumed: 0,
      spawnFailed: 0,
      lastError: null,
      lastSpawnAt: null,
      lastTurnAt: null,
    }
    this.reaper = null
    this.scheduleReaper()
  }

  scheduleReaper() {
    if (this.reaper) clearInterval(this.reaper)
    const period = Math.min(60_000, Math.max(5_000, this.config.sessionTtlMs / 4))
    this.reaper = setInterval(() => this.reap(), period)
    this.reaper.unref?.()
  }

  get size() {
    return this.sessions.size
  }

  replaceConfig(config, { dropSessions = false } = {}) {
    if (!config || config === this.config) return
    if (config.resumeStateFile !== this.resumeStore.file) {
      this.resumeStore = new ResumeStore({ file: config.resumeStateFile, logger: this.logger })
    }
    this.config = config
    this.scheduleReaper()
    if (dropSessions) {
      this.dropAll().catch((error) => this.logger('agy dropAll failed', error?.message))
      return
    }
    // Long-lived child processes read limits from this object, so a panel
    // change to TTL/tool timeouts must reach them without a restart.
    for (const session of this.sessions.values()) session.config = config
    this.trim()
  }

  /** Evicts idle sessions until the pool fits the current max_sessions. */
  trim() {
    if (this.closed) return
    while (this.sessions.size + this.creating.size > this.config.maxSessions) {
      if (!this.evictOldest()) break
    }
  }

  async acquire({
    key,
    model,
    effort = null,
    ttlMs = null,
    tenant = '',
    userTurns = null,
    branchSensitive = false,
    continuation = false,
    waitMs = this.config.queueWaitMs,
    signal = null,
  }) {
    throwIfAborted(signal)
    if (this.closed) throw fail('pool_closed', 'session pool is closed', { status: 503 })
    const deadline = Date.now() + Math.max(0, waitMs)
    for (;;) {
      if (this.closed) throw fail('pool_closed', 'session pool is closed', { status: 503 })
      await abortable(this.startupBarrier, signal)
      throwIfAborted(signal)
      await abortable(this.dropBarrier, signal)
      throwIfAborted(signal)
      if (this.closed) throw fail('pool_closed', 'session pool is closed', { status: 503 })
      let session = this.sessions.get(key)
      if (session && (session.closed || session.dead || !session.agy?.alive)) {
        this.sessions.delete(key)
        session.close().catch(() => {})
        session = undefined
      }
      // A client that rewinds, edits, compacts or forks history still sends a
      // valid conversation id. Reusing the old child would blend two
      // transcripts, so retire it and replay the full history into a fresh
      // process under the same logical session id.
      if (session && userTurns && !(continuation && session.state === 'awaiting_tools')) {
        const compatible = chainContinues({
          previousCount: session.userTurnCount,
          previousHash: session.userTurnHash,
          count: userTurns.count,
          states: userTurns.states,
        })
        const clientAssistant = branchSensitive ? userTurns.assistantStates?.[session.userTurnCount - 1] || '' : ''
        const branchCompatible =
          !branchSensitive || session.userTurnCount === 0 || clientAssistant === (session.lastAssistantHash || '')
        if (!compatible || !branchCompatible) {
          // Never kill a turn another request is streaming, or a tool call the
          // downstream client is still completing. The caller retries once the
          // conversation id is free.
          if (session.leased || session.state !== 'idle') {
            throw fail('session_history_conflict', 'this conversation id is busy with a different history', {
              status: 429,
              retryable: true,
            })
          }
          this.counters.historyMismatch += 1
          this.resumeStore.delete(key)
          this.sessions.delete(key)
          session.close().catch(() => {})
          session = undefined
        }
      }
      if (!session) {
        const resume = this.resumeCandidate({
          key,
          model,
          effort,
          tenant,
          userTurns,
          branchSensitive,
          continuation,
        })
        try {
          session = await this.create(key, model, effort, ttlMs, tenant, resume)
        } catch (error) {
          if (error?.code === 'session_dropped' && Date.now() < deadline) continue
          throw error
        }
      }
      throwIfAborted(signal)
      session.setStickyTtl(ttlMs)
      if (session.tryLease()) {
        if (signal?.aborted) {
          session.release()
          throw cancelledError()
        }
        if (session.turnCount > 0) this.counters.reused += 1
        return session
      }
      if (Date.now() >= deadline) {
        throw fail('session_busy', 'the conversation is busy with another request', { status: 429, retryable: true })
      }
      await abortable(sleep(50), signal)
    }
  }

  async create(key, model, effort = null, ttlMs = null, tenant = '', resume = null) {
    // Wait before registering the task. dropAll snapshots creating tasks and
    // waits for them; a new task that registered here and then waited on the
    // same drop barrier could deadlock the account switch.
    await this.dropBarrier
    if (this.closed) throw fail('pool_closed', 'session pool is closed', { status: 503 })
    const epoch = this.epoch
    const pending = this.creating.get(key)
    if (pending) return pending
    // Admission fairness: one API key cannot consume every resident slot and
    // push another key's warm conversation out of the pool.
    const perKey = Math.max(1, Number(this.config.maxSessionsPerKey) || this.config.maxSessions)
    if (tenant && this.countSessions(tenant) >= perKey) {
      this.evictOldest({ tenant })
      if (this.countSessions(tenant) >= perKey) {
        throw fail('session_limit_per_key', 'this API key already holds the maximum number of resident conversations', {
          status: 429,
          retryable: true,
        })
      }
    }
    if (this.sessions.size + this.creating.size >= this.config.maxSessions) {
      this.evictOldest()
      if (this.sessions.size + this.creating.size >= this.config.maxSessions) {
        throw fail('session_limit', 'the session pool is full', { status: 429, retryable: true })
      }
    }
    const task = (async () => {
      if (epoch !== this.epoch) {
        throw fail('session_dropped', 'the session pool changed while this session was starting', {
          status: 503,
          retryable: true,
        })
      }
      const session = new Session({
        config: this.config,
        key,
        model,
        effort,
        shimPath: this.shimPath,
        logger: this.logger,
        resume,
      })
      session.tenant = tenant
      session.setStickyTtl(ttlMs)
      session.onBindingInvalidate = () => {
        this.resumeStore.delete(key)
      }
      if (resume) this.counters.resumed += 1
      const spawnStartedAt = Date.now()
      await session.start().catch((error) => {
        this.counters.spawnFailed += 1
        this.counters.lastError = error?.code || error?.message || 'spawn_failed'
        session.close().catch(() => {})
        throw error
      })
      if (this.closed || epoch !== this.epoch) {
        await session.close().catch(() => {})
        if (this.closed) throw fail('pool_closed', 'session pool is closed', { status: 503 })
        throw fail('session_dropped', 'the session pool changed while this session was starting', {
          status: 503,
          retryable: true,
        })
      }
      session.spawnMs = Date.now() - spawnStartedAt
      this.sessions.set(key, session)
      this.counters.created += 1
      this.counters.lastSpawnAt = Date.now()
      return session
    })()
    this.creating.set(key, task)
    this.creatingTenants.set(key, tenant)
    try {
      return await task
    } finally {
      this.creating.delete(key)
      this.creatingTenants.delete(key)
    }
  }

  resumeCandidate({
    key,
    model,
    effort = null,
    tenant = '',
    userTurns = null,
    branchSensitive = false,
    continuation = false,
  }) {
    if (!this.config.resumeEnabled) return null
    const record = this.resumeStore.get(key)
    if (!record) return null
    const discard = () => {
      this.resumeStore.delete(key)
      return null
    }
    if (!validConversationId(record.conversationId)) return discard()
    if (record.model !== model || (record.effort ?? null) !== (effort ?? null)) return discard()
    if (tenant && record.tenant && record.tenant !== tenant) return discard()
    // A parked MCP tool call belongs to the dead process; a new process cannot
    // answer it, so only a fresh top-level turn may resume the conversation.
    if (continuation) return null
    if (!userTurns) return null
    if (
      !chainContinues({
        previousCount: record.userTurnCount,
        previousHash: record.userTurnHash,
        count: userTurns.count,
        states: userTurns.states,
      })
    ) {
      return discard()
    }
    if (branchSensitive) {
      const clientAssistant = userTurns.assistantStates?.[record.userTurnCount - 1] || ''
      if (record.userTurnCount > 0 && clientAssistant !== (record.lastAssistantHash || '')) return discard()
    }
    if (!conversationDbExists(this.config.home, record.conversationId)) return discard()
    return record
  }

  remember(session) {
    if (!session || !this.config.resumeEnabled) return
    if (!validConversationId(session.conversationId)) return
    if (!(session.turnCount > 0 && session.userTurnCount > 0)) return
    this.resumeStore.set(session.key, {
      conversationId: session.conversationId,
      model: session.model,
      effort: session.effort ?? null,
      tenant: session.tenant || '',
      turnCount: session.turnCount,
      userTurnCount: session.userTurnCount,
      userTurnHash: session.userTurnHash || '',
      lastAssistantHash: session.lastAssistantHash || '',
      toolGuideSignature: session.toolGuideSignature || '',
    })
  }

  countSessions(tenant) {
    let count = 0
    for (const session of this.sessions.values()) {
      if (session.closed || session.dead) continue
      if (session.tenant === tenant) count += 1
    }
    for (const pendingTenant of this.creatingTenants.values()) {
      if (pendingTenant === tenant) count += 1
    }
    return count
  }

  evictOldest({ tenant = '' } = {}) {
    const byTenant = new Map()
    const candidates = []
    for (const session of this.sessions.values()) {
      if (session.closed || session.dead || !session.agy?.alive) {
        this.sessions.delete(session.key)
        session.close().catch(() => {})
        return true
      }
      if (session.leased || session.state !== 'idle') continue
      byTenant.set(session.tenant, (byTenant.get(session.tenant) || 0) + 1)
      candidates.push(session)
    }
    const pool = tenant ? candidates.filter((session) => session.tenant === tenant) : candidates
    if (pool.length === 0) return false
    // Prefer evicting a slot held by whichever key holds the most sessions,
    // then the least recently used conversation within that key.
    pool.sort((left, right) => {
      const leftCount = byTenant.get(left.tenant) || 0
      const rightCount = byTenant.get(right.tenant) || 0
      if (leftCount !== rightCount) return rightCount - leftCount
      return left.lastUsed - right.lastUsed
    })
    const victim = pool[0]
    this.sessions.delete(victim.key)
    this.counters.evicted += 1
    victim.close().catch(() => {})
    return true
  }

  async discard(session) {
    if (!session) return
    if (this.sessions.get(session.key) === session) this.sessions.delete(session.key)
    await session.close().catch(() => {})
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
      this.counters.expired += 1
      session.close().catch(() => {})
    }
  }

  /** Redacted snapshot for the panel: no session keys, callers or prompts. */
  stats() {
    const now = Date.now()
    const sessions = []
    for (const session of this.sessions.values()) {
      sessions.push({
        id: session.id,
        model: session.model,
        effort: session.effort || null,
        state: session.closed || session.dead ? 'closed' : session.state,
        leased: session.leased === true,
        turns: session.turnCount,
        idle_ms: Math.max(0, now - session.lastUsed),
        age_ms: Math.max(0, now - session.createdAt),
        tenant: session.tenant ? crypto.createHash('sha256').update(session.tenant).digest('hex').slice(0, 8) : null,
      })
    }
    sessions.sort((left, right) => right.age_ms - left.age_ms)
    return {
      max_sessions: this.config.maxSessions,
      max_sessions_per_key: this.config.maxSessionsPerKey ?? this.config.maxSessions,
      session_ttl_seconds: Math.round(this.config.sessionTtlMs / 1000),
      process_mode: this.config.processMode,
      live: sessions.filter((session) => session.state !== 'closed').length,
      leased: sessions.filter((session) => session.leased).length,
      awaiting_tools: sessions.filter((session) => session.state === 'awaiting_tools').length,
      counters: { ...this.counters },
      sessions,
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
  dropAll() {
    const run = this.dropBarrier.then(async () => {
      this.epoch += 1
      this.resumeStore.clear()
      await Promise.allSettled([...this.creating.values()])
      const sessions = [...this.sessions.values()]
      this.sessions.clear()
      await Promise.all(sessions.map((session) => session.close().catch(() => {})))
    })
    this.dropBarrier = run.catch(() => {})
    return run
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
