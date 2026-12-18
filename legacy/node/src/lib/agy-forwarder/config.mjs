import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

import { asBoolean as bool, fail, isPlainObject } from './util.mjs'

export const MODEL_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/
export const SESSION_POLICIES = Object.freeze(['inherit', 'rebuild', 'passthrough', 'fixed'])
export const HISTORY_MODES = Object.freeze(['auto', 'replay', 'delta'])
export const SYSTEM_PROMPT_POLICIES = Object.freeze(['keep', 'strip-native'])
export const PROCESS_MODES = Object.freeze(['one-shot', 'resident'])
export const NATIVE_TOOL_POLICIES = Object.freeze(['deny', 'observe'])
export const AGY_MODES = Object.freeze(['plan'])
export const GENERATION_CONTROL_POLICIES = Object.freeze(['reject', 'ignore'])
export const SESSION_IDENTITY_MODES = Object.freeze(['prefix', 'full'])

/** Match deny rules that would disable the private vm2api MCP server. */
export function blocksBridgeMcp(rule) {
  const compact = String(rule || '')
    .replace(/\s+/g, '')
    .toLowerCase()
  if (compact === 'mcp' || compact === 'mcp(*)' || compact === 'mcp(vm2api)') return true
  if (!compact.startsWith('mcp(vm2api')) return false
  const rest = compact.slice('mcp(vm2api'.length)
  return rest.startsWith(')') || rest.startsWith(':') || rest.startsWith('/') || rest.startsWith('*')
}

const DEFAULTS = Object.freeze({
  port: 8799,
  bind: '127.0.0.1',
  mode: 'plan',
  processMode: 'resident',
  sessionPolicy: 'inherit',
  historyMode: 'auto',
  nativeTools: 'deny',
  generationControls: 'reject',
  systemPrompt: 'strip-native',
  sessionIdentity: 'prefix',
  resumeEnabled: true,
  sessionTtlMs: 60 * 60_000,
  maxSessions: 24,
  maxSessionsPerKey: 24,
  queueWaitMs: 15_000,
  disconnectGraceMs: 8_000,
  turnTimeoutMs: 10 * 60_000,
  firstByteTimeoutMs: 120_000,
  idleTimeoutMs: 120_000,
  toolTimeoutMs: 10 * 60_000,
  toolBatchMs: 50,
  maxRequestBytes: 4 * 1024 * 1024,
  maxReplayBytes: 190_000,
  maxLineBytes: 1024 * 1024,
  maxStderrBytes: 64 * 1024,
  maxTextBytes: 8 * 1024 * 1024,
  allowOperatorMcp: false,
})

const FORBIDDEN_AGY_ARGS = Object.freeze([
  '--',
  '--add-dir',
  '--dangerously-skip-permissions',
  '--dangerously-bypass-approvals-and-sandbox',
  '--input-format',
  '--mode',
  '--model',
  '--output-format',
  '--print',
  '--prompt',
  '--settings',
  '--yolo',
  '-p',
])

function oneOf(value, allowed, field) {
  const text = String(value ?? '')
    .trim()
    .toLowerCase()
  if (!text) return null
  if (!allowed.includes(text)) {
    throw fail('invalid_config', `${field} must be one of ${allowed.join(', ')}`, { status: 500 })
  }
  return text
}

function parseJsonEnv(raw, field) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null
  let value
  try {
    value = JSON.parse(String(raw))
  } catch {
    throw fail('invalid_config', `${field} must be valid JSON`, { status: 500 })
  }
  return value
}

function parseModels(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null
  const list = String(raw)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
  for (const model of list) {
    if (!MODEL_RE.test(model)) {
      throw fail('invalid_config', `AGY_MODELS entry is not a valid model slug: ${model}`, { status: 500 })
    }
  }
  return list.length ? Object.freeze(list) : null
}

function parseArgs(raw) {
  const value = parseJsonEnv(raw, 'AGY_EXTRA_ARGS_JSON')
  if (value === null) return Object.freeze([])
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw fail('invalid_config', 'AGY_EXTRA_ARGS_JSON must be a JSON array of strings', { status: 500 })
  }
  for (const arg of value) {
    if (!arg.startsWith('-')) {
      throw fail('invalid_config', 'AGY_EXTRA_ARGS_JSON entries must be options, not positional arguments', {
        status: 500,
      })
    }
    if (arg.includes('\u0000')) {
      throw fail('invalid_config', 'AGY_EXTRA_ARGS_JSON entries must not contain NUL bytes', { status: 500 })
    }
    const flag = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg
    const shortFlag = !arg.startsWith('--') ? arg.slice(0, 2) : ''
    if (FORBIDDEN_AGY_ARGS.includes(flag) || ['-p', '-m'].includes(shortFlag)) {
      throw fail(
        'invalid_config',
        `AGY_EXTRA_ARGS_JSON must not contain ${FORBIDDEN_AGY_ARGS.includes(flag) ? flag : shortFlag}; the forwarder owns that argument`,
        { status: 500 },
      )
    }
  }
  return Object.freeze([...value])
}

function configInt(env, key, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = env[key]
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw fail('invalid_config', `${key} must be an integer between ${min} and ${max}`, { status: 500 })
  }
  return parsed
}

function parseSettings(raw) {
  const value = parseJsonEnv(raw, 'AGY_SETTINGS_JSON')
  if (value === null) return Object.freeze({})
  if (!isPlainObject(value)) {
    throw fail('invalid_config', 'AGY_SETTINGS_JSON must be a JSON object', { status: 500 })
  }
  return Object.freeze({ ...value })
}

function validateSettings(settings) {
  if (settings.toolPermission != null && settings.toolPermission !== 'strict') {
    throw fail(
      'invalid_config',
      'AGY_SETTINGS_JSON.toolPermission must be strict; native approval prompts are not bridged',
      { status: 500 },
    )
  }
  if (settings.permissions != null && !isPlainObject(settings.permissions)) {
    throw fail('invalid_config', 'AGY_SETTINGS_JSON.permissions must be an object', { status: 500 })
  }
  if (settings.mcpServers != null) {
    throw fail(
      'invalid_config',
      'AGY_SETTINGS_JSON.mcpServers is not an official agy setting; MCP servers belong in ~/.gemini/config/mcp_config.json (set AGY_ALLOW_OPERATOR_MCP=1 to carry them into the session)',
      { status: 500 },
    )
  }
  const deny = settings.permissions?.deny
  if (Array.isArray(deny) && deny.some(blocksBridgeMcp)) {
    throw fail('invalid_config', 'AGY_SETTINGS_JSON.permissions.deny must not block the required MCP bridge', {
      status: 500,
    })
  }
}

function parseRouting(env) {
  let value = parseJsonEnv(env.AGY_ROUTING_JSON, 'AGY_ROUTING_JSON')
  const file = String(env.AGY_ROUTING_FILE || '').trim()
  let routingFile = null
  if (value === null && file) {
    routingFile = path.resolve(file)
    let raw
    try {
      raw = fs.readFileSync(routingFile, 'utf8')
    } catch (error) {
      throw fail('invalid_config', `cannot read AGY_ROUTING_FILE: ${error.message}`, { status: 500 })
    }
    try {
      value = JSON.parse(raw)
    } catch {
      throw fail('invalid_config', 'AGY_ROUTING_FILE must contain valid JSON', { status: 500 })
    }
  }
  if (value === null) return Object.freeze({ value: Object.freeze({}), file: null })
  if (!isPlainObject(value)) {
    throw fail('invalid_config', 'AGY_ROUTING_JSON must be a JSON object', { status: 500 })
  }
  return Object.freeze({ value: Object.freeze({ ...value }), file: routingFile })
}

/**
 * Reads the forwarder configuration. Every value is validated here so the HTTP
 * layer never has to re-check environment-derived state at request time.
 */
export function loadConfig(env = process.env, { requireToken = true } = {}) {
  const mode = oneOf(env.AGY_MODE, AGY_MODES, 'AGY_MODE') || DEFAULTS.mode
  const sessionPolicy = oneOf(env.AGY_SESSION_POLICY, SESSION_POLICIES, 'AGY_SESSION_POLICY') || DEFAULTS.sessionPolicy
  const historyMode = oneOf(env.AGY_HISTORY_MODE, HISTORY_MODES, 'AGY_HISTORY_MODE') || DEFAULTS.historyMode
  const systemPrompt =
    oneOf(env.AGY_SYSTEM_PROMPT, SYSTEM_PROMPT_POLICIES, 'AGY_SYSTEM_PROMPT') || DEFAULTS.systemPrompt
  const processMode = oneOf(env.AGY_PROCESS_MODE, PROCESS_MODES, 'AGY_PROCESS_MODE') || DEFAULTS.processMode
  if (processMode === 'one-shot' && historyMode === 'delta') {
    throw fail(
      'invalid_config',
      'AGY_HISTORY_MODE=delta requires AGY_PROCESS_MODE=resident; one-shot processes must replay conversation history',
      { status: 500 },
    )
  }
  const nativeTools = oneOf(env.AGY_NATIVE_TOOLS, NATIVE_TOOL_POLICIES, 'AGY_NATIVE_TOOLS') || DEFAULTS.nativeTools
  const generationControls =
    oneOf(env.AGY_GENERATION_CONTROLS, GENERATION_CONTROL_POLICIES, 'AGY_GENERATION_CONTROLS') ||
    DEFAULTS.generationControls
  const sessionIdentity =
    oneOf(env.AGY_SESSION_IDENTITY, SESSION_IDENTITY_MODES, 'AGY_SESSION_IDENTITY') || DEFAULTS.sessionIdentity

  const model = String(env.AGY_MODEL || '').trim() || null
  if (model && !MODEL_RE.test(model)) {
    throw fail('invalid_config', 'AGY_MODEL is not a valid model slug', { status: 500 })
  }

  const token = String(env.AGY_FORWARD_TOKEN || '').trim()
  const allowAnonymous = bool(env.AGY_ALLOW_ANONYMOUS, false)
  const allowOperatorMcp = bool(env.AGY_ALLOW_OPERATOR_MCP, DEFAULTS.allowOperatorMcp)
  if (!token && !allowAnonymous && requireToken) {
    throw fail('invalid_config', 'AGY_FORWARD_TOKEN is required unless AGY_ALLOW_ANONYMOUS=1', { status: 500 })
  }
  if (token && token.length < 24) {
    throw fail('invalid_config', 'AGY_FORWARD_TOKEN must be at least 24 characters', { status: 500 })
  }

  const extraArgs = parseArgs(env.AGY_EXTRA_ARGS_JSON)
  const settings = parseSettings(env.AGY_SETTINGS_JSON)
  validateSettings(settings)
  const agyBin = String(env.AGY_BIN || 'agy').trim()
  if (!agyBin) throw fail('invalid_config', 'AGY_BIN must not be empty', { status: 500 })
  const home = path.resolve(String(env.AGY_HOME || env.HOME || '').trim() || os.homedir())
  const resumeStateFile = path.resolve(
    String(env.AGY_RESUME_STATE_FILE || '').trim() || path.join(home, '.vm2api', 'agy-resume.json'),
  )
  const routing = parseRouting(env)

  return Object.freeze({
    agyBin,
    mode,
    processMode,
    model,
    models: parseModels(env.AGY_MODELS),
    port: configInt(env, 'AGY_PORT', DEFAULTS.port, { min: 0, max: 65535 }),
    bind: String(env.AGY_BIND || DEFAULTS.bind).trim(),
    token,
    allowAnonymous,
    allowOperatorMcp,
    home,
    workdir: path.resolve(String(env.AGY_WORKDIR || process.cwd())),
    socketDir: path.resolve(String(env.AGY_SOCKET_DIR || os.tmpdir())),
    sessionPolicy,
    historyMode,
    nativeTools,
    generationControls,
    systemPrompt,
    sessionIdentity,
    resumeEnabled: bool(env.AGY_RESUME_ENABLED, DEFAULTS.resumeEnabled),
    resumeStateFile,
    proxyId: String(env.AGY_PROXY_ID || '').trim() || null,
    sessionTtlMs: configInt(env, 'AGY_SESSION_TTL_MS', DEFAULTS.sessionTtlMs, { min: 60_000, max: 86_400_000 }),
    maxSessions: configInt(env, 'AGY_MAX_SESSIONS', DEFAULTS.maxSessions, { min: 1, max: 32 }),
    maxSessionsPerKey: configInt(env, 'AGY_MAX_SESSIONS_PER_KEY', DEFAULTS.maxSessionsPerKey, { min: 1, max: 32 }),
    queueWaitMs: configInt(env, 'AGY_QUEUE_WAIT_MS', DEFAULTS.queueWaitMs, { min: 0 }),
    disconnectGraceMs: configInt(env, 'AGY_DISCONNECT_GRACE_MS', DEFAULTS.disconnectGraceMs, { min: 0, max: 60_000 }),
    turnTimeoutMs: configInt(env, 'AGY_TURN_TIMEOUT_MS', DEFAULTS.turnTimeoutMs, { min: 1_000 }),
    firstByteTimeoutMs: configInt(env, 'AGY_FIRST_BYTE_TIMEOUT_MS', DEFAULTS.firstByteTimeoutMs, { min: 1_000 }),
    idleTimeoutMs: configInt(env, 'AGY_IDLE_TIMEOUT_MS', DEFAULTS.idleTimeoutMs, { min: 1_000 }),
    toolTimeoutMs: configInt(env, 'AGY_TOOL_TIMEOUT_MS', DEFAULTS.toolTimeoutMs, { min: 1_000 }),
    toolBatchMs: configInt(env, 'AGY_TOOL_BATCH_MS', DEFAULTS.toolBatchMs, { min: 0, max: 5_000 }),
    maxRequestBytes: configInt(env, 'AGY_MAX_REQUEST_BYTES', DEFAULTS.maxRequestBytes, { min: 1024 }),
    maxReplayBytes: configInt(env, 'AGY_MAX_REPLAY_BYTES', DEFAULTS.maxReplayBytes, {
      min: 1024,
      max: 4 * 1024 * 1024,
    }),
    maxLineBytes: configInt(env, 'AGY_MAX_LINE_BYTES', DEFAULTS.maxLineBytes, { min: 1024 }),
    maxStderrBytes: configInt(env, 'AGY_MAX_STDERR_BYTES', DEFAULTS.maxStderrBytes, { min: 1024 }),
    maxTextBytes: configInt(env, 'AGY_MAX_TEXT_BYTES', DEFAULTS.maxTextBytes, { min: 1024 }),
    extraArgs,
    settings,
    routing: routing.value,
    routingFile: routing.file,
    logRaw: bool(env.AGY_LOG_RAW, false),
  })
}

/** Official agy CLI suffix for a streaming stdin session. */
export function chatArgs(config, model, effort = null, { conversationId = null } = {}) {
  if (!MODEL_RE.test(model)) throw fail('invalid_model', 'model is not a valid slug', { status: 400 })
  const args = [
    '--mode',
    config.mode,
    '--disable-slash-commands',
    '--output-format',
    'stream-json',
    '--input-format',
    'stream-json',
    '--model',
    model,
  ]
  if (effort) args.push('--effort', effort)
  if (conversationId) {
    const id = String(conversationId).trim()
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id)) {
      throw fail('invalid_config', 'agy conversation id is malformed', { status: 500 })
    }
    args.push('--conversation', id)
  }
  args.push(...config.extraArgs)
  return args
}

export function mcpServerEntry({ command, args, env, socketPath, token, sessionKey }) {
  return {
    command,
    args,
    env: {
      ...env,
      AGY_BRIDGE_SOCKET: socketPath,
      AGY_BRIDGE_TOKEN: token,
      AGY_BRIDGE_SESSION: sessionKey,
    },
  }
}

export { DEFAULTS }
