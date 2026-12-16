const DEFAULT_USAGE_MAX_AGE_MS = 60_000
const DEFAULT_ACCOUNT_STALE_MS = 10 * 60_000
const MAX_USAGE_DEPTH = 7
const MAX_USAGE_ITEMS = 80
const ENUM_LABEL_KEYS = new Set(['id', 'name', 'plan', 'status', 'tier'])
const UUID_RE = /(?:^|[^0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=$|[^0-9a-f])/i
const LONG_HEX_RE = /(?:^|[^0-9a-f])[0-9a-f]{16,}(?=$|[^0-9a-f])/i

const SAFE_USAGE_KEYS = new Set([
  'available',
  'buckets',
  'cache_creation_tokens',
  'cache_read_tokens',
  'cached_tokens',
  'checked_at',
  'command',
  'data',
  'daily',
  'description',
  'duration_seconds',
  'enabled',
  'expires_at',
  'groups',
  'hourly',
  'id',
  'input_tokens',
  'limit',
  'model',
  'model_groups',
  'models',
  'monthly',
  'name',
  'num_turns',
  'output_tokens',
  'plan',
  'quota',
  'remaining',
  'remaining_fraction',
  'requests',
  'reset_at',
  'reset_at_ms',
  'reset_time',
  'resets_at',
  'status',
  'subscription',
  'thinking_tokens',
  'tier',
  'tokens',
  'total',
  'total_tokens',
  'used',
  'used_fraction',
  'usage',
  'weekly',
  'window',
  'windows',
])

function nowIso() {
  return new Date().toISOString()
}

export function maskAgyEmail(value) {
  const email = String(value || '').trim()
  const at = email.indexOf('@')
  if (at <= 0 || at === email.length - 1) return null
  const local = email.slice(0, at)
  const domain = email.slice(at + 1)
  const visible = local.slice(0, Math.min(2, local.length))
  return `${visible}${local.length > visible.length ? '***' : ''}@${domain}`
}

function isoDate(value) {
  if (typeof value !== 'string' || value.length > 64 || value.includes('@')) return false
  if (!/^\d{4}-\d{2}-\d{2}(?:T|$)/.test(value)) return false
  const parsed = Date.parse(value)
  return Number.isFinite(parsed)
}

function digitHeavy(value) {
  const letters = value.match(/[A-Za-z]/g)?.length || 0
  const digits = value.match(/\d/g)?.length || 0
  return letters === 0 || digits > letters * 2
}

function looksOpaqueIdentifier(value) {
  return UUID_RE.test(value) || LONG_HEX_RE.test(value)
}

function safeLabel(value) {
  if (typeof value !== 'string' || value.length > 128 || value.includes('@')) return false
  if (value.includes('/') || value.includes('\\') || digitHeavy(value) || looksOpaqueIdentifier(value)) return false
  return /^[A-Za-z0-9._: ()-]+$/.test(value)
}

function safeEnumLabel(value) {
  if (typeof value !== 'string' || value.length > 64 || value.includes('@')) return false
  if (value.includes('/') || value.includes('\\') || digitHeavy(value) || looksOpaqueIdentifier(value)) return false
  return /^[A-Za-z][A-Za-z0-9 ._-]*$/.test(value)
}

/**
 * Usage output is CLI-controlled data. Keep only the quota-shaped allow-list
 * the panel renders, never account identifiers, project ids or diagnostic text.
 */
export function pickAgyUsageFields(value, depth = 0, key = '') {
  if (depth > MAX_USAGE_DEPTH || value == null) return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const labelOk = ENUM_LABEL_KEYS.has(key) ? safeEnumLabel(value) : safeLabel(value)
    return isoDate(value) || labelOk ? value : null
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_USAGE_ITEMS)
      .map((item) => pickAgyUsageFields(item, depth + 1, key))
      .filter((item) => item != null)
  }
  if (typeof value !== 'object') return null
  const out = {}
  for (const [key, child] of Object.entries(value)) {
    if (!SAFE_USAGE_KEYS.has(key)) continue
    const picked = pickAgyUsageFields(child, depth + 1, key)
    if (picked != null) out[key] = picked
  }
  return Object.keys(out).length ? out : null
}

function publicLoginState(state) {
  return {
    active: state?.active === true,
    started_at: state?.started_at || null,
  }
}

function healthForAccount({ signedIn, unavailable, stale = false, checkedAtMs = null }) {
  if (stale) {
    return {
      credential: { kind: 'unknown' },
      capacity: [],
      path: { kind: 'ok' },
      schedulability: { kind: 'blocked' },
      findings: [
        {
          axis: 'credential',
          code: 'agy_account_status_stale',
          severity: 'temporary',
          scope: { kind: 'account' },
          since: Number.isFinite(checkedAtMs) ? checkedAtMs : 0,
          message: 'the last AGY account check is stale',
        },
      ],
    }
  }
  if (unavailable) {
    return {
      credential: { kind: 'unknown' },
      capacity: [],
      path: { kind: 'fault', fault: 'transport' },
      schedulability: { kind: 'blocked' },
      findings: [],
    }
  }
  if (!signedIn) {
    return {
      credential: { kind: 'needs_user_action', action: 'reauth' },
      capacity: [],
      path: { kind: 'ok' },
      schedulability: { kind: 'blocked' },
      findings: [],
    }
  }
  return {
    credential: { kind: 'valid' },
    capacity: [],
    path: { kind: 'ok' },
    schedulability: { kind: 'eligible' },
    findings: [],
  }
}

function statusAgeMs(account) {
  const cached = Number(account?.cache_age_ms)
  if (Number.isFinite(cached) && cached >= 0) return cached
  const checked = Date.parse(String(account?.checked_at || ''))
  return Number.isFinite(checked) ? Math.max(0, Date.now() - checked) : null
}

function withoutSessions(runtime) {
  if (!runtime || typeof runtime !== 'object') return null
  const { sessions: _sessions, ...aggregates } = runtime
  return aggregates
}

/**
 * Read-only projection shared by the account card and the AGY channel row.
 * Only the explicit usage POST reaches the usage CLI; status and overview never
 * include the OAuth URL or per-session identifiers.
 */
export function createAgyPanelService({
  manager = null,
  installer = null,
  forwarder = null,
  getConfig = () => null,
  usageMaxAgeMs = DEFAULT_USAGE_MAX_AGE_MS,
  accountStaleMs = DEFAULT_ACCOUNT_STALE_MS,
  now = Date.now,
} = {}) {
  let usageCache = null
  let usageInflight = null
  let generation = 0
  let lastAccountIdentity = null

  function runtimeStats(includeSessions) {
    try {
      return forwarder?.stats?.({ includeSessions }) || null
    } catch {
      return null
    }
  }

  async function installStatus({ refresh = false } = {}) {
    return installer?.status ? installer.status({ refresh }) : null
  }

  async function status({ force = false } = {}) {
    const install = await installStatus({ refresh: force })
    if (!manager) {
      return {
        signedIn: false,
        known: false,
        email: null,
        unavailable: true,
        checked_at: null,
        models: [],
        login: publicLoginState(null),
        install,
        runtime: withoutSessions(runtimeStats(false)),
        usage_cached: usageCache?.value || null,
      }
    }
    const account = force ? await manager.status({ force: true }) : manager.cachedStatus?.() || null
    let models = manager.cachedModels?.() || []
    if (force && account?.signedIn) {
      try {
        models = await manager.listModels({ force: true })
      } catch {}
    }
    return {
      signedIn: account?.signedIn === true,
      known: account != null,
      email: account?.email || null,
      unavailable: account?.unavailable === true,
      checked_at: account?.checked_at || null,
      models,
      login: publicLoginState(manager.loginState()),
      install,
      runtime: withoutSessions(runtimeStats(false)),
      usage_cached: usageCache?.value || null,
    }
  }

  async function overview() {
    const install = await installStatus({ refresh: false })
    const account = manager?.cachedStatus?.() || null
    const checkedAt = account?.checked_at || null
    const accountIdentity = account
      ? `${account.email || ''}\u0000${account.signedIn === true}\u0000${account.unavailable === true}`
      : ''
    if (accountIdentity !== lastAccountIdentity) {
      generation += 1
      lastAccountIdentity = accountIdentity
    }
    const stale = account != null && (statusAgeMs(account) ?? 0) > accountStaleMs
    const checkedAtMs = Date.parse(String(checkedAt || ''))
    const config = getConfig() || {}
    return {
      install,
      account: {
        signed_in: account?.signedIn === true,
        known: account != null,
        email: maskAgyEmail(account?.email),
        checked_at: checkedAt,
        unavailable: account?.unavailable === true,
        generation,
      },
      health: healthForAccount({
        signedIn: account?.signedIn === true,
        unavailable: account?.unavailable === true,
        stale,
        checkedAtMs,
      }),
      runtime: withoutSessions(runtimeStats(false)),
      models: Array.isArray(config.models) ? config.models : [],
      usage_cached: usageCache?.value || null,
    }
  }

  function sessions() {
    return runtimeStats(true)
  }

  function login() {
    return manager?.loginState ? manager.loginState() : { active: false, url: null, started_at: null }
  }

  function invalidate() {
    usageCache = null
    usageInflight = null
    generation += 1
    lastAccountIdentity = null
  }

  async function usage() {
    if (!manager?.usage) {
      return { usage: null, checked_at: nowIso(), error_code: 'agy_unavailable' }
    }
    if (usageCache && now() - usageCache.at < usageMaxAgeMs) return usageCache.value
    if (usageInflight) return usageInflight
    const checkedAt = nowIso()
    const probeGeneration = generation
    const probe = (async () => {
      let value
      try {
        value = {
          usage: pickAgyUsageFields(await manager.usage()),
          checked_at: checkedAt,
          error_code: null,
        }
      } catch (error) {
        value = {
          usage: null,
          checked_at: checkedAt,
          error_code: error?.code === 'agy_usage_invalid' ? 'agy_usage_invalid' : 'agy_usage_failed',
        }
      }
      if (probeGeneration === generation) usageCache = { at: now(), value }
      return value
    })()
    usageInflight = probe
    try {
      return await probe
    } finally {
      if (usageInflight === probe) usageInflight = null
    }
  }

  return { status, overview, sessions, login, usage, invalidate }
}
