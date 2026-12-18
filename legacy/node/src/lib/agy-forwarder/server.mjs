import crypto from 'node:crypto'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { MODEL_RE } from './config.mjs'
import {
  geminiFinishReason,
  geminiUsage,
  openAIFinishReason,
  openAIToolCalls,
  openAIUsage,
  parseGemini,
  parseOpenAI,
  renderPrompt,
  sseEvent,
  extractToolContinuation,
  normalizeEffortLevel,
  toolSignature,
} from './codecs.mjs'
import { SessionPool } from './session.mjs'
import { reapOrphanedAgySessions } from './agy.mjs'
import {
  assistantBranchFingerprint,
  assistantItemFromParts,
  resolveSessionKey,
  userTurnHashWithAssistant,
  userTurnChain,
} from './session-key.mjs'
import { ForwarderError, errorBody, fail, randomId } from './util.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_SHIM = path.join(HERE, 'shim.mjs')
const SESSION_HEADER = 'x-vm2api-session-id'
const GEMINI_GENERATE_RE = /^\/(v1beta|v1)\/models\/([^/:]+):(generateContent|streamGenerateContent)$/
const GEMINI_MODEL_RE = /^\/(v1beta|v1)\/models\/([^/:]+)$/

function sendJson(res, status, body, headers = {}) {
  if (res.writableEnded || res.destroyed) return
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    ...headers,
  })
  res.end(payload)
}

function googleStatus(status) {
  if (status === 400) return 'INVALID_ARGUMENT'
  if (status === 401) return 'UNAUTHENTICATED'
  if (status === 403) return 'PERMISSION_DENIED'
  if (status === 404) return 'NOT_FOUND'
  if (status === 409) return 'ABORTED'
  if (status === 413) return 'INVALID_ARGUMENT'
  if (status === 429) return 'RESOURCE_EXHAUSTED'
  if (status === 499) return 'CANCELLED'
  if (status === 503 || status === 502) return 'UNAVAILABLE'
  if (status === 504) return 'DEADLINE_EXCEEDED'
  return status >= 500 ? 'INTERNAL' : 'FAILED_PRECONDITION'
}

function sendError(res, error, protocol, headers = {}) {
  const status = Number.isInteger(error?.status) ? error.status : 502
  const code = error?.code || 'forwarder_error'
  const message = error?.message || 'forwarder request failed'
  if (protocol === 'gemini') {
    const details = error?.details ?? { reason: code }
    return sendJson(res, status, { error: { code: status, message, status: googleStatus(status), details } }, headers)
  }
  return sendJson(
    res,
    status,
    {
      error: {
        message,
        type: status >= 400 && status < 500 ? 'invalid_request_error' : 'api_error',
        param: null,
        code,
        ...(error?.details === undefined ? {} : { details: error.details }),
      },
    },
    headers,
  )
}

function sendStreamError(res, error, protocol, { geminiSse = false, geminiJsonState = null } = {}) {
  if (res.writableEnded || res.destroyed) return
  if (protocol === 'gemini') {
    const payload = {
      error: {
        code: Number.isInteger(error?.status) ? error.status : 502,
        message: error?.message || 'failed',
        status: googleStatus(Number.isInteger(error?.status) ? error.status : 502),
        details: error?.details ?? { reason: error?.code || 'forwarder_error' },
      },
    }
    if (geminiSse) res.write(sseEvent(payload))
    else if (geminiJsonState?.opened) res.write(`,\r\n${JSON.stringify(payload)}`)
    else res.write(JSON.stringify(payload))
  } else {
    res.write(
      sseEvent({
        error: {
          message: error?.message || 'failed',
          type: 'api_error',
          param: null,
          code: error?.code || 'forwarder_error',
        },
      }),
    )
    res.write('data: [DONE]\n\n')
  }
  res.end()
}

function readJson(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0
    let tooLarge = false
    const chunks = []
    const onData = (chunk) => {
      if (tooLarge) return
      size += chunk.length
      if (size > limit) {
        tooLarge = true
        chunks.length = 0
        reject(fail('request_too_large', 'request body exceeds the configured limit', { status: 413 }))
        req.resume()
        return
      }
      chunks.push(chunk)
    }
    const onEnd = () => {
      if (tooLarge) return
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve(text ? JSON.parse(text) : {})
      } catch {
        reject(fail('invalid_json', 'request body is not valid JSON', { status: 400 }))
      }
    }
    const onAbort = () => reject(fail('cancelled', 'client disconnected', { status: 499 }))
    const onError = (error) => reject(error)
    req.on('data', onData)
    req.once('end', onEnd)
    req.once('aborted', onAbort)
    req.once('error', onError)
  })
}

function notifyInboundBody(requestOptions, body) {
  try {
    requestOptions?.onInboundBody?.(body)
  } catch {}
}

function sameSecret(left, right) {
  const a = Buffer.from(String(left || ''), 'utf8')
  const b = Buffer.from(String(right || ''), 'utf8')
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b)
}

function requestToken(req, url) {
  const authorization = String(req.headers.authorization || '')
  const bearer = /^Bearer\s+(.+)$/i.exec(authorization)?.[1]
  return String(
    bearer || req.headers['x-goog-api-key'] || req.headers['x-api-key'] || url.searchParams.get('key') || '',
  ).trim()
}

function tokenIdentity(token) {
  if (!token) return 'anonymous'
  return crypto.createHash('sha256').update(token).digest('hex').slice(0, 24)
}

function isLoopback(req) {
  const address = String(req.socket?.remoteAddress || '')
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function authenticate(req, url, config) {
  if (config.allowAnonymous && isLoopback(req)) return { tokenId: 'anonymous' }
  const token = requestToken(req, url)
  if (!sameSecret(token, config.token)) {
    throw fail('unauthorized', 'missing or invalid API token', { status: 401 })
  }
  return { tokenId: tokenIdentity(token) }
}

function configuredModels(config) {
  if (config.models?.length) return config.models
  return config.model ? [config.model] : []
}

const EFFORT_SUFFIXES = Object.freeze(['-low', '-medium', '-high', '-xhigh', '-max', '-none'])

function modelBase(name) {
  if (typeof name !== 'string') return name
  for (const suffix of EFFORT_SUFFIXES) {
    if (name.endsWith(suffix)) return name.slice(0, -suffix.length)
  }
  return name
}

function requestEffort(protocol, body) {
  let raw = null
  if (protocol === 'gemini') {
    const generation = body?.generationConfig ?? body?.generation_config
    const thinking = generation?.thinkingConfig ?? generation?.thinking_config
    raw = thinking?.thinkingLevel ?? thinking?.thinking_level ?? null
  } else {
    const reasoning = body?.reasoning
    raw = body?.reasoning_effort ?? (reasoning && typeof reasoning === 'object' ? reasoning.effort : null) ?? null
  }
  const level = normalizeEffortLevel(raw)
  return typeof level === 'string' ? level : null
}

/**
 * Clients that split a tiered slug into base model + effort send only the base
 * name and carry the tier in `thinkingLevel` / `reasoning_effort`. Resolve it
 * back to the matching configured tier, e.g. `gemini-4-hydrogen` + `high`
 * routes to `gemini-4-hydrogen-high`.
 */
function resolveModelAlias(config, requested, effort = null, models = null) {
  const configured = Array.isArray(models) && models.length ? models : configuredModels(config)
  if (configured.includes(requested)) return requested

  const matches = configured.filter((model) => EFFORT_SUFFIXES.some((suffix) => model === `${requested}${suffix}`))
  if (!matches.length) return requested

  if (effort) {
    const exact = `${requested}-${effort}`
    if (configured.includes(exact)) return exact
  }
  if (matches.length === 1) return matches[0]

  // Without an explicit tier, medium is the documented default for tiered
  // Gemini models. Fall back through the cheaper/lower tiers when it is absent.
  for (const suffix of ['-medium', '-low', '-high', '-xhigh', '-max', '-none']) {
    const candidate = `${requested}${suffix}`
    if (configured.includes(candidate)) return candidate
  }
  return requested
}

function assertModel(config, model) {
  if (typeof model !== 'string' || !MODEL_RE.test(model)) {
    throw fail('invalid_model', 'model is not a valid agy model slug', { status: 400 })
  }
  const models = configuredModels(config)
  if (models.length && !models.includes(model)) {
    throw fail('model_not_found', `model ${model} is not enabled on this gateway`, { status: 404 })
  }
}

function requestAbort(req, res) {
  const controller = new AbortController()
  const abort = () => {
    // A client can disappear after the socket is destroyed but before the
    // response is marked ended. That still has to cancel the agy turn; only a
    // response that already finished normally is safe to ignore.
    if (!res.writableEnded) controller.abort()
  }
  req.once('aborted', abort)
  res.once('close', abort)
  return controller
}

function openAIModelList(config) {
  return {
    object: 'list',
    data: configuredModels(config).map((id) => ({
      id,
      object: 'model',
      created: 0,
      owned_by: 'google-antigravity',
    })),
  }
}

function googleModelEntry(id) {
  return {
    name: `models/${id}`,
    baseModelId: id,
    displayName: id,
    supportedGenerationMethods: ['generateContent', 'streamGenerateContent'],
  }
}

function googleModelList(config) {
  return { models: configuredModels(config).map(googleModelEntry) }
}

function normalizedModelValue(value) {
  if (typeof value !== 'string') return value
  return value.startsWith('models/') ? value.slice('models/'.length) : value
}

function applyGeminiPathModel(body, model, requested = null) {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const current = normalizedModelValue(body.model)
    if (current != null && current !== model && current !== requested) {
      // AGY clients keep their default tier in body.model (e.g. `-low`) while
      // the real tier arrives separately as thinkingLevel. Accept the request
      // as long as it targets the same base model; the resolved tier wins.
      const sameBase =
        modelBase(current) === modelBase(model) ||
        (typeof requested === 'string' && modelBase(current) === modelBase(requested))
      if (!sameBase) {
        throw fail('model_mismatch', 'body.model does not match the model path', { status: 400 })
      }
    }
    return { ...body, model }
  }
  return body
}

function ensureTurnSucceeded(result) {
  if (result.status === 'SUCCESS') return
  const message = result.error || `agy completed with status ${result.status}`
  const status = result.status === 'CANCELED' || result.status === 'INTERRUPTED' ? 499 : 502
  throw fail('agy_result_error', message, { status, details: { status: result.status } })
}

function geminiParts(text, calls) {
  const parts = []
  if (text) parts.push({ text })
  for (const call of calls) {
    parts.push({
      functionCall: {
        id: call.id,
        name: call.name,
        args: call.arguments ?? {},
      },
    })
  }
  return parts
}

function publicSessionHeaders(sessionId, requestId) {
  return {
    [SESSION_HEADER]: String(sessionId || ''),
    'x-request-id': requestId,
  }
}

function parseTurn({ body, config, model, protocol, logger }) {
  const turn = protocol === 'gemini' ? parseGemini(body, config, model) : parseOpenAI(body, config)
  assertModel(config, turn.model)
  if (turn.model !== model) {
    throw fail('model_mismatch', 'request model does not match the selected route', { status: 400 })
  }
  if (config.generationControls === 'reject') assertNoUnbridgedGeneration(turn)
  for (const warning of turn.toolWarnings || []) logger?.('agy tool policy', warning)
  if (Number(turn.systemDroppedChars) > 0) {
    logger?.(
      'agy system policy',
      `dropped ${turn.systemDroppedChars} chars of the downstream native system prompt; agy renders its own copy`,
    )
  }
  return turn
}

function assertNoUnbridgedGeneration(turn) {
  const fields = [...(turn.unsupportedControls || [])]
  if (turn.maxTokens != null) fields.push('max_tokens/maxOutputTokens')
  if (turn.temperature != null) fields.push('temperature')
  if (turn.topP != null) fields.push('top_p/topP')
  if (Array.isArray(turn.stop) && turn.stop.length > 0) fields.push('stop/stopSequences')
  if (fields.length === 0) return
  throw fail(
    'unsupported_generation_control',
    'agy streaming stdin cannot carry generation controls without changing the official request path',
    { status: 400, details: { fields } },
  )
}

function decodeModelSegment(raw) {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw fail('invalid_model', 'model path contains invalid URL encoding', { status: 400 })
  }
}

function protocolForUrl(url) {
  return url.pathname.startsWith('/v1beta/') || GEMINI_GENERATE_RE.test(url.pathname) ? 'gemini' : 'openai'
}

/**
 * Creates the standalone agy OAuth forwarder. It never contacts Google
 * directly; the only inference path is the official agy child process.
 */
export function createAgyForwarder({
  config: initialConfig,
  logger = () => {},
  shimPath = DEFAULT_SHIM,
  modelCatalog = null,
  authorizeModel = null,
  onUsage = null,
}) {
  let config = initialConfig
  const startupBarrier = reapOrphanedAgySessions(config.socketDir, { logger })
  const pool = new SessionPool({ config, shimPath, logger, startupBarrier })

  function catalogFor(requestOptions) {
    return requestOptions?.modelCatalog || modelCatalog
  }

  function usageSink(requestOptions) {
    return requestOptions?.onUsage || onUsage
  }

  async function availableModels(requestOptions = {}) {
    const catalog = catalogFor(requestOptions)
    if (!catalog) return configuredModels(config)
    let models
    try {
      models = await catalog.list()
    } catch (error) {
      throw fail('agy_model_catalog_unavailable', 'the agy model catalog could not be read', {
        status: 503,
        details: { reason: error?.code || 'catalog_error' },
      })
    }
    return Array.isArray(models) ? models : []
  }

  async function assertAvailableModel(model, requestOptions = {}) {
    assertModel(config, model)
    // The catalog hook may itself be filtered by the key allow-list. Enforce
    // the key's own model permission first so an empty or narrowed catalog can
    // never turn into a permission bypass.
    const authorize = requestOptions?.authorizeModel || authorizeModel
    if (typeof authorize === 'function' && (await authorize(model)) === false) {
      throw fail('api_key_model_not_allowed', `this API key is not allowed to use model ${model}`, {
        status: 400,
        details: { param: 'model', reason: 'api_key_model_not_allowed' },
      })
    }
    if (!catalogFor(requestOptions)) return
    const models = await availableModels(requestOptions)
    if (!models.length) {
      throw fail('agy_model_catalog_empty', 'the agy account reports no usable Gemini models', { status: 503 })
    }
    if (!models.includes(model)) {
      throw fail('model_not_found', `model ${model} is not enabled on this gateway`, { status: 404 })
    }
  }

  async function resolveRequestedModel(requested, effort, requestOptions = {}) {
    const configured = configuredModels(config)
    if (configured.length) return resolveModelAlias(config, requested, effort, configured)
    let models = []
    try {
      models = await availableModels(requestOptions)
    } catch {}
    return resolveModelAlias(config, requested, effort, models)
  }

  async function recordUsage(detail, requestOptions = {}) {
    const sink = usageSink(requestOptions)
    if (typeof sink !== 'function') return
    try {
      await sink(detail)
    } catch (error) {
      logger('usage recording failed', error?.message || String(error))
    }
  }

  async function runTurn({
    turn,
    body,
    requestHeaders,
    tokenId,
    model,
    sessionKey,
    onDelta,
    onConversation,
    signal,
    timing = null,
  }) {
    const branchSensitive = sessionKey.source === 'stateless'
    const turns = userTurnChain(body, { includeAssistant: branchSensitive })
    const continuation = extractToolContinuation(turn)
    const toolResults = continuation.toolResults
    const followingUserMessages = continuation.followingUserMessages
    const acquireStartedAt = Date.now()
    const session = await pool.acquire({
      key: sessionKey.key,
      model,
      effort: turn.effort ?? null,
      ttlMs: sessionKey.ttlMs,
      tenant: tokenId,
      userTurns: turns,
      branchSensitive,
      continuation: toolResults.length > 0,
      signal,
    })
    const queueMs = Date.now() - acquireStartedAt
    const reused = session.turnCount > 0
    const spawnMs = session.spawnMs ?? null
    let firstDeltaAt = 0
    let failureCode = null
    // Settlement stage of this HTTP segment: `pending_tool` when agy parked the
    // turn on a bridged tool call, `settled` after a final frame that carried
    // usage, `missing_usage` after a final frame without one, `failed` on error.
    let settlementStage = null
    let released = false
    const release = () => {
      if (released) return
      released = true
      session.release()
    }
    try {
      const isContinuation = toolResults.length > 0 && session.state === 'awaiting_tools'
      const resident = config.processMode === 'resident'
      const tools = turn.toolChoice === 'none' ? [] : turn.tools
      // The bridge guide is injected once per tool set and then lives in the
      // conversation, so the prompt prefix stays cache-stable across turns.
      const toolsSignature = tools.length > 0 ? toolSignature(tools) : ''
      const includeToolGuide = tools.length > 0 && session.toolGuideSignature !== toolsSignature
      const prompt = isContinuation
        ? ''
        : renderPrompt(turn, {
            mode: resident ? config.historyMode : 'replay',
            hasSession: resident && session.turnCount > 0,
            toolGuide: includeToolGuide,
            maxReplayBytes: config.maxReplayBytes,
          })
      const text = []
      let textBytes = 0
      let overflow = false
      const collectDelta = (delta) => {
        if (overflow) return
        if (!firstDeltaAt) firstDeltaAt = Date.now()
        textBytes += Buffer.byteLength(delta, 'utf8')
        if (textBytes > config.maxTextBytes) {
          overflow = true
          session.cancel('agy response exceeded the configured text limit').catch(() => {})
          return
        }
        text.push(delta)
        onDelta?.(delta)
      }
      let result
      const previousUserTurnCount = session.userTurnCount
      try {
        result = await session.run(
          {
            tools,
            toolResults: isContinuation ? toolResults : [],
            followingUserMessages: isContinuation ? followingUserMessages : [],
          },
          {
            signal,
            prompt,
            onDelta: collectDelta,
            onNotice: (notice) => logger('agy notice', notice?.kind || 'unknown'),
            onInit: (init) => {
              if (init?.conversation_id) {
                const conversationId = String(init.conversation_id)
                session.setConversationId(conversationId)
                onConversation?.(conversationId)
              }
            },
          },
        )
      } catch (error) {
        if (overflow) {
          throw fail('agy_output_too_large', 'agy response exceeded the configured text limit', {
            status: 502,
          })
        }
        throw error
      }
      if (tools.length > 0) session.toolGuideSignature = toolsSignature
      if (overflow) {
        throw fail('agy_output_too_large', 'agy response exceeded the configured text limit', { status: 502 })
      }
      if (result.type === 'tool_calls') {
        settlementStage = 'pending_tool'
        session.userTurnCount = turns.count
        session.lastAssistantItems = [assistantItemFromParts({ text: text.join(''), calls: result.calls })].filter(
          Boolean,
        )
        session.lastAssistantHash = assistantBranchFingerprint(session.lastAssistantItems)
        session.userTurnHash = branchSensitive
          ? userTurnHashWithAssistant(turns, session.lastAssistantItems)
          : turns.hash
        pool.counters.lastTurnAt = Date.now()
        return {
          type: 'tool_calls',
          calls: result.calls,
          text: text.join(''),
          sessionId: sessionKey.sessionId,
          stage: settlementStage,
          turn_id: session.turnId,
          segment: session.segment,
        }
      }
      ensureTurnSucceeded(result.result)
      const usage = session.consumeUsage(result.result.usage)
      settlementStage = usage ? 'settled' : 'missing_usage'
      session.userTurnCount = turns.count
      const finalAssistant = assistantItemFromParts({ text: text.join(''), calls: [] })
      session.lastAssistantItems = [
        // Gemini represents a functionResponse as a user turn. In that case
        // the client's assistant branch for the completed turn contains only
        // the final text, not the earlier functionCall. OpenAI tool messages
        // do not advance the user-turn count, so their branch keeps both.
        ...(isContinuation && turns.count === previousUserTurnCount ? session.lastAssistantItems : []),
        finalAssistant,
      ].filter(Boolean)
      session.lastAssistantHash = assistantBranchFingerprint(session.lastAssistantItems)
      session.userTurnHash = branchSensitive ? userTurnHashWithAssistant(turns, session.lastAssistantItems) : turns.hash
      pool.remember(session)
      pool.counters.lastTurnAt = Date.now()
      return {
        type: 'result',
        text: text.join(''),
        usage,
        status: result.result.status,
        sessionId: sessionKey.sessionId,
        stage: settlementStage,
        turn_id: session.turnId,
        segment: session.segment,
      }
    } catch (error) {
      failureCode = error?.code || 'error'
      settlementStage = 'failed'
      // The prompt may already have reached agy even when this HTTP turn failed
      // after that point. Keeping the process would let a retry replay the same
      // turn into a transcript whose userTurnCount was never advanced.
      // A cancelled turn is retired by cancelAfterDisconnect: it keeps the
      // resident process when the agy turn already settled, and kills it when the
      // turn is still running. Discarding here would undo that grace period.
      if (error?.code !== 'cancelled' && (session.turnInputAccepted || !reused)) await pool.discard(session)
      if (error && typeof error === 'object') error.sessionId = sessionKey.sessionId
      throw error
    } finally {
      release()
      // Only abnormal segments get their own line; every segment already
      // reports `stage` through the timing record when it is enabled.
      if (settlementStage && settlementStage !== 'settled') {
        logger('agy turn settlement', {
          turn_id: session.turnId || null,
          segment: session.segment || null,
          stage: settlementStage,
          model,
        })
      }
      if (timing) {
        const endedAt = Date.now()
        logger('agy turn timing', {
          total_ms: endedAt - (timing.at || acquireStartedAt),
          body_ms: timing.body_ms ?? null,
          model_ms: timing.model_ms ?? null,
          prepare_ms: acquireStartedAt - (timing.at || acquireStartedAt),
          queue_ms: queueMs,
          spawn_ms: spawnMs,
          first_delta_ms: firstDeltaAt ? firstDeltaAt - acquireStartedAt : null,
          reused,
          stage: settlementStage || 'unknown',
          status: failureCode || 'ok',
        })
      }
    }
  }

  async function handleOpenAI(req, res, auth, requestOptions) {
    const requestId = randomId('chatcmpl')
    const controller = requestAbort(req, res)
    const timing = { at: Date.now() }
    const body = await readJson(req, config.maxRequestBytes)
    timing.body_ms = Date.now() - timing.at
    notifyInboundBody(requestOptions, body)
    const stream = body?.stream === true
    const requested = typeof body?.model === 'string' ? body.model : config.model
    const model = await resolveRequestedModel(requested, requestEffort('openai', body), requestOptions)
    await assertAvailableModel(model, requestOptions)
    timing.model_ms = Date.now() - timing.at
    const turn = parseTurn({
      body: requested === model ? body : { ...body, model },
      config,
      model,
      protocol: 'openai',
      logger,
    })
    const sessionKey = resolveSessionKey({
      config,
      body,
      headers: { ...req.headers, tokenId: auth.tokenId },
      model: turn.model,
      effort: turn.effort ?? null,
      tokenId: auth.tokenId,
    })

    let streamStarted = false
    const startStream = () => {
      if (!stream || streamStarted || res.writableEnded || res.destroyed) return
      streamStarted = true
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        ...publicSessionHeaders(sessionKey.sessionId, requestId),
      })
      res.flushHeaders?.()
      res.write(
        sseEvent({
          id: requestId,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
        }),
      )
    }
    if (stream) {
      // Keep the session header on early errors too, but do not commit a 200
      // before the turn actually produced something the client can consume.
      for (const [name, value] of Object.entries(publicSessionHeaders(sessionKey.sessionId, requestId))) {
        res.setHeader(name, value)
      }
    }

    const outcome = await runTurn({
      turn,
      body,
      requestHeaders: req.headers,
      tokenId: auth.tokenId,
      model,
      sessionKey,
      onConversation: requestOptions?.onConversation,
      signal: controller.signal,
      timing,
      onDelta: (delta) => {
        if (!stream) return
        startStream()
        if (res.writableEnded || res.destroyed) return
        res.write(
          sseEvent({
            id: requestId,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [{ index: 0, delta: { content: delta }, finish_reason: null }],
          }),
        )
      },
    })

    await recordUsage({ protocol: 'openai', model, usage: outcome.usage || null, outcome }, requestOptions)

    if (outcome.type === 'tool_calls') {
      if (stream) {
        startStream()
        for (const call of openAIToolCalls(outcome.calls)) {
          res.write(
            sseEvent({
              id: requestId,
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model,
              choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: null }],
            }),
          )
        }
        res.write(
          sseEvent({
            id: requestId,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          }),
        )
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      return sendJson(
        res,
        200,
        {
          id: requestId,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: outcome.text || null,
                tool_calls: openAIToolCalls(outcome.calls).map(({ index: _index, ...call }) => call),
              },
              finish_reason: 'tool_calls',
            },
          ],
        },
        publicSessionHeaders(outcome.sessionId, requestId),
      )
    }

    if (stream) {
      startStream()
      if (res.writableEnded || res.destroyed) return
      res.write(
        sseEvent({
          id: requestId,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, delta: {}, finish_reason: openAIFinishReason(outcome.status, false) }],
        }),
      )
      if (turn.streamIncludeUsage && outcome.usage) {
        res.write(
          sseEvent({
            id: requestId,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [],
            usage: openAIUsage(outcome.usage),
          }),
        )
      }
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    return sendJson(
      res,
      200,
      {
        id: requestId,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: outcome.text },
            finish_reason: openAIFinishReason(outcome.status, false),
          },
        ],
        ...(outcome.usage ? { usage: openAIUsage(outcome.usage) } : {}),
      },
      publicSessionHeaders(outcome.sessionId, requestId),
    )
  }

  async function handleGemini(req, res, auth, match, url, requestOptions) {
    const requestId = randomId('response')
    const controller = requestAbort(req, res)
    const timing = { at: Date.now() }
    const operation = match[3]
    const stream = operation === 'streamGenerateContent'
    const geminiSse = url.searchParams.get('alt') === 'sse'
    const requested = decodeModelSegment(match[2])
    const rawBody = await readJson(req, config.maxRequestBytes)
    timing.body_ms = Date.now() - timing.at
    notifyInboundBody(requestOptions, rawBody)
    const model = await resolveRequestedModel(requested, requestEffort('gemini', rawBody), requestOptions)
    await assertAvailableModel(model, requestOptions)
    timing.model_ms = Date.now() - timing.at
    const body = applyGeminiPathModel(rawBody, model, requested)
    const turn = parseTurn({ body, config, model, protocol: 'gemini', logger })
    const sessionKey = resolveSessionKey({
      config,
      body,
      headers: { ...req.headers, tokenId: auth.tokenId },
      model: turn.model,
      effort: turn.effort ?? null,
      tokenId: auth.tokenId,
    })
    const geminiJsonState = { opened: false }
    res.agyGeminiJsonState = geminiJsonState

    let streamStarted = false
    const startStream = () => {
      if (!stream || streamStarted || res.writableEnded || res.destroyed) return
      streamStarted = true
      res.writeHead(200, {
        'content-type': geminiSse ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        ...publicSessionHeaders(sessionKey.sessionId, requestId),
      })
      res.flushHeaders?.()
    }
    if (stream) {
      // Keep the session header on early errors too, but do not commit a 200
      // before the turn actually produced something the client can consume.
      for (const [name, value] of Object.entries(publicSessionHeaders(sessionKey.sessionId, requestId))) {
        res.setHeader(name, value)
      }
    }
    const emit = (chunk) => {
      if (!stream) return
      startStream()
      if (res.writableEnded || res.destroyed) return
      if (geminiSse) res.write(sseEvent(chunk))
      else {
        res.write(geminiJsonState.opened ? ',\r\n' : '[')
        geminiJsonState.opened = true
        res.write(JSON.stringify(chunk))
      }
    }
    const closeJsonArray = () => {
      if (stream && !geminiSse && geminiJsonState.opened) res.write(']')
    }
    const outcome = await runTurn({
      turn,
      body,
      requestHeaders: req.headers,
      tokenId: auth.tokenId,
      model,
      sessionKey,
      onConversation: requestOptions?.onConversation,
      signal: controller.signal,
      timing,
      onDelta: (delta) => {
        emit({
          candidates: [{ content: { role: 'model', parts: [{ text: delta }] }, index: 0 }],
          modelVersion: model,
          responseId: requestId,
        })
      },
    })

    await recordUsage({ protocol: 'gemini', model, usage: outcome.usage || null, outcome }, requestOptions)

    if (outcome.type === 'tool_calls') {
      const parts = geminiParts(stream ? '' : outcome.text, outcome.calls)
      const payload = {
        candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }],
        modelVersion: model,
        responseId: requestId,
      }
      if (stream) {
        emit(payload)
        closeJsonArray()
        res.end()
        return
      }
      return sendJson(res, 200, payload, publicSessionHeaders(outcome.sessionId, requestId))
    }

    const usage = geminiUsage(outcome.usage)
    const payload = {
      candidates: [
        {
          content: { role: 'model', parts: geminiParts(stream ? '' : outcome.text, []) },
          finishReason: geminiFinishReason(outcome.status),
          index: 0,
        },
      ],
      ...(usage ? { usageMetadata: usage } : {}),
      modelVersion: model,
      responseId: requestId,
    }
    if (stream) {
      emit(payload)
      closeJsonArray()
      res.end()
      return
    }
    return sendJson(res, 200, payload, publicSessionHeaders(outcome.sessionId, requestId))
  }

  async function handleRequest(req, res, requestOptions = {}) {
    res.setHeader('access-control-allow-origin', '*')
    res.setHeader(
      'access-control-allow-headers',
      `authorization,content-type,x-api-key,x-goog-api-key,x-session-id,${SESSION_HEADER},x-conversation-id`,
    )
    res.setHeader('access-control-expose-headers', `${SESSION_HEADER},x-request-id`)
    res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS')
    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      return res.end()
    }
    let url
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
    } catch {
      return sendError(res, fail('invalid_url', 'invalid request URL', { status: 400 }), 'openai')
    }
    const protocol = protocolForUrl(url)
    const geminiSse = protocol === 'gemini' && url.searchParams.get('alt') === 'sse'
    try {
      if (req.method === 'GET' && (url.pathname === '/healthz' || url.pathname === '/health')) {
        return sendJson(res, 200, { status: 'ok', service: 'vm2api-agy-forwarder', sessions: pool.size })
      }
      const auth =
        typeof requestOptions.authenticateRequest === 'function'
          ? await requestOptions.authenticateRequest(req, url)
          : authenticate(req, url, config)
      const models = await availableModels(requestOptions)
      const openAIModelDiscovery = url.pathname === '/v1/models' && url.searchParams.get('alt') === 'json'
      if (req.method === 'GET' && (url.pathname === '/v1beta/models' || openAIModelDiscovery)) {
        return sendJson(res, 200, { models: models.map(googleModelEntry) })
      }
      if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/models')) {
        return sendJson(res, 200, {
          object: 'list',
          data: models.map((id) => ({
            id,
            object: 'model',
            created: 0,
            owned_by: 'google-antigravity',
          })),
        })
      }
      const modelGet = GEMINI_MODEL_RE.exec(url.pathname)
      if (req.method === 'GET' && modelGet) {
        const model = await resolveRequestedModel(decodeModelSegment(modelGet[2]), null, requestOptions)
        await assertAvailableModel(model, requestOptions)
        return sendJson(res, 200, googleModelEntry(model))
      }
      if (req.method === 'POST' && (url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions')) {
        return await handleOpenAI(req, res, auth, requestOptions)
      }
      const gemini = GEMINI_GENERATE_RE.exec(url.pathname)
      if (req.method === 'POST' && gemini) {
        return await handleGemini(req, res, auth, gemini, url, requestOptions)
      }
      return sendError(res, fail('not_found', 'route not found', { status: 404 }), protocol)
    } catch (error) {
      if (res.headersSent) {
        return sendStreamError(res, error, protocol, {
          geminiSse,
          geminiJsonState: res.agyGeminiJsonState,
        })
      }
      return sendError(res, error, protocol)
    }
  }

  const server = http.createServer((req, res) => handleRequest(req, res))

  server.on('clientError', (error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
  })

  return {
    server,
    pool,
    handleRequest,
    listen(port = config.port, host = config.bind) {
      return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, () => {
          server.off('error', reject)
          resolve(server.address())
        })
      })
    },
    async close() {
      if (server.listening) {
        const closed = new Promise((resolve) => server.close(() => resolve()))
        server.closeIdleConnections?.()
        // A peer that disconnected before the first byte leaves a half-closed
        // connection behind, and server.close() waits for it forever. Bound the
        // drain, then force the remaining sockets shut.
        let force = null
        const drained = new Promise((resolve) => {
          force = setTimeout(() => {
            server.closeAllConnections?.()
            resolve()
          }, 1_000)
        })
        await Promise.race([closed, drained])
        clearTimeout(force)
      }
      await pool.close()
    },
    async dropAllSessions() {
      await pool.dropAll()
    },
    stats() {
      return pool.stats()
    },
    async replaceConfig(nextConfig, { dropSessions = false } = {}) {
      if (!nextConfig) return
      if (dropSessions) await pool.dropAll()
      config = nextConfig
      pool.replaceConfig(nextConfig)
    },
  }
}

export function classifyError(error) {
  if (error instanceof ForwarderError) return error
  return fail('internal_error', error?.message || 'internal error', { status: 500 })
}

export { errorBody }
