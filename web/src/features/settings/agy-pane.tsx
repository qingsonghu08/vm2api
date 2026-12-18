import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Download,
  ExternalLink,
  Gauge,
  LogIn,
  LogOut,
  RefreshCw,
  Save,
} from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  agyLoginQueryOptions,
  agyQueryKeys,
  agyStatusQueryOptions,
  refreshAgyStatus,
  refreshAgyUsage,
} from '@/features/agy/queries'
import type { AgyLoginState } from '@/features/agy/types'
import { AgyUsageReadout } from '@/features/agy/usage-readout'
import { proxiesQueryOptions } from '@/features/proxies/queries'
import { proxyIsLocal, proxyLabel, proxyStatusLabel } from '@/features/proxies/proxy-sort'

type AgyRuntimeSettings = {
  process_mode: 'one-shot' | 'resident'
  history_mode: 'auto' | 'replay' | 'delta'
  session_ttl_seconds: number
  max_sessions: number
  max_sessions_per_key: number
  proxy_id: string
}

type AgyRuntime = {
  effective: AgyRuntimeSettings
  bounds: {
    session_ttl_seconds: { min: number; max: number }
    max_sessions: { min: number; max: number }
    max_sessions_per_key: { min: number; max: number }
  }
  memory_hint_mb_per_session: number
}

async function readRuntime(): Promise<AgyRuntime> {
  return api<AgyRuntime>('/api/panel/agy/runtime')
}

function RuntimeCard() {
  const qc = useQueryClient()
  const runtime = useQuery({
    queryKey: agyQueryKeys.runtime,
    queryFn: readRuntime,
  })
  const proxies = useQuery(proxiesQueryOptions())
  const [processMode, setProcessMode] =
    useState<AgyRuntimeSettings['process_mode']>('resident')
  const [historyMode, setHistoryMode] =
    useState<AgyRuntimeSettings['history_mode']>('auto')
  const [ttlMinutes, setTtlMinutes] = useState('60')
  const [maxSessions, setMaxSessions] = useState('8')
  const [maxSessionsPerKey, setMaxSessionsPerKey] = useState('8')
  const [proxyId, setProxyId] = useState('')

  useEffect(() => {
    const effective = runtime.data?.effective
    if (!effective) return
    setProcessMode(effective.process_mode)
    setHistoryMode(effective.history_mode)
    setTtlMinutes(String(Math.round(effective.session_ttl_seconds / 60)))
    setMaxSessions(String(effective.max_sessions))
    setMaxSessionsPerKey(String(effective.max_sessions_per_key))
    setProxyId(effective.proxy_id || '')
  }, [runtime.data])

  const save = useMutation({
    mutationFn: () =>
      api('/api/panel/agy/runtime', {
        method: 'PUT',
        body: JSON.stringify({
          process_mode: processMode,
          history_mode: historyMode,
          session_ttl_seconds: Math.round(Number(ttlMinutes) * 60),
          max_sessions: Number(maxSessions),
          max_sessions_per_key: Number(maxSessionsPerKey),
          proxy_id: proxyId || '',
        }),
      }),
    onSuccess: async () => {
      toast.success('AGY 运行设置已保存')
      await qc.invalidateQueries({ queryKey: agyQueryKeys.all })
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const maxMemoryGb =
    ((runtime.data?.memory_hint_mb_per_session || 0) *
      Number(maxSessions || 0)) /
    1024
  const resident = processMode === 'resident'
  const proxyList = (proxies.data?.proxies ?? []).filter(
    (proxy) => proxy.id && !proxyIsLocal(proxy)
  )

  return (
    <section className='space-y-3 rounded-lg border p-4'>
      <div>
        <h2 className='text-sm font-medium'>AGY 会话进程</h2>
        <p className='mt-1 text-xs text-muted-foreground'>
          常驻会话会复用 agy
          进程与上下文，并按保留时长回收；单轮模式每轮结束后释放进程。
        </p>
      </div>
      <div className='grid grid-cols-1 gap-3 sm:grid-cols-2'>
        <label className='space-y-1 text-xs text-muted-foreground'>
          <span>进程模式</span>
          <Select
            value={processMode}
            onValueChange={(value) => {
              const mode = value as AgyRuntimeSettings['process_mode']
              setProcessMode(mode)
              if (mode === 'one-shot' && historyMode === 'delta')
                setHistoryMode('auto')
            }}
          >
            <SelectTrigger className='w-full'>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value='one-shot'>one-shot（每轮释放）</SelectItem>
              <SelectItem value='resident'>resident（常驻复用）</SelectItem>
            </SelectContent>
          </Select>
        </label>
        <label className='space-y-1 text-xs text-muted-foreground'>
          <span>历史模式</span>
          <Select
            value={historyMode}
            onValueChange={(value) =>
              setHistoryMode(value as AgyRuntimeSettings['history_mode'])
            }
          >
            <SelectTrigger className='w-full'>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value='auto'>auto（推荐）</SelectItem>
              <SelectItem value='replay'>replay（每轮重放）</SelectItem>
              <SelectItem value='delta' disabled={!resident}>
                delta（仅常驻）
              </SelectItem>
            </SelectContent>
          </Select>
        </label>
        <label className='space-y-1 text-xs text-muted-foreground'>
          <span>会话保留（分钟）</span>
          <Input
            inputMode='numeric'
            value={ttlMinutes}
            onChange={(event) => setTtlMinutes(event.target.value)}
          />
        </label>
        <label className='space-y-1 text-xs text-muted-foreground'>
          <span>最大会话数</span>
          <Input
            inputMode='numeric'
            value={maxSessions}
            onChange={(event) => setMaxSessions(event.target.value)}
          />
        </label>
        <label className='space-y-1 text-xs text-muted-foreground'>
          <span>每 Key 最大会话</span>
          <Input
            inputMode='numeric'
            value={maxSessionsPerKey}
            onChange={(event) => setMaxSessionsPerKey(event.target.value)}
          />
        </label>
        <label className='space-y-1 text-xs text-muted-foreground sm:col-span-2'>
          <span>AGY 出口代理</span>
          <Select
            value={proxyId || '__default__'}
            onValueChange={(value) =>
              setProxyId(value === '__default__' ? '' : value)
            }
          >
            <SelectTrigger className='w-full'>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value='__default__'>跟随容器环境（默认）</SelectItem>
              {proxyList.map((proxy) => (
                <SelectItem key={proxy.id} value={proxy.id!}>
                  {proxyLabel(proxy)} · {proxyStatusLabel(proxy)}
                </SelectItem>
              ))}
              {proxyId && !proxyList.some((proxy) => proxy.id === proxyId) ? (
                <SelectItem value={proxyId}>
                  {proxyId}（当前配置，代理不可用）
                </SelectItem>
              ) : null}
            </SelectContent>
          </Select>
          <p className='text-xs text-muted-foreground'>
            AGY 推理、登录、用量和模型查询会使用所选代理；切换后现有会话会重建。本地代理不适用于 AGY。
          </p>
        </label>
      </div>
      <div className='flex flex-wrap items-center justify-between gap-2'>
        <p className='text-xs text-muted-foreground'>
          常驻模式下按单进程约 {runtime.data?.memory_hint_mb_per_session || 0}MB
          估算，当前上限约 {maxMemoryGb.toFixed(1)}
          GB；切换进程或历史模式会立即重建现有会话，保留时长和会话上限从下一次回收开始生效。
        </p>
        <Button
          type='button'
          size='sm'
          onClick={() => save.mutate()}
          disabled={save.isPending || !runtime.data}
        >
          <Save className='size-4' />
          保存运行设置
        </Button>
      </div>
      {runtime.error ? (
        <p className='text-xs text-destructive'>{runtime.error.message}</p>
      ) : null}
    </section>
  )
}

export function AgyPane() {
  const qc = useQueryClient()
  const [code, setCode] = useState('')
  const status = useQuery({
    ...agyStatusQueryOptions(),
    refetchInterval: (query) =>
      query.state.data?.login.active || query.state.data?.install?.installing
        ? 2_000
        : false,
  })
  const loginActive = status.data?.login.active === true
  const login = useQuery({
    ...agyLoginQueryOptions(loginActive),
    refetchInterval: loginActive ? 2_000 : false,
  })
  const refresh = () => qc.invalidateQueries({ queryKey: agyQueryKeys.all })
  const statusRefresh = useMutation({
    mutationFn: refreshAgyStatus,
    onSuccess: async (data) => {
      qc.setQueryData(agyQueryKeys.status, data)
      await qc.invalidateQueries({ queryKey: agyQueryKeys.overview })
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const refreshedOnMount = useRef(false)
  useEffect(() => {
    if (refreshedOnMount.current) return
    refreshedOnMount.current = true
    statusRefresh.mutate()
  }, [])
  const usageRefresh = useMutation({
    mutationFn: refreshAgyUsage,
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: agyQueryKeys.overview })
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const start = useMutation({
    mutationFn: () =>
      api<{ login: AgyLoginState }>('/api/panel/agy/login/start', {
        method: 'POST',
      }),
    onSuccess: async (result) => {
      qc.setQueryData(agyQueryKeys.login, result)
      await refresh()
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const complete = useMutation({
    mutationFn: () =>
      api('/api/panel/agy/login/complete', {
        method: 'POST',
        body: JSON.stringify({ code: code.trim() }),
      }),
    onSuccess: async () => {
      setCode('')
      toast.success('AGY 登录成功')
      await refresh()
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const cancel = useMutation({
    mutationFn: () =>
      api<{ login: AgyLoginState }>('/api/panel/agy/login/cancel', {
        method: 'POST',
      }),
    onSuccess: async (result) => {
      qc.setQueryData(agyQueryKeys.login, result)
      await refresh()
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const logout = useMutation({
    mutationFn: () => api('/api/panel/agy/logout', { method: 'POST' }),
    onSuccess: async () => {
      setCode('')
      toast.success('已退出 AGY')
      await refresh()
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const install = useMutation({
    mutationFn: () => api('/api/panel/agy/install', { method: 'POST' }),
    onSuccess: async () => {
      toast.success('已开始安装官方 AGY')
      await refresh()
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const data = status.data
  // Status owns whether the login is active. Once it turns false, an older
  // login-query result must not keep rendering the completed OAuth URL.
  const loginState = loginActive
    ? login.data?.login || data?.login
    : data?.login
  const installState = data?.install
  const installation = installState?.job
  const installReady = !installState || installState.installed
  const loginUrl =
    loginState?.url && /^https:\/\//i.test(loginState.url) ? loginState.url : ''
  const usage = usageRefresh.data || data?.usage_cached || null
  return (
    <div className='space-y-3'>
      {installState ? (
        <section className='rounded-lg border p-4'>
          <div className='flex flex-wrap items-center justify-between gap-3'>
            <div className='min-w-0 space-y-1'>
              <div className='flex flex-wrap items-center gap-2'>
                <h2 className='text-sm font-medium'>官方 AGY 客户端</h2>
                <Badge
                  variant={installState.installed ? 'secondary' : 'outline'}
                >
                  {installState.installing
                    ? '安装中'
                    : installState.installed
                      ? installState.version
                        ? `v${installState.version}`
                        : '已安装'
                      : '未安装'}
                </Badge>
                {installState.source === 'configured' ? (
                  <Badge variant='outline'>自定义路径</Badge>
                ) : null}
              </div>
              <p className='text-xs [overflow-wrap:anywhere] text-muted-foreground'>
                {installState.installed
                  ? installState.binary
                  : '安装官方 Antigravity CLI 后即可登录 Google 账号。'}
              </p>
              {installation?.state === 'failed' && installation.error ? (
                <p className='text-xs text-destructive'>
                  {installation.error.message}
                </p>
              ) : null}
              {installation?.state === 'succeeded' &&
              installation.activation_error ? (
                <p className='text-xs text-destructive'>
                  AGY 已安装，但热切换失败：{installation.activation_error}
                </p>
              ) : null}
              {installation?.state === 'succeeded' &&
              installation.finished_at ? (
                <p className='text-xs text-muted-foreground'>
                  {installation.version
                    ? `AGY v${installation.version} 已就绪。`
                    : 'AGY 已就绪。'}
                </p>
              ) : null}
            </div>
            <Button
              type='button'
              size='sm'
              variant={installState.installed ? 'outline' : 'default'}
              onClick={() => install.mutate()}
              disabled={
                install.isPending ||
                installState.installing ||
                !installState.supported
              }
            >
              <Download className='size-4' />
              {installState.installing
                ? '安装中…'
                : installState.installed
                  ? '检查更新'
                  : '安装 AGY'}
            </Button>
          </div>
          {!installState.supported ? (
            <p className='mt-3 text-xs text-destructive'>
              面板安装仅支持 Linux x64，当前环境为 {installState.platform}。
            </p>
          ) : null}
        </section>
      ) : null}

      <section className='rounded-lg border p-4'>
        <div className='flex flex-wrap items-center justify-between gap-3'>
          <div className='space-y-1'>
            <div className='flex items-center gap-2'>
              <h2 className='text-sm font-medium'>官方 AGY 账号</h2>
              {data ? (
                <Badge variant={data.signedIn ? 'secondary' : 'outline'}>
                  {data.unavailable
                    ? '不可用'
                    : data.signedIn
                      ? '已登录'
                      : '未登录'}
                </Badge>
              ) : null}
            </div>
            <p className='text-xs text-muted-foreground'>
              {data?.email ||
                '登录后，Gemini AGY 通道会通过官方 agy 客户端执行推理。'}
            </p>
          </div>
          <div className='flex gap-2'>
            <Button
              type='button'
              variant='outline'
              size='sm'
              onClick={() => statusRefresh.mutate()}
              disabled={statusRefresh.isPending}
            >
              <RefreshCw className='size-4' />
              刷新状态
            </Button>
            {data?.signedIn ? (
              <Button
                type='button'
                variant='outline'
                size='sm'
                onClick={() => logout.mutate()}
                disabled={logout.isPending}
              >
                <LogOut className='size-4' />
                退出登录
              </Button>
            ) : (
              <Button
                type='button'
                size='sm'
                onClick={() => start.mutate()}
                disabled={
                  start.isPending || data?.login.active || !installReady
                }
              >
                <LogIn className='size-4' />
                开始登录
              </Button>
            )}
          </div>
        </div>
        {status.error ? (
          <p className='mt-3 text-xs text-destructive'>
            {status.error.message}
          </p>
        ) : null}
        {data?.runtime ? (
          <dl className='mt-3 grid grid-cols-2 gap-x-4 gap-y-1 text-xs text-muted-foreground sm:grid-cols-4'>
            <div className='flex items-center gap-1'>
              <dt>常驻会话</dt>
              <dd className='font-medium text-foreground'>
                {data.runtime.live}/{data.runtime.max_sessions}
              </dd>
            </div>
            <div className='flex items-center gap-1'>
              <dt>复用</dt>
              <dd className='font-medium text-foreground'>
                {data.runtime.counters.reused}
              </dd>
            </div>
            <div className='flex items-center gap-1'>
              <dt>回收</dt>
              <dd className='font-medium text-foreground'>
                {data.runtime.counters.expired + data.runtime.counters.evicted}
              </dd>
            </div>
            <div className='flex items-center gap-1'>
              <dt>历史重建</dt>
              <dd className='font-medium text-foreground'>
                {data.runtime.counters.historyMismatch}
              </dd>
            </div>
          </dl>
        ) : null}
      </section>

      {loginState?.active ? (
        <section className='space-y-3 rounded-lg border p-4'>
          <div>
            <h2 className='text-sm font-medium'>完成 Google 授权</h2>
            <p className='mt-1 text-xs text-muted-foreground'>
              打开授权页，登录后把授权码或完整回调地址粘贴到下方。
            </p>
          </div>
          {loginUrl ? (
            <a
              className='inline-flex items-center gap-1 text-xs text-primary underline underline-offset-2'
              href={loginUrl}
              target='_blank'
              rel='noreferrer'
            >
              打开 Google 授权页
              <ExternalLink className='size-3.5' />
            </a>
          ) : (
            <p className='text-xs text-muted-foreground'>正在等待授权地址…</p>
          )}
          <Input
            value={code}
            onChange={(event) => setCode(event.target.value)}
            placeholder='4/0... 或完整 callback URL'
            autoComplete='off'
            spellCheck={false}
          />
          <div className='flex gap-2'>
            <Button
              type='button'
              size='sm'
              onClick={() => complete.mutate()}
              disabled={complete.isPending || !code.trim()}
            >
              提交授权码
            </Button>
            <Button
              type='button'
              variant='outline'
              size='sm'
              onClick={() => cancel.mutate()}
              disabled={cancel.isPending}
            >
              取消登录
            </Button>
          </div>
        </section>
      ) : null}

      <RuntimeCard />

      <section className='space-y-3 rounded-lg border p-4'>
        <div className='flex flex-wrap items-start justify-between gap-3'>
          <div>
            <h2 className='text-sm font-medium'>额度与用量</h2>
            <p className='mt-1 text-xs text-muted-foreground'>
              仅在手动刷新时调用官方 agy 的只读 usage 命令。
            </p>
          </div>
          <Button
            type='button'
            size='sm'
            variant='outline'
            onClick={() => usageRefresh.mutate()}
            disabled={usageRefresh.isPending}
          >
            <Gauge className='size-4' />
            {usageRefresh.isPending ? '读取中…' : '刷新额度'}
          </Button>
        </div>
        <AgyUsageReadout usage={usage} />
      </section>

      <section className='rounded-lg border p-4'>
        <h2 className='text-sm font-medium'>可用 Gemini 模型</h2>
        {data?.models?.length ? (
          <div className='mt-2 flex flex-wrap gap-1.5'>
            {data.models.map((model) => (
              <Badge key={model} variant='outline' className='font-mono'>
                {model}
              </Badge>
            ))}
          </div>
        ) : (
          <p className='mt-2 text-xs text-muted-foreground'>暂无模型列表。</p>
        )}
      </section>
    </div>
  )
}
