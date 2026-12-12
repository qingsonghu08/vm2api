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
    return result(sessionKeyFor(model, identityScope, sessionId, effort), sessionId, mode, caller, sticky, 'passthrough')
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
 * Digests that prove a resident agy conversation still matches the transcript
 * the client just sent. `full` covers this whole request; `prefix` covers
 * everything before the newest user turn. The next request for the same
 * conversation must therefore carry `prefix` equal to the prior `full`.
 * A mismatch means the client edited, rewound, compacted or forked history, so
 * replaying into the old process would silently mix two conversations.
 */
export function conversationDigests(body) {
  const conversation = conversationPayload(body)
  if (!conversation) return { full: '', prefix: '', userChain: [] }
  return {
    full: digestOf(conversation),
    prefix: digestOf(conversationPrefix(conversation)),
    userChain: userChainOf(conversation),
  }
}

/**
 * Per-user-turn digests of a transcript. Resident reuse requires the previous
 * chain to be a prefix of the new one, which is true when a conversation grows
 * normally and false when the client rewinds, edits or compacts history.
 * Assistant turns are intentionally excluded: their text comes from the
 * upstream model and the gateway never sees it as input.
 */
function userChainOf(conversation) {
  const items = conversation.messages || conversation.contents || conversation.input
  if (!Array.isArray(items)) return []
  const out = []
  for (const item of items) {
    const role = item?.role
    const isUser = conversation.input ? role === undefined || role === 'user' : role === 'user'
    if (!isUser) continue
    out.push(crypto.createHash('sha256').update(stableStringify(item)).digest('hex').slice(0, 16))
    if (out.length >= 128) break
  }
  return out
}

export function userChainExtends(previous, next) {
  if (!Array.isArray(previous) || previous.length === 0) return true
  if (!Array.isArray(next) || next.length < previous.length) return false
  for (let index = 0; index < previous.length; index += 1) {
    if (previous[index] !== next[index]) return false
  }
  return true
}

function digestOf(value) {
  if (value == null) return ''
  return crypto.createHash('sha256').update(stableStringify(value)).digest('hex').slice(0, 32)
}

function conversationPrefix(conversation) {
  if (Array.isArray(conversation.messages)) {
    const index = lastUserIndex(conversation.messages, (message) => message?.role === 'user')
    return index < 0 ? conversation : { ...conversation, messages: conversation.messages.slice(0, index) }
  }
  if (Array.isArray(conversation.contents)) {
    const index = lastUserIndex(conversation.contents, (item) => item?.role === 'user')
    return index < 0 ? conversation : { ...conversation, contents: conversation.contents.slice(0, index) }
  }
  if (Array.isArray(conversation.input)) {
    const index = lastUserIndex(conversation.input, (item) => item?.role === undefined || item?.role === 'user')
    return index < 0 ? conversation : { ...conversation, input: conversation.input.slice(0, index) }
  }
  return conversation
}

function lastUserIndex(items, isUser) {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (isUser(items[index])) return index
  }
  return -1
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
