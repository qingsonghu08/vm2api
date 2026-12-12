import type { HealthVerdict } from '@/types/panel-vm'

export type AgyInstallJob = {
  id: string
  state: 'running' | 'succeeded' | 'failed'
  started_at: string
  finished_at: string | null
  version: string | null
  error: { code: string; message: string } | null
  activation_error: string | null
}

export type AgyInstallStatus = {
  supported: boolean
  installed: boolean
  version: string | null
  binary: string | null
  source: 'configured' | 'managed' | 'path' | 'missing'
  root: string
  platform: string
  installing: boolean
  job: AgyInstallJob | null
}

export type AgyRuntimeCounters = {
  created: number
  reused: number
  evicted: number
  expired: number
  historyMismatch: number
  spawnFailed: number
  lastError: string | null
  lastSpawnAt: string | null
  lastTurnAt: string | null
}

export type AgyRuntimeSnapshot = {
  max_sessions: number
  max_sessions_per_key: number
  session_ttl_seconds: number
  process_mode: 'one-shot' | 'resident'
  live: number
  leased: number
  awaiting_tools: number
  counters: AgyRuntimeCounters
}

export type AgyUsageResult = {
  usage: Record<string, unknown> | null
  checked_at: string
  error_code: string | null
}

export type AgyLoginState = {
  active: boolean
  url?: string | null
  started_at: string | null
}

export type AgyStatus = {
  signedIn: boolean
  known: boolean
  email: string | null
  unavailable: boolean
  checked_at: string | null
  models: string[]
  login: AgyLoginState
  runtime: AgyRuntimeSnapshot | null
  install: AgyInstallStatus | null
  usage_cached: AgyUsageResult | null
}

export type AgyOverview = {
  install: AgyInstallStatus | null
  account: {
    signed_in: boolean
    known: boolean
    email: string | null
    checked_at: string | null
    unavailable: boolean
    generation: number
  }
  health: HealthVerdict
  runtime: AgyRuntimeSnapshot | null
  models: string[]
  usage_cached: AgyUsageResult | null
}

export type AgySession = {
  id: string
  model: string
  effort: string | null
  state: string
  leased: boolean
  turns: number
  idle_ms: number
  age_ms: number
  tenant: string | null
}

export type AgySessions = AgyRuntimeSnapshot & {
  sessions: AgySession[]
}
