import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test } from 'vitest'
import type { AgyUsageResult } from './types'
import { AgyUsageReadout, parseAgyUsage } from './usage-readout'

const usage: AgyUsageResult = {
  checked_at: '2026-12-12T18:00:00.000Z',
  error_code: null,
  usage: {
    status: 'SUCCESS',
    duration_seconds: 12.5,
    num_turns: 2,
    usage: {
      input_tokens: 1000,
      output_tokens: 80,
      thinking_tokens: 20,
      cache_read_tokens: 600,
      total_tokens: 1100,
    },
    command: {
      name: 'usage',
      data: {
        description: 'Quota resets automatically',
        groups: [
          {
            name: 'Gemini Models',
            description: 'Models in this group',
            buckets: [
              {
                id: 'gemini-weekly',
                name: 'Weekly Limit Remaining',
                description: 'refreshes in 6 days',
                window: 'weekly',
                remaining_fraction: 0.75,
                reset_time: '2026-12-19T06:24:40Z',
              },
            ],
          },
        ],
      },
    },
    command_name: 'not-a-whitelisted-shape',
  },
}

test('parses token usage and quota buckets from the official usage shape', () => {
  expect(parseAgyUsage(usage)).toEqual({
    durationSeconds: 12.5,
    turns: 2,
    metrics: [
      { key: 'input', label: '输入 token', value: 1000 },
      { key: 'output', label: '输出 token', value: 80 },
      { key: 'thinking', label: '思考 token', value: 20 },
      { key: 'cacheRead', label: '缓存读取 token', value: 600 },
      { key: 'total', label: '总计 token', value: 1100 },
    ],
    groups: [
      {
        name: 'Gemini Models',
        description: 'Models in this group',
        buckets: [
          {
            id: 'gemini-weekly',
            name: 'Weekly Limit Remaining',
            description: 'refreshes in 6 days',
            window: 'weekly',
            remainingFraction: 0.75,
            resetTime: '2026-12-19T06:24:40Z',
          },
        ],
      },
    ],
  })
})

test('renders cache reads and quota buckets without presenting them as hit rate', () => {
  const html = renderToStaticMarkup(<AgyUsageReadout usage={usage} />)
  expect(html).toContain('输入 token')
  expect(html).toContain('1.0K')
  expect(html).toContain('输出 token')
  expect(html).toContain('思考 token')
  expect(html).toContain('缓存读取 token')
  expect(html).toContain('600')
  expect(html).toContain('总计 token')
  expect(html).toContain('1.1K')
  expect(html).toContain('Gemini Models')
  expect(html).toContain('Weekly Limit Remaining')
  expect(html).toContain('weekly')
  expect(html).toContain('剩余')
  expect(html).toContain('重置')
  expect(html).toContain('不等同于每请求缓存命中率')
})

test('keeps error codes and empty usage states explicit', () => {
  const failed = renderToStaticMarkup(
    <AgyUsageReadout
      usage={{
        usage: null,
        checked_at: '2026-12-12T18:00:00.000Z',
        error_code: 'agy_usage_failed',
      }}
    />
  )
  expect(failed).toContain('agy_usage_failed')

  const empty = renderToStaticMarkup(
    <AgyUsageReadout
      usage={{
        usage: {},
        checked_at: '2026-12-12T18:00:00.000Z',
        error_code: null,
      }}
    />
  )
  expect(empty).toContain('未返回可显示的 token 或额度数据')
})
