import { queryOptions } from '@tanstack/react-query'
import { api } from '@/lib/api'
import type {
  AgyLoginState,
  AgyOverview,
  AgySessions,
  AgyStatus,
  AgyUsageResult,
} from './types'

export const AGY_QUERY_ROOT = ['agy'] as const

export const agyQueryKeys = {
  all: AGY_QUERY_ROOT,
  status: [...AGY_QUERY_ROOT, 'status'] as const,
  overview: [...AGY_QUERY_ROOT, 'overview'] as const,
  sessions: [...AGY_QUERY_ROOT, 'sessions'] as const,
  login: [...AGY_QUERY_ROOT, 'login'] as const,
  runtime: [...AGY_QUERY_ROOT, 'runtime'] as const,
}

export function agyStatusQueryOptions() {
  return queryOptions({
    queryKey: agyQueryKeys.status,
    queryFn: () => api<AgyStatus>('/api/panel/agy/status'),
    staleTime: 15_000,
    refetchOnWindowFocus: false,
    retry: false,
  })
}

export function agyOverviewQueryOptions(refetchInterval?: number) {
  return queryOptions({
    queryKey: agyQueryKeys.overview,
    queryFn: () => api<AgyOverview>('/api/panel/agy/overview'),
    staleTime: 20_000,
    refetchOnWindowFocus: false,
    retry: false,
    ...(refetchInterval
      ? { refetchInterval, refetchIntervalInBackground: false }
      : {}),
  })
}

export function agySessionsQueryOptions(enabled = true) {
  return queryOptions({
    queryKey: agyQueryKeys.sessions,
    queryFn: () => api<AgySessions>('/api/panel/agy/sessions'),
    enabled,
    staleTime: 5_000,
    refetchOnWindowFocus: false,
    retry: false,
  })
}

export function agyLoginQueryOptions(enabled = true) {
  return queryOptions({
    queryKey: agyQueryKeys.login,
    queryFn: () => api<{ login: AgyLoginState }>('/api/panel/agy/login'),
    enabled,
    staleTime: 1_000,
    refetchOnWindowFocus: false,
    retry: false,
  })
}

export function refreshAgyStatus() {
  return api<AgyStatus>('/api/panel/agy/status?refresh=1')
}

export function refreshAgyUsage() {
  return api<AgyUsageResult>('/api/panel/agy/usage', { method: 'POST' })
}
