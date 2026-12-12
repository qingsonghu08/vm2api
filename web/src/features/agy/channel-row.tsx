import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import {
  Activity,
  ChevronDown,
  ChevronUp,
  Gauge,
  KeyRound,
  RefreshCw,
  Settings2,
  Sparkles,
  TriangleAlert,
} from 'lucide-react'
import { toast } from 'sonner'
import { fmtNum } from '@/lib/format'
import { verdictPrimaryView } from '@/lib/health-verdict'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  agyOverviewQueryOptions,
  agyQueryKeys,
  agySessionsQueryOptions,
  refreshAgyStatus,
  refreshAgyUsage,
} from './queries'
import type { AgyRuntimeSnapshot, AgyUsageResult } from './types'

function formatSince(value: unknown): string {
  if (!value) return '—'
  const parsed = typeof value === 'number' ? value : Date.parse(String(value))
  if (!Number.isFinite(parsed)) return '—'
  return new Date(parsed).toLocaleString('zh-CN', {
    hour12: false,
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function formatAge(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—'
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return '<1m'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h${minutes % 60}m`
  return `${Math.floor(hours / 24)}d${hours % 24}h`
}

function usageLines(usage: AgyUsageResult | null | undefined): string[] {
  if (!usage?.usage) return []
  const lines: string[] = []
  const visit = (value: unknown, prefix = '') => {
    if (lines.length >= 8) return
    if (value == null) return
    if (typeof value !== 'object') {
      lines.push(`${prefix || 'value'}=${String(value)}`)
      return
    }
    if (Array.isArray(value)) {
      if (value.length && typeof value[0] !== 'object') {
        lines.push(`${prefix || 'values'}=${value.slice(0, 4).join(', ')}`)
      }
      return
    }
    for (const [key, child] of Object.entries(
      value as Record<string, unknown>
    )) {
      visit(child, prefix ? `${prefix}.${key}` : key)
      if (lines.length >= 8) return
    }
  }
  visit(usage.usage)
  return lines
}

function UsageReadout({ usage }: { usage: AgyUsageResult | null | undefined }) {
  const lines = usageLines(usage)
  if (usage?.error_code) {
    return (
      <p className='flex items-center gap-1.5 text-xs text-destructive'>
        <TriangleAlert className='size-3.5' />
        额度读取失败：{usage.error_code}
      </p>
    )
  }
  if (!lines.length) {
    return <p className='text-xs text-muted-foreground'>尚未读取额度。</p>
  }
  return (
    <div className='space-y-1'>
      <div className='flex flex-wrap gap-x-4 gap-y-1'>
        {lines.map((line) => (
          <span
            key={line}
            className='font-mono text-[11px] text-muted-foreground'
          >
            {line}
          </span>
        ))}
      </div>
      <p className='text-[11px] text-muted-foreground'>
        读取于 {formatSince(usage?.checked_at)}
      </p>
    </div>
  )
}

function RuntimeMetrics({ runtime }: { runtime: AgyRuntimeSnapshot | null }) {
  if (!runtime) return null
  return (
    <div className='grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-4'>
      <div>
        <div className='text-muted-foreground'>常驻会话</div>
        <div className='mt-0.5 font-mono text-sm font-medium tabular-nums'>
          {runtime.live}/{runtime.max_sessions}
        </div>
      </div>
      <div>
        <div className='text-muted-foreground'>每 Key 上限</div>
        <div className='mt-0.5 font-mono text-sm font-medium tabular-nums'>
          {runtime.max_sessions_per_key}
        </div>
      </div>
      <div>
        <div className='text-muted-foreground'>复用 / 回收</div>
        <div className='mt-0.5 font-mono text-sm font-medium tabular-nums'>
          {fmtNum(runtime.counters.reused)} /{' '}
          {fmtNum(runtime.counters.expired + runtime.counters.evicted)}
        </div>
      </div>
      <div>
        <div className='text-muted-foreground'>保留</div>
        <div className='mt-0.5 font-mono text-sm font-medium tabular-nums'>
          {Math.round(runtime.session_ttl_seconds / 60)}m
        </div>
      </div>
    </div>
  )
}

export function AgyChannelRow({ className }: { className?: string }) {
  const qc = useQueryClient()
  const [sessionsOpen, setSessionsOpen] = useState(false)
  const overview = useQuery(agyOverviewQueryOptions(30_000))
  const sessions = useQuery(agySessionsQueryOptions(sessionsOpen))
  const statusRefresh = useMutation({
    mutationFn: refreshAgyStatus,
    onSuccess: async (status) => {
      qc.setQueryData(agyQueryKeys.status, status)
      await qc.invalidateQueries({ queryKey: agyQueryKeys.overview })
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const usageRefresh = useMutation({
    mutationFn: refreshAgyUsage,
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: agyQueryKeys.overview })
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const data = overview.data
  const account = data?.account
  const install = data?.install
  const verdict = data?.health ? verdictPrimaryView(data.health) : null
  const signedIn = account?.signed_in === true
  const stateText =
    install && !install.installed
      ? '未安装'
      : !account?.known
        ? '待检查'
        : account.unavailable
          ? '不可用'
          : signedIn
            ? verdict?.tone.text || '已登录'
            : '需登录'
  const usage = usageRefresh.data ?? data?.usage_cached

  return (
    <section
      className={cn('rounded-lg border border-border bg-card', className)}
    >
      <div className='flex flex-wrap items-start justify-between gap-3 px-3.5 py-3 sm:px-4'>
        <div className='flex min-w-0 items-start gap-2.5'>
          <span className='mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-md border bg-muted/60'>
            <Sparkles className='size-4' aria-hidden />
          </span>
          <div className='min-w-0 space-y-1'>
            <div className='flex flex-wrap items-center gap-1.5'>
              <h2 className='text-sm font-semibold'>AGY 官方通道</h2>
              <Badge
                variant={
                  install && !install.installed
                    ? 'outline'
                    : signedIn && !account?.unavailable
                      ? 'secondary'
                      : 'destructive'
                }
              >
                {stateText}
              </Badge>
              {install?.version ? (
                <Badge variant='outline' className='font-mono'>
                  v{install.version}
                </Badge>
              ) : null}
              {install?.source === 'configured' ? (
                <Badge variant='outline'>自定义路径</Badge>
              ) : null}
            </div>
            <p className='truncate text-xs text-muted-foreground'>
              {account?.email || '尚未读取 Google 账号'}
              {account?.checked_at
                ? ` · ${formatSince(account.checked_at)}`
                : ''}
            </p>
          </div>
        </div>
        <div className='flex flex-wrap items-center gap-1.5'>
          <Button
            type='button'
            size='sm'
            variant='outline'
            loading={statusRefresh.isPending}
            onClick={() => statusRefresh.mutate()}
          >
            <Activity />
            检查账号
          </Button>
          <Button
            type='button'
            size='sm'
            variant='outline'
            loading={usageRefresh.isPending}
            onClick={() => usageRefresh.mutate()}
          >
            <Gauge />
            刷新额度
          </Button>
          <Button asChild size='sm' variant='outline'>
            <Link to='/settings/$tab' params={{ tab: 'agy' }}>
              <Settings2 />
              管理
            </Link>
          </Button>
        </div>
      </div>

      <div className='grid gap-3 border-t px-3.5 py-3 sm:px-4 lg:grid-cols-[minmax(0,1fr)_minmax(260px,0.9fr)]'>
        <RuntimeMetrics runtime={data?.runtime || null} />
        <div className='min-w-0 space-y-1.5'>
          <UsageReadout usage={usage} />
          {data?.models?.length ? (
            <p className='truncate font-mono text-[11px] text-muted-foreground'>
              {data.models.slice(0, 3).join(' · ')}
              {data.models.length > 3 ? ` +${data.models.length - 3}` : ''}
            </p>
          ) : (
            <p className='text-xs text-muted-foreground'>模型目录为空。</p>
          )}
        </div>
      </div>

      <div className='border-t px-3.5 py-2 sm:px-4'>
        <div className='flex flex-wrap items-center justify-between gap-2'>
          <button
            type='button'
            className='inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground'
            onClick={() => setSessionsOpen((value) => !value)}
          >
            <KeyRound className='size-3.5' />
            会话明细 {data?.runtime?.live ?? 0}
            {sessionsOpen ? (
              <ChevronUp className='size-3.5' />
            ) : (
              <ChevronDown className='size-3.5' />
            )}
          </button>
          <button
            type='button'
            className='inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground'
            onClick={() => {
              void overview.refetch()
              if (sessionsOpen) void sessions.refetch()
            }}
          >
            <RefreshCw className='size-3.5' />
            刷新
          </button>
        </div>
        {sessionsOpen ? (
          <div className='mt-2 overflow-x-auto border-t pt-2'>
            {sessions.isLoading ? (
              <p className='py-2 text-xs text-muted-foreground'>读取会话…</p>
            ) : sessions.error ? (
              <p className='py-2 text-xs text-destructive'>
                {sessions.error.message}
              </p>
            ) : sessions.data?.sessions.length ? (
              <table className='w-full min-w-[640px] text-left text-xs'>
                <thead className='text-muted-foreground'>
                  <tr>
                    <th className='pr-3 pb-1.5 font-medium'>会话</th>
                    <th className='pr-3 pb-1.5 font-medium'>模型</th>
                    <th className='pr-3 pb-1.5 font-medium'>状态</th>
                    <th className='pr-3 pb-1.5 text-right font-medium'>轮次</th>
                    <th className='pr-3 pb-1.5 text-right font-medium'>空闲</th>
                    <th className='pb-1.5 text-right font-medium'>存活</th>
                  </tr>
                </thead>
                <tbody className='font-mono'>
                  {sessions.data.sessions.map((session) => (
                    <tr key={session.id} className='border-t border-border/60'>
                      <td className='py-1.5 pr-3'>{session.id.slice(0, 12)}</td>
                      <td className='py-1.5 pr-3'>
                        {session.model}
                        {session.effort ? `/${session.effort}` : ''}
                      </td>
                      <td className='py-1.5 pr-3'>
                        {session.state}
                        {session.leased ? ' · leased' : ''}
                      </td>
                      <td className='py-1.5 pr-3 text-right tabular-nums'>
                        {session.turns}
                      </td>
                      <td className='py-1.5 pr-3 text-right tabular-nums'>
                        {formatAge(session.idle_ms)}
                      </td>
                      <td className='py-1.5 text-right tabular-nums'>
                        {formatAge(session.age_ms)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className='py-2 text-xs text-muted-foreground'>
                没有常驻会话。
              </p>
            )}
          </div>
        ) : null}
      </div>
    </section>
  )
}
