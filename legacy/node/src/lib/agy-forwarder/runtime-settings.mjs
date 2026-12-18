import { HISTORY_MODES, PROCESS_MODES } from './config.mjs'
import { isPlainObject } from './util.mjs'

export const AGY_RUNTIME_SETTINGS_KEY = 'agy_runtime_settings'

export const AGY_RUNTIME_BOUNDS = Object.freeze({
  session_ttl_seconds: Object.freeze({ min: 60, max: 24 * 60 * 60 }),
  max_sessions: Object.freeze({ min: 1, max: 32 }),
  max_sessions_per_key: Object.freeze({ min: 1, max: 32 }),
})

/** Approximate resident RSS of one idle agy 1.5.29 child, measured on Linux x64. */
export const AGY_SESSION_MEMORY_HINT_MB = 240

const PATCH_KEYS = new Set([
  'process_mode',
  'history_mode',
  'session_ttl_seconds',
  'max_sessions',
  'max_sessions_per_key',
  'proxy_id',
])

export function effectiveAgyRuntime(config) {
  return {
    process_mode: config.processMode,
    history_mode: config.historyMode,
    session_ttl_seconds: Math.round(config.sessionTtlMs / 1000),
    max_sessions: config.maxSessions,
    max_sessions_per_key: config.maxSessionsPerKey ?? config.maxSessions,
    proxy_id: String(config.proxyId || ''),
  }
}

/**
 * Validates a panel patch against the running configuration. Returns the full
 * normalized settings object, so callers can persist what they applied.
 */
export function normalizeAgyRuntimePatch(patch, config) {
  if (!isPlainObject(patch)) return { settings: null, problems: ['请求体必须是 JSON 对象'] }
  const problems = []
  for (const key of Object.keys(patch)) {
    if (!PATCH_KEYS.has(key)) problems.push(`不支持的设置项：${key}`)
  }
  const next = effectiveAgyRuntime(config)
  if (patch.process_mode !== undefined) {
    const mode = String(patch.process_mode ?? '')
      .trim()
      .toLowerCase()
    if (!PROCESS_MODES.includes(mode)) {
      problems.push(`process_mode 必须是 ${PROCESS_MODES.join(' / ')}`)
    } else {
      next.process_mode = mode
    }
  }
  if (patch.history_mode !== undefined) {
    const mode = String(patch.history_mode ?? '')
      .trim()
      .toLowerCase()
    if (!HISTORY_MODES.includes(mode)) {
      problems.push(`history_mode 必须是 ${HISTORY_MODES.join(' / ')}`)
    } else {
      next.history_mode = mode
    }
  }
  if (patch.session_ttl_seconds !== undefined) {
    const value = Number(patch.session_ttl_seconds)
    const { min, max } = AGY_RUNTIME_BOUNDS.session_ttl_seconds
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      problems.push(`session_ttl_seconds 必须是 ${min}..${max} 的整数`)
    } else {
      next.session_ttl_seconds = value
    }
  }
  if (patch.max_sessions !== undefined) {
    const value = Number(patch.max_sessions)
    const { min, max } = AGY_RUNTIME_BOUNDS.max_sessions
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      problems.push(`max_sessions 必须是 ${min}..${max} 的整数`)
    } else {
      next.max_sessions = value
    }
  }
  if (patch.max_sessions_per_key !== undefined) {
    const value = Number(patch.max_sessions_per_key)
    const { min, max } = AGY_RUNTIME_BOUNDS.max_sessions_per_key
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      problems.push(`max_sessions_per_key 必须是 ${min}..${max} 的整数`)
    } else {
      next.max_sessions_per_key = value
    }
  }
  if (patch.proxy_id !== undefined) {
    if (patch.proxy_id !== null && typeof patch.proxy_id !== 'string') {
      problems.push('proxy_id 必须是字符串或空')
    } else {
      const id = String(patch.proxy_id ?? '').trim()
      if (id.length > 128) problems.push('proxy_id 不能超过 128 个字符')
      else next.proxy_id = id
    }
  }
  if (next.max_sessions_per_key > next.max_sessions) {
    if (patch.max_sessions_per_key !== undefined) {
      problems.push('max_sessions_per_key 不能大于 max_sessions')
    } else {
      next.max_sessions_per_key = next.max_sessions
    }
  }
  if (next.process_mode === 'one-shot' && next.history_mode === 'delta') {
    problems.push('one-shot 模式只能搭配 replay 或 auto 历史模式')
  }
  if (problems.length) return { settings: null, problems }
  return { settings: Object.freeze(next), problems: [] }
}

/** Applies stored overrides on top of the environment-derived configuration. */
export function mergeStoredAgyRuntime(config, stored) {
  if (!isPlainObject(stored)) return { config, problems: [] }
  const patch = {}
  for (const key of PATCH_KEYS) {
    if (stored[key] !== undefined) patch[key] = stored[key]
  }
  const { settings, problems } = normalizeAgyRuntimePatch(patch, config)
  if (!settings) return { config, problems }
  return { config: applyAgyRuntime(config, settings), problems: [] }
}

export function applyAgyRuntime(config, settings) {
  if (!settings) return config
  return Object.freeze({
    ...config,
    processMode: settings.process_mode,
    historyMode: settings.history_mode,
    sessionTtlMs: Math.round(settings.session_ttl_seconds * 1000),
    maxSessions: settings.max_sessions,
    maxSessionsPerKey: settings.max_sessions_per_key,
    proxyId: settings.proxy_id || null,
  })
}
