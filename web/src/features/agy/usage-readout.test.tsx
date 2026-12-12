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

test('parses quota buckets without treating a usage probe as account totals', () => {
  expect(parseAgyUsage(usage)).toEqual({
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

test('renders quota buckets and omits unverified probe token totals', () => {
  const html = renderToStaticMarkup(<AgyUsageReadout usage={usage} />)
  expect(html).not.toContain('输入 token')
  expect(html).not.toContain('缓存读取 token')
  expect(html).not.toContain('总计 token')
  expect(html).toContain('Gemini Models')
  expect(html).toContain('Weekly Limit Remaining')
  expect(html).toContain('weekly')
  expect(html).toContain('剩余')
  expect(html).toContain('重置')
  expect(html).toContain('读取于')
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
  expect(empty).toContain('未返回可显示的额度数据')
})
