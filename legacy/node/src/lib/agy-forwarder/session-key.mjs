import crypto from 'node:crypto'
import fs from 'node:fs'

import { fail, isPlainObject } from './util.mjs'

const DEFAULT_HEADER_KEYS = Object.freeze([
  'x-claude-code-session-id',
  'x-session-id',
  'session-id',
  'session_id',
  'x-conversation-id',
  'conversation_id',
  'x-session-affinity',
  'x-opencode-session',
  'x-opencode-session-id',
  'thread-id',
  'x-codex-window-id',
])

const DEFAULT_BODY_KEYS = Object.freeze([
  'prompt_cache_key',
  'conversation_id',
  'conversationId',
  'conversation',
  'session_id',
  'thread_id',
])

const EPHEMERAL_HEADER_KEYS = new Set([
  'x-request-id',
  'x-client-request-id',
  'x-trace-id',
  'traceparent',
  'tracestate',
  'x-correlation-id',
  'cf-ray',
  'x-amzn-trace-id',
  'x-b3-traceid',
])

const GATEWAY_SESSION_HEADER = 'x-vm2api-session-id'
const REBUILD_SESSION_SEED = 'kin-rebuild-session:'
const DEFAULT_STICKY_TTL_MS = 24 * 60 * 60_000
const AGY_CONVERSATION_ID_RE =
  /^Conversation ID:\s*([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\s*$/im
const AGY_ARTIFACT_DIR_RE = /^Artifact Directory Path:\s*(.+?)\s*$/im
const routingCache = new Map()

/**
 * Collapse the vm2api routing shape into the values that affect this standalone
 * gateway. The routing file is read live so a panel change to session rebuild
 * or sticky settings applies without restarting the forwarder.
 */
export function mergeStickyConfig(config = {}) {
  const routing = liveRouting(config.routingFile) || (isPlainObject(config.routing) ? config.routing : {})
  const raw = isPlainObject(routing.sticky) ? routing.sticky : {}
  const headerKeys = uniqueKeys(raw.header_keys, DEFAULT_HEADER_KEYS, true)
  const bodyKeys = uniqueKeys(raw.body_keys, DEFAULT_BODY_KEYS, false)
  const outboundSession =
    String(raw.outbound_session || '')
      .trim()
      .toLowerCase() === 'passthrough'
      ? 'passthrough'
      : 'rebuild'
  const seconds = Number(raw.session_ttl_seconds ?? raw.ttl_seconds)
  const ttlMs = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1_000) : DEFAULT_STICKY_TTL_MS
  return Object.freeze({
    enabled: raw.enabled !== false,
    outboundSession,
    headerKeys,
    bodyKeys,
    ttlMs,
  })
}

/**
 * Resolves the logical conversation key that selects an agy process.
 *
 * The public session header is always honored because it is the continuation
 * token for a parked MCP tool call. Other caller session fields follow the
 * panel's sticky.header_keys/body_keys and can be disabled for stateless
 * requests with sticky.enabled=false.
 */
export function resolveSessionKey({ config, body, headers, model, effort = null, tokenId = '' }) {
  const sticky = mergeStickyConfig(config)
  const caller = callerSession(body, headers, sticky)
  const gatewaySession = cleanSession(firstHeader(headers, GATEWAY_SESSION_HEADER))
  const identityScope = tokenId || 'anonymous'
  let mode = config.sessionPolicy
  if (mode === 'inherit') mode = sticky.outboundSession

  if (mode === 'fixed') {
    const scope = shortHash(`${model}\u0000${effort || ''}\u0000${identityScope}`)
    return result(`fixed:${model}:${scope}`, `fixed-${scope}`, mode, caller, sticky, 'fixed')
  }

  if (mode === 'passthrough') {
    const sessionId = gatewaySession || caller || randomSession()
    return result(
      sessionKeyFor(model, identityScope, sessionId, effort),
      sessionId,
      mode,
      caller,
      sticky,
      'passthrough',
    )
  }

  // A caller that echoes our response header is already using a rebuilt
  // gateway session id. Treat it as opaque so tool continuations select the
  // same agy process without hashing the public id a second time.
  if (gatewaySession) {
    return result(
      sessionKeyFor(model, identityScope, gatewaySession, effort),
      gatewaySession,
      'rebuild',
      caller,
      sticky,
      'gateway',
    )
  }

  let identity = ''
  let source = 'random'
  if (sticky.enabled) {
    if (caller) {
      identity = caller
      source = 'caller'
    } else {
      identity = statelessIdentity(body, identityScope, config.sessionIdentity)
      source = identity ? 'stateless' : 'random'
    }
  } else if (caller) {
    identity = caller
    source = 'caller'
  }
  const sessionId = identity ? rebuildSession(identity) : randomSession()
  return result(sessionKeyFor(model, identityScope, sessionId, effort), sessionId, 'rebuild', caller, sticky, source)
}

function result(key, sessionId, mode, caller, sticky, source = 'caller') {
  return { key, sessionId, mode, caller, ttlMs: sticky.ttlMs, source }
}

/**
 * Rolling hash over the user turns of a transcript. Resident reuse requires a
 * conversation to grow strictly and the new transcript to reproduce every
 * user turn the resident process already consumed. Assistant turns are
 * excluded because clients re-serialize them (whitespace, thought signatures,
 * `content: null`), so they are not a stable identity.
 *
 * The hash is folded instead of kept as an array, so a conversation with
 * thousands of turns still compares in constant space and every new turn is
 * seen as growth rather than hitting a cap.
 */
export function userTurnChain(body, { includeAssistant = false } = {}) {
  const conversation = conversationPayload(body)
  if (!conversation) return { count: 0, hash: '', states: [''], bases: [], assistantStates: [] }
  const items = conversation.messages || conversation.contents || conversation.input
  if (!Array.isArray(items)) return { count: 0, hash: '', states: [''], bases: [], assistantStates: [] }
  const states = ['']
  const bases = []
  const assistantStates = []
  let assistants = []
  let hash = ''
  let userBaseHash = ''
  for (const item of items) {
    const role = item?.role
    const isUser = conversation.input ? role === undefined || role === 'user' : role === 'user'
    if (!isUser) {
      if (!includeAssistant || !isAssistantItem(item, conversation)) continue
      const normalized = normalizeAssistantItem(item)
      if (!normalized) continue
      assistants.push(normalized)
      // Keep the current prefix current after the last user turn too. A tool
      // continuation can end with an assistant branch, and the next request
      // must reproduce that exact branch before the resident process is reused.
      if (assistantStates.length) {
        const branch = assistantStateHash(assistants)
        hash = foldChain(userBaseHash, `@${branch}`)
        states[states.length - 1] = hash
        assistantStates[assistantStates.length - 1] = branch
      }
      continue
    }
    assistants = []
    const turn = crypto.createHash('sha256').update(stableStringify(item)).digest('hex').slice(0, 16)
    hash = foldChain(hash, turn)
    userBaseHash = hash
    states.push(hash)
    bases.push(userBaseHash)
    assistantStates.push('')
  }
  return { count: states.length - 1, hash, states, bases, assistantStates }
}

export function userTurnHashWithAssistant(turns, items) {
  const count = Number(turns?.count) || 0
  const base = count > 0 ? turns?.bases?.[count - 1] || '' : ''
  const branch = assistantBranchFingerprint(items)
  return branch ? foldChain(base, `@${branch}`) : base
}

function foldChain(previous, component) {
  return crypto.createHash('sha256').update(`${previous}\u0000${component}`).digest('hex').slice(0, 32)
}

/**
 * Normalizes the assistant side of a transcript to the parts a client can be
 * expected to replay: text and tool name/arguments. Provider signatures, tool
 * call ids, null content and whitespace-only serialization differences are not
 * conversation identity.
 */
export function normalizeAssistantItem(item) {
  if (!isPlainObject(item)) return null
  const texts = []
  collectAssistantText(item.content, texts)
  if (typeof item.text === 'string') texts.push(item.text)
  collectAssistantText(item.parts, texts)
  const tools = []
  collectAssistantTools(item, tools)
  collectAssistantTools(item.content, tools)
  collectAssistantTools(item.parts, tools)
  const text = collapseWhitespace(texts.join(''))
  if (!text && tools.length === 0) return null
  return { text, tools }
}

export function assistantFingerprintFromParts({ text = '', calls = [] } = {}) {
  return assistantBranchFingerprint([assistantItemFromParts({ text, calls })])
}

export function assistantItemFromParts({ text = '', calls = [] } = {}) {
  const tools = []
  collectAssistantTools(calls, tools)
  const normalized = { text: collapseWhitespace(text), tools }
  return normalized.text || normalized.tools.length ? normalized : null
}

export function assistantBranchFingerprint(items) {
  return assistantStateHash((Array.isArray(items) ? items : []).filter(Boolean))
}

function assistantStateHash(items) {
  if (!Array.isArray(items) || items.length === 0) return ''
  return shortHash(stableStringify(items))
}

function isAssistantItem(item, conversation) {
  const role = item?.role
  if (role === 'assistant' || role === 'model') return true
  if (conversation.contents) return false
  return item?.type === 'assistant' || item?.type === 'message_assistant'
}

function collapseWhitespace(value) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
}

function collectAssistantText(value, out, depth = 0) {
  if (depth > 4 || value == null || out.length > 256) return
  if (typeof value === 'string') {
    out.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectAssistantText(item, out, depth + 1)
    return
  }
  if (!isPlainObject(value)) return
  const type = String(value.type || '')
  if (typeof value.text === 'string' && (!type || type === 'text' || type === 'output_text' || type === 'message')) {
    out.push(value.text)
  }
  if (Array.isArray(value.parts)) collectAssistantText(value.parts, out, depth + 1)
}

function collectAssistantTools(value, out, depth = 0) {
  if (depth > 5 || value == null || out.length > 128) return
  if (Array.isArray(value)) {
    for (const item of value) collectAssistantTools(item, out, depth + 1)
    return
  }
  if (!isPlainObject(value)) return
  const type = String(value.type || '')
  if (type === 'tool_use') {
    const name = String(value.name || '').trim()
    if (name) out.push({ name, args: normalizeToolArguments(value.input) })
  }
  if (isPlainObject(value.functionCall)) {
    const name = String(value.functionCall.name || '').trim()
    if (name) out.push({ name, args: normalizeToolArguments(value.functionCall.args) })
  }
  if (type === 'function_call') {
    const name = String(value.name || '').trim()
    if (name) out.push({ name, args: normalizeToolArguments(value.arguments) })
  }
  if (!type && typeof value.name === 'string' && (value.arguments != null || value.args != null)) {
    const name = value.name.trim()
    if (name) out.push({ name, args: normalizeToolArguments(value.arguments ?? value.args) })
  }
  if (Array.isArray(value.tool_calls)) {
    for (const call of value.tool_calls) {
      const name = String(call?.function?.name || call?.name || '').trim()
      if (!name) continue
      out.push({
        name,
        args: normalizeToolArguments(call?.function?.arguments ?? call?.arguments),
      })
    }
  }
  for (const key of ['content', 'parts']) {
    if (value[key] != null) collectAssistantTools(value[key], out, depth + 1)
  }
}

function normalizeToolArguments(value) {
  if (typeof value === 'string') {
    const text = value.trim()
    if (!text) return {}
    try {
      return JSON.parse(text)
    } catch {
      return text
    }
  }
  return value ?? {}
}

/**
 * A resident process may continue only when the client's user turns grew and
 * the new transcript reproduces every previously consumed turn. An exact
 * repeat is deliberately not reuse: agy already has that turn, so reusing the
 * process would duplicate it, while two unrelated stateless conversations can
 * also look exactly equal at turn one.
 */
export function chainContinues({ previousCount, previousHash, count, states }) {
  if (!previousCount) return true
  if (!Number.isSafeInteger(count) || count <= previousCount) return false
  if (!Array.isArray(states) || states.length <= previousCount) return false
  return states[previousCount] === previousHash
}

function sessionKeyFor(model, tokenId, sessionId, effort = null) {
  return `${model}\u0000${effort || ''}\u0000${tokenId}\u0000${sessionId}`
}

export function callerSession(body, headers = {}, sticky = mergeStickyConfig({})) {
  const sources = isPlainObject(body) ? [body, body.metadata, body.client_metadata] : []
  for (const source of sources) {
    const session = cleanSession(metadataSession(source))
    if (session) return session
  }
  for (const key of sticky.headerKeys) {
    const session = cleanSession(firstHeader(headers, key))
    if (session) return session
  }
  for (const source of sources) {
    for (const key of sticky.bodyKeys) {
      const session = cleanSession(bodySession(source, key))
      if (session) return session
    }
  }
  // Standard agy sends its local conversation id in the generated
  // <user_information> block rather than in a session header. Use only the
  // complete block with a matching artifact directory so arbitrary prompt text
  // cannot spoof the affinity key.
  const agyConversation = agyConversationId(body)
  if (agyConversation) return agyConversation
  return ''
}

function agyConversationId(body) {
  if (!isPlainObject(body)) return ''
  const instruction = body.systemInstruction ?? body.system_instruction
  for (const text of systemInstructionTexts(instruction)) {
    for (const match of text.matchAll(/<user_information>([\s\S]*?)<\/user_information>/gi)) {
      const block = match[1]
      const id = AGY_CONVERSATION_ID_RE.exec(block)?.[1]?.toLowerCase() || ''
      const artifactDir = AGY_ARTIFACT_DIR_RE.exec(block)?.[1] || ''
      if (!id || !artifactDir) continue
      const artifactId = artifactDir.replace(/\\/g, '/').split('/').filter(Boolean).pop()?.toLowerCase()
      if (artifactId === id) return id
    }
  }
  return ''
}

function systemInstructionTexts(instruction) {
  if (typeof instruction === 'string') return [instruction]
  if (Array.isArray(instruction)) {
    return instruction.flatMap((part) => (typeof part?.text === 'string' ? [part.text] : []))
  }
  if (isPlainObject(instruction) && Array.isArray(instruction.parts)) {
    return instruction.parts.flatMap((part) => (typeof part?.text === 'string' ? [part.text] : []))
  }
  return []
}

function uniqueKeys(value, fallback, lowercase) {
  const source = Array.isArray(value) && value.length > 0 ? value : fallback
  const out = []
  const seen = new Set()
  for (const item of source) {
    if (typeof item !== 'string') continue
    const key = lowercase ? item.trim().toLowerCase() : item.trim()
    if (!key || seen.has(key)) continue
    if (lowercase && EPHEMERAL_HEADER_KEYS.has(key)) continue
    seen.add(key)
    out.push(key)
  }
  return Object.freeze(out)
}

function firstHeader(headers, wanted) {
  const key = String(wanted).toLowerCase()
  for (const [name, value] of Object.entries(headers || {})) {
    if (name.toLowerCase() !== key || value == null || value === '') continue
    return String(Array.isArray(value) ? value[0] : value).trim()
  }
  return ''
}

function cleanSession(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed || [...trimmed].length > 255) return ''
  for (let index = 0; index < trimmed.length; index += 1) {
    const code = trimmed.charCodeAt(index)
    // The value is echoed in an HTTP header, so keep it to visible ASCII.
    if (code < 0x21 || code > 0x7e) return ''
  }
  return trimmed
}

function metadataSession(source) {
  if (!isPlainObject(source)) return ''
  const userId = source.user_id ?? source.userId
  if (typeof userId === 'string' && userId.trim().startsWith('{')) {
    try {
      return metadataSession(JSON.parse(userId))
    } catch {
      return ''
    }
  }
  return isPlainObject(userId) ? userId.session_id || userId.sessionId || '' : ''
}

function bodySession(source, key) {
  if (!isPlainObject(source)) return ''
  const value = source[key]
  if (key === 'conversation') {
    if (typeof value === 'string') return value
    return isPlainObject(value) ? value.id || '' : ''
  }
  return value
}

function liveRouting(file) {
  if (!file) return null
  let stat
  try {
    stat = fs.statSync(file)
  } catch {
    return null
  }
  const stamp = `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`
  const cached = routingCache.get(file)
  if (cached?.stamp === stamp) return cached.routing
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!isPlainObject(value)) return null
    const routing = Object.freeze({ ...value })
    routingCache.set(file, { stamp, routing })
    return routing
  } catch {
    return null
  }
}

/**
 * Stateless clients repeat a complete transcript when they have no session
 * header. Hash the whole normalized transcript, not just its first user turn:
 * hashing only the opening question lets two different conversations with the
 * same first prompt share one resident agy process.
 */
function statelessIdentity(body, tokenId, mode = 'prefix') {
  const conversation = conversationPayload(body)
  if (!conversation) return ''
  const scoped = mode === 'full' ? conversation : conversationRoot(conversation)
  if (!scoped) return ''
  const material = `${tokenId}\u0000${stableStringify(scoped)}`
  return crypto.createHash('sha256').update(material).digest('hex').slice(0, 32)
}

/**
 * Identity of a conversation that survives history growth: the system prompt
 * plus the first user message stays constant while later turns are appended.
 * Clients that send no session header (the standard AGY client) are keyed this
 * way so resident sessions and provider prompt caches keep being reused.
 */
function conversationRoot(conversation) {
  if (Array.isArray(conversation.messages)) {
    const first = conversation.messages.find((message) => message?.role === 'user')
    if (!first) return null
    return { system: conversation.system ?? null, first: first.content ?? first.text ?? null }
  }
  if (Array.isArray(conversation.contents)) {
    const first = conversation.contents.find((item) => item?.role === 'user')
    if (!first) return null
    return { system: conversation.systemInstruction ?? null, first: first.parts ?? null }
  }
  if (Array.isArray(conversation.input)) {
    if (conversation.input.length === 0) return null
    return { first: conversation.input[0] }
  }
  return null
}

function conversationPayload(body) {
  if (!isPlainObject(body)) return null
  if (Array.isArray(body.messages)) {
    return {
      messages: body.messages,
      system: body.system ?? body.systemInstruction ?? body.system_instruction ?? null,
    }
  }
  if (Array.isArray(body.contents)) {
    return {
      contents: body.contents,
      systemInstruction: body.systemInstruction ?? body.system_instruction ?? body.system ?? null,
    }
  }
  if (Array.isArray(body.input)) return { input: body.input }
  return null
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (isPlainObject(value)) {
    const fields = Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
    return `{${fields.join(',')}}`
  }
  return JSON.stringify(value)
}

function randomSession() {
  return crypto.randomUUID()
}

function uuidFromSeed(seed) {
  const hex = crypto
    .createHash('sha256')
    .update(String(seed || ''))
    .digest('hex')
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `${((Number.parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, '0')}${hex.slice(18, 20)}`,
    hex.slice(20, 32),
  ].join('-')
}

function rebuildSession(identity) {
  return uuidFromSeed(`${REBUILD_SESSION_SEED}${String(identity ?? '')}#0`)
}

function shortHash(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 16)
}

export function newSessionKey(model) {
  return `${model}\u0000${randomSession()}`
}

export function assertSessionKey(key) {
  if (typeof key !== 'string' || key.length === 0 || key.length > 512) {
    throw fail('invalid_session', 'session key is not usable', { status: 400 })
  }
  return key
}
