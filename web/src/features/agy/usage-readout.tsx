import { AlertTriangle } from 'lucide-react'
import { fmtNum } from '@/lib/format'
import { Badge } from '@/components/ui/badge'
import { Progress } from '@/components/ui/progress'
import type { AgyUsageResult } from './types'

type UnknownRecord = Record<string, unknown>

const percentFormat = new Intl.NumberFormat('zh-CN', {
  style: 'percent',
  maximumFractionDigits: 2,
})

export type AgyUsageMetric = {
  key: 'input' | 'output' | 'thinking' | 'cacheRead' | 'cacheWrite' | 'total'
  label: string
  value: number
}

export type AgyUsageBucket = {
  id: string | null
  name: string
  description: string | null
  window: string | null
  remainingFraction: number | null
  resetTime: string | null
}

export type AgyUsageGroup = {
  name: string
  description: string | null
  buckets: AgyUsageBucket[]
}

export type ParsedAgyUsage = {
  durationSeconds: number | null
  turns: number | null
  metrics: AgyUsageMetric[]
  groups: AgyUsageGroup[]
}

function asRecord(value: unknown): UnknownRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as UnknownRecord)
    : null
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function remainingFraction(value: unknown): number | null {
  const n = finiteNumber(value)
  return n != null && n >= 0 && n <= 1 ? n : null
}

function parseBucket(value: unknown, index: number): AgyUsageBucket | null {
  const row = asRecord(value)
  if (!row) return null
  const id = nonEmptyString(row.id)
  const name = nonEmptyString(row.name) || id || `额度 ${String(index + 1)}`
  return {
    id,
    name,
    description: nonEmptyString(row.description),
    window: nonEmptyString(row.window),
    remainingFraction: remainingFraction(row.remaining_fraction),
    resetTime: nonEmptyString(row.reset_time),
  }
}

function parseGroup(value: unknown, index: number): AgyUsageGroup | null {
  const row = asRecord(value)
  if (!row) return null
  const buckets = Array.isArray(row.buckets)
    ? row.buckets
        .map((bucket, bucketIndex) => parseBucket(bucket, bucketIndex))
        .filter((bucket): bucket is AgyUsageBucket => bucket != null)
    : []
  return {
    name: nonEmptyString(row.name) || `额度组 ${String(index + 1)}`,
    description: nonEmptyString(row.description),
    buckets,
  }
}

export function parseAgyUsage(
  usage: AgyUsageResult | null | undefined
): ParsedAgyUsage | null {
  const root = asRecord(usage?.usage)
  if (!root) return null

  const tokens = asRecord(root.usage)
  const candidateMetrics: Array<{
    key: AgyUsageMetric['key']
    label: string
    value: number | null
  }> = [
    {
      key: 'input',
      label: '输入 token',
      value: finiteNumber(tokens?.input_tokens),
    },
    {
      key: 'output',
      label: '输出 token',
      value: finiteNumber(tokens?.output_tokens),
    },
    {
      key: 'thinking',
      label: '思考 token',
      value: finiteNumber(tokens?.thinking_tokens),
    },
    {
      key: 'cacheRead',
      label: '缓存读取 token',
      value:
        finiteNumber(tokens?.cache_read_tokens) ??
        finiteNumber(tokens?.cached_tokens),
    },
    {
      key: 'cacheWrite',
      label: '缓存写入 token',
      value: finiteNumber(tokens?.cache_creation_tokens),
    },
    {
      key: 'total',
      label: '总计 token',
      value: finiteNumber(tokens?.total_tokens),
    },
  ]

  const command = asRecord(root.command)
  const commandData = asRecord(command?.data)
  const groups = Array.isArray(commandData?.groups)
    ? commandData.groups
        .map((group, index) => parseGroup(group, index))
        .filter((group): group is AgyUsageGroup => group != null)
    : []

  return {
    durationSeconds: finiteNumber(root.duration_seconds),
    turns: finiteNumber(root.num_turns),
    metrics: candidateMetrics.filter(
      (metric): metric is AgyUsageMetric => metric.value != null
    ),
    groups: groups.filter((group) => group.buckets.length > 0),
  }
}

function formatTime(value: string | null): string {
  if (!value) return '未提供'
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) return value
  return new Date(parsed).toLocaleString('zh-CN', { hour12: false })
}

function formatRemaining(value: number | null): string {
  if (value == null) return '剩余比例未知'
  return `剩余 ${percentFormat.format(value)}`
}

function BucketRow({
  bucket,
  compact,
}: {
  bucket: AgyUsageBucket
  compact: boolean
}) {
  return (
    <li className='grid gap-1 border-t py-2 first:border-t-0 first:pt-0 sm:grid-cols-[minmax(0,1fr)_auto] sm:gap-x-4'>
      <div className='min-w-0'>
        <div className='flex flex-wrap items-center gap-1.5'>
          <span className='text-xs font-medium [overflow-wrap:anywhere]'>
            {bucket.name}
          </span>
          {bucket.window ? (
            <Badge variant='outline' className='font-mono'>
              {bucket.window}
            </Badge>
          ) : null}
        </div>
        {!compact && bucket.description ? (
          <p className='mt-0.5 text-[11px] text-muted-foreground'>
            {bucket.description}
          </p>
        ) : null}
      </div>
      <div className='text-left text-xs tabular-nums sm:text-right'>
        <div>{formatRemaining(bucket.remainingFraction)}</div>
        <div className='text-[11px] text-muted-foreground'>
          重置 {formatTime(bucket.resetTime)}
        </div>
      </div>
      {bucket.remainingFraction != null ? (
        <Progress
          aria-hidden='true'
          className='h-1.5 sm:col-span-2'
          value={bucket.remainingFraction * 100}
        />
      ) : null}
    </li>
  )
}

export function AgyUsageReadout({
  usage,
  compact = false,
}: {
  usage: AgyUsageResult | null | undefined
  compact?: boolean
}) {
  if (usage?.error_code) {
    return (
      <p className='flex items-center gap-1.5 text-xs text-destructive'>
        <AlertTriangle className='size-3.5' />
        额度读取失败：{usage.error_code}
      </p>
    )
  }

  const parsed = parseAgyUsage(usage)
  if (!parsed) {
    return <p className='text-xs text-muted-foreground'>尚未读取额度。</p>
  }

  const cacheRead = parsed.metrics.find((metric) => metric.key === 'cacheRead')
  return (
    <div className='space-y-2' aria-label='AGY 额度与用量'>
      <div className='flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground'>
        {parsed.durationSeconds != null ? (
          <span>耗时 {parsed.durationSeconds.toFixed(1)}s</span>
        ) : null}
        {parsed.turns != null ? <span>{fmtNum(parsed.turns)} 轮</span> : null}
        {usage?.checked_at ? (
          <span>读取于 {formatTime(usage.checked_at)}</span>
        ) : null}
      </div>

      {parsed.metrics.length ? (
        <dl className='grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-3'>
          {parsed.metrics.map((metric) => (
            <div key={metric.key}>
              <dt className='text-muted-foreground'>{metric.label}</dt>
              <dd className='mt-0.5 font-mono text-sm font-medium tabular-nums'>
                {fmtNum(metric.value)}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}

      {parsed.groups.length ? (
        <div className='space-y-2'>
          {parsed.groups.map((group, groupIndex) => (
            <section key={`${group.name}:${String(groupIndex)}`}>
              <div className='flex flex-wrap items-baseline gap-x-2 gap-y-0.5'>
                <h3 className='text-xs font-medium'>{group.name}</h3>
                {!compact && group.description ? (
                  <p className='text-[11px] text-muted-foreground'>
                    {group.description}
                  </p>
                ) : null}
              </div>
              <ul className='mt-1'>
                {group.buckets.map((bucket, index) => (
                  <BucketRow
                    key={`${bucket.id || bucket.name}:${String(index)}`}
                    bucket={bucket}
                    compact={compact}
                  />
                ))}
              </ul>
            </section>
          ))}
        </div>
      ) : null}

      {!parsed.metrics.length && !parsed.groups.length ? (
        <p className='text-xs text-muted-foreground'>
          官方 usage 未返回可显示的 token 或额度数据。
        </p>
      ) : null}
      {cacheRead ? (
        <p className='text-[11px] text-muted-foreground'>
          缓存读取 token 是 usage 命令的读数，不等同于每请求缓存命中率。
        </p>
      ) : null}
    </div>
  )
}
