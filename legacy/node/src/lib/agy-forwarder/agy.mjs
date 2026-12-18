import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { blocksBridgeMcp, chatArgs, mcpServerEntry } from './config.mjs'
import { LineReader, deferred, fail, isPlainObject, redactSecrets, sleep, writeLine } from './util.mjs'

const RESULT_STATUSES = new Set(['SUCCESS', 'ERROR', 'CANCELED', 'INTERRUPTED', 'INVALID', 'WAITING', 'RUNNING'])

const PERMISSION_MODES = new Set(['strict'])
// agy 1.5.x only recognizes these five native permission actions plus mcp().
// Tool aliases such as edit_file, view_file, or search_web are rejected as
// "unknown action", so listing them is noise. The coarse actions already cover
// filesystem, command, and URL work; tools outside this model (notably the
// native search_web) are caught by Session.isBridgeToolActivity instead.
const DEFAULT_DENIED_TOOLS = Object.freeze([
  'command(*)',
  'write_file(*)',
  'read_file(*)',
  'read_url(*)',
  'execute_url(*)',
])

const FORWARDER_ENV_KEYS = Object.freeze([
  'AGY_FORWARD_TOKEN',
  'AGY_BRIDGE_SOCKET',
  'AGY_BRIDGE_TOKEN',
  'AGY_BRIDGE_SESSION',
])

const SENSITIVE_ENV_PREFIXES = Object.freeze([
  'VM2API_',
  'KIN_',
  'PG',
  'POSTGRES',
  'REDIS_',
  'AWS_',
  'AZURE_',
  'GCP_',
  'GOOGLE_CLOUD_',
  'GCLOUD_',
  'CLOUDSDK_',
  'DOCKER_',
  'NPM_CONFIG_',
])

const SENSITIVE_ENV_NAMES = Object.freeze(['DATABASE_URL', 'DB_URL', 'SSH_AUTH_SOCK', 'GOOGLE_APPLICATION_CREDENTIALS'])

const SENSITIVE_ENV_PART = /(?:^|_)(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|PRIVATE_?KEY|CREDENTIALS?)(?:_|$)/i

/** Server name reserved for the forwarder bridge in mcp_config.json. */
export const BRIDGE_SERVER_NAME = 'vm2api'
const MCP_CONFIG_NAME = 'mcp_config.json'
const ANTIGRAVITY_DIR = 'antigravity-cli'
const MCP_DIR = 'mcp'
const PROCESS_IDENTITY_FILE = 'agy-process.json'
const RUNTIME_DIR_RE = /^a-(\d+)-[A-Za-z0-9_-]+$/

function readBootId() {
  try {
    return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null
  } catch {
    return null
  }
}

function readProcStat(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const end = stat.lastIndexOf(')')
    if (end < 0) return null
    const fields = stat
      .slice(end + 2)
      .trim()
      .split(/\s+/)
    const state = fields[0]
    const pgrp = Number(fields[2])
    const startTicks = Number(fields[19])
    if (!Number.isSafeInteger(pgrp) || !Number.isSafeInteger(startTicks)) return null
    return { state, pgrp, startTicks }
  } catch {
    return null
  }
}

function processGroupExists(pid) {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function processExists(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function ownerAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function victimStillOwned(victim) {
  const stat = readProcStat(victim.pid)
  if (stat) return stat.startTicks === victim.identity.start_ticks && stat.pgrp === victim.identity.pgrp
  // The leader may have exited during the grace period. If the PID is not
  // occupied by another process, a surviving group with this id is still ours.
  return !processExists(victim.pid) && processGroupExists(victim.pid)
}

/** Stores a PID-reuse-safe fingerprint beside the detached agy process group. */
export function recordAgyProcessIdentity(runtimeDir, pid) {
  const stat = readProcStat(pid)
  if (!stat) return false
  fs.writeFileSync(
    path.join(runtimeDir, PROCESS_IDENTITY_FILE),
    `${JSON.stringify({ pid, pgrp: stat.pgrp, start_ticks: stat.startTicks, boot_id: readBootId() })}\n`,
    { mode: 0o600 },
  )
  return true
}

function readAgyProcessIdentity(runtimeDir) {
  try {
    const raw = fs.readFileSync(path.join(runtimeDir, PROCESS_IDENTITY_FILE), 'utf8')
    if (raw.length > 1024) return null
    const value = JSON.parse(raw)
    if (!Number.isSafeInteger(value?.pid) || value.pid <= 0) return null
    if (!Number.isSafeInteger(value?.pgrp) || value.pgrp !== value.pid) return null
    if (!Number.isSafeInteger(value?.start_ticks) || value.start_ticks <= 0) return null
    if (value.boot_id != null && typeof value.boot_id !== 'string') return null
    return value
  } catch {
    return null
  }
}

/**
 * Cleans runtime directories owned by dead forwarder processes. A live owner
 * is never touched, so multiple VM2API instances may safely share a socket
 * directory during handover.
 */
export async function reapOrphanedAgySessions(socketDir, { logger = () => {}, graceMs = 500 } = {}) {
  let entries
  try {
    entries = fs.readdirSync(socketDir, { withFileTypes: true })
  } catch (error) {
    if (error?.code !== 'ENOENT') logger('cannot scan AGY runtime directories', error?.message)
    return { scanned: 0, killed: 0, removed: 0 }
  }

  const victims = []
  let scanned = 0
  let removed = 0
  for (const entry of entries) {
    const match = RUNTIME_DIR_RE.exec(entry.name)
    if (!match || !entry.isDirectory() || entry.isSymbolicLink()) continue
    const ownerPid = Number(match[1])
    if (!Number.isSafeInteger(ownerPid) || ownerPid === process.pid || ownerAlive(ownerPid)) continue
    scanned += 1
    const runtimeDir = path.join(socketDir, entry.name)
    const identity = readAgyProcessIdentity(runtimeDir)
    if (!identity) continue
    const bootId = readBootId()
    const sameBoot = !identity.boot_id || !bootId || identity.boot_id === bootId
    if (!sameBoot) {
      fs.rmSync(runtimeDir, { recursive: true, force: true })
      removed += 1
      continue
    }
    const stat = readProcStat(identity.pid)
    if (stat) {
      if (stat.startTicks === identity.start_ticks && stat.pgrp === identity.pgrp) {
        if (processGroupExists(identity.pid)) victims.push({ runtimeDir, pid: identity.pid, identity })
        else {
          fs.rmSync(runtimeDir, { recursive: true, force: true })
          removed += 1
        }
      } else {
        // The PID now belongs to another live process. Never signal a reused
        // PID; the stale directory is safe to remove, the process is not ours.
        fs.rmSync(runtimeDir, { recursive: true, force: true })
        removed += 1
      }
      continue
    }
    if (processExists(identity.pid)) {
      // The process exists but its identity could not be read (for example a
      // permission boundary). Failing closed is safer than guessing.
      fs.rmSync(runtimeDir, { recursive: true, force: true })
      removed += 1
      continue
    }
    // No process owns the PID. While any member of group P survives, Linux
    // cannot assign P to another process, so existing members are our orphan.
    if (processGroupExists(identity.pid)) victims.push({ runtimeDir, pid: identity.pid, identity })
    else {
      fs.rmSync(runtimeDir, { recursive: true, force: true })
      removed += 1
    }
  }

  for (const victim of victims) {
    try {
      process.kill(-victim.pid, 'SIGTERM')
    } catch (error) {
      if (error?.code !== 'ESRCH') logger('cannot terminate orphaned agy process group', error?.message)
    }
  }
  const deadline = Date.now() + Math.max(0, graceMs)
  while (Date.now() < deadline && victims.some((victim) => processGroupExists(victim.pid))) {
    await sleep(25)
  }
  const survivors = victims.filter((victim) => processGroupExists(victim.pid))
  for (const victim of survivors) {
    // Do not let a PID that was reused during the SIGTERM grace period turn
    // the escalation into a signal to an unrelated process group.
    if (!victimStillOwned(victim)) {
      logger('orphaned agy process identity changed before SIGKILL', String(victim.pid))
      continue
    }
    try {
      process.kill(-victim.pid, 'SIGKILL')
    } catch (error) {
      if (error?.code !== 'ESRCH') logger('cannot kill orphaned agy process group', error?.message)
    }
  }
  const killDeadline = Date.now() + 250
  while (Date.now() < killDeadline && victims.some((victim) => processGroupExists(victim.pid))) {
    await sleep(25)
  }

  let killed = 0
  for (const victim of victims) {
    if (processGroupExists(victim.pid)) {
      logger('orphaned agy process group survived cleanup', String(victim.pid))
      continue
    }
    killed += 1
    fs.rmSync(victim.runtimeDir, { recursive: true, force: true })
    removed += 1
  }
  return { scanned, killed, removed }
}

/**
 * The official agy child needs the caller's login and proxy environment, but
 * never the gateway bearer token or the private bridge credentials. Those are
 * supplied to the shim through its MCP server entry instead.
 */
export function childEnvironment(env = process.env) {
  const out = {}
  for (const [key, value] of Object.entries(env || {})) {
    if (SENSITIVE_ENV_NAMES.includes(key)) continue
    if (SENSITIVE_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) continue
    if (SENSITIVE_ENV_PART.test(key)) continue
    out[key] = value
  }
  for (const key of FORWARDER_ENV_KEYS) delete out[key]
  return out
}

/** Proxy variables for one selected panel proxy; no credentials are logged or returned. */
export function agyProxyEnvironment(proxyUrl, baseEnv = {}) {
  const raw = String(proxyUrl || '').trim()
  if (!raw) return {}
  const url = raw.replace(/^socks5:\/\//i, 'socks5h://')
  const existing = String(baseEnv.NO_PROXY || baseEnv.no_proxy || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
  for (const host of ['127.0.0.1', 'localhost', '::1']) {
    if (!existing.includes(host)) existing.push(host)
  }
  const noProxy = existing.join(',')
  return {
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    ALL_PROXY: url,
    http_proxy: url,
    https_proxy: url,
    all_proxy: url,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
  }
}

/** Build the agy child environment, applying the panel-selected proxy when configured. */
export function agyChildEnvironment(config, baseEnv = process.env) {
  const env = childEnvironment(baseEnv)
  const proxyId = String(config?.proxyId || '').trim()
  if (!proxyId) return env
  const proxyUrl = typeof config?.resolveProxyUrl === 'function' ? config.resolveProxyUrl(proxyId) : null
  if (!proxyUrl) {
    throw fail('agy_proxy_unavailable', `AGY proxy is unavailable: ${proxyId}`, { status: 502 })
  }
  return { ...env, ...agyProxyEnvironment(proxyUrl, env) }
}

/**
 * Builds the `--settings` document. Official agy 1.5.x rejects `mcpServers`
 * here, so MCP servers live in the session HOME's `mcp_config.json` instead.
 * Existing operator settings are preserved; `vm2api` is the only key this
 * module owns.
 */
export function bridgeToolDirectory(home) {
  return path.join(path.resolve(home), '.gemini', ANTIGRAVITY_DIR, MCP_DIR, BRIDGE_SERVER_NAME)
}

export function buildSettings(config, { sessionHome = baseHome() } = {}) {
  const operator = isPlainObject(config.settings) ? config.settings : {}
  const { mcpServers: _operatorServers, ...operatorRest } = operator
  const operatorPermissions = isPlainObject(operator.permissions) ? operator.permissions : {}
  const operatorDeny = Array.isArray(operatorPermissions.deny) ? operatorPermissions.deny.map(String) : []
  if (operatorDeny.some(blocksBridgeMcp)) {
    throw fail('invalid_config', 'AGY_SETTINGS_JSON.permissions.deny must not block the required MCP bridge', {
      status: 500,
    })
  }
  return {
    ...operatorRest,
    // Headless inference has no interactive approval path. Native tools must
    // never prompt, read outside the workspace, or execute their way around
    // the MCP bridge that carries downstream API tool calls.
    toolPermission: 'strict',
    allowNonWorkspaceAccess: false,
    useG1Credits: false,
    permissions: {
      ...operatorPermissions,
      // Keep the private MCP bridge usable while denying native tools. The
      // descriptor directory is visible to agy, but a native read is not a
      // prerequisite for call_mcp_tool in headless mode.
      allow: ['mcp(*)'],
      deny: [...new Set([...operatorDeny, ...DEFAULT_DENIED_TOOLS])],
    },
  }
}

/** Real HOME this forwarder process runs under. */
export function baseHome(env = process.env) {
  return path.resolve(String(env.HOME || '').trim() || os.homedir())
}

function readOperatorMcpServers(home) {
  const file = path.join(home, '.gemini', 'config', MCP_CONFIG_NAME)
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return {}
    throw fail('invalid_config', `cannot read ${file}: ${error.message}`, { status: 500 })
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw fail('invalid_config', `${file} must contain valid JSON: ${error.message}`, { status: 500 })
  }
  if (!isPlainObject(parsed)) {
    throw fail('invalid_config', `${file} must contain a JSON object`, { status: 500 })
  }
  if (parsed.mcpServers == null) return {}
  if (!isPlainObject(parsed.mcpServers)) {
    throw fail('invalid_config', `${file} mcpServers must be an object`, { status: 500 })
  }
  if (Object.hasOwn(parsed.mcpServers, BRIDGE_SERVER_NAME)) {
    throw fail('invalid_config', `${file} already defines the reserved MCP server name ${BRIDGE_SERVER_NAME}`, {
      status: 500,
    })
  }
  return parsed.mcpServers
}

/**
 * Builds the per-session `mcp_config.json` document read by official agy.
 * The bridge shim is always registered; operator servers are only carried over
 * when the operator opted in.
 */
export function buildMcpConfig(config, { socketPath, token, sessionKey, shimPath, nodePath, home }) {
  const operatorServers = config.allowOperatorMcp ? readOperatorMcpServers(home || baseHome()) : {}
  return {
    mcpServers: {
      ...operatorServers,
      [BRIDGE_SERVER_NAME]: mcpServerEntry({
        command: nodePath,
        args: [shimPath],
        env: {},
        socketPath,
        token,
        sessionKey,
      }),
    },
  }
}

function linkEntries(sourceDir, targetDir, skip, logger) {
  let entries
  try {
    entries = fs.readdirSync(sourceDir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  for (const entry of entries) {
    if (skip.has(entry.name)) continue
    try {
      fs.symlinkSync(path.join(sourceDir, entry.name), path.join(targetDir, entry.name))
    } catch (error) {
      if (error?.code !== 'EEXIST') logger?.('session home link failed', `${entry.name}: ${error?.message}`)
    }
  }
}

/**
 * Builds a per-session HOME that gives official agy its own `.gemini/config`
 * (so the bridge entry never touches the operator's global MCP config) while
 * symlinking everything else, including the login and installation state.
 */
export function prepareSessionHome({ runtimeDir, home, mcpConfig, logger }) {
  const base = path.resolve(home || baseHome())
  const sessionHome = path.join(runtimeDir, 'home')
  if (path.resolve(sessionHome) === base) {
    throw fail('invalid_config', 'AGY session HOME must differ from the operator HOME', { status: 500 })
  }
  if (`${path.resolve(sessionHome)}${path.sep}`.startsWith(`${path.join(base, '.gemini')}${path.sep}`)) {
    throw fail('invalid_config', 'AGY_SOCKET_DIR must not place the session HOME inside ~/.gemini', {
      status: 500,
    })
  }
  fs.mkdirSync(sessionHome, { recursive: true, mode: 0o700 })
  // Never link an ancestor of the session HOME into itself.
  const topLevelSkip = new Set(['.gemini'])
  try {
    for (const entry of fs.readdirSync(base)) {
      const candidate = path.join(base, entry)
      if (`${path.resolve(sessionHome)}${path.sep}`.startsWith(`${candidate}${path.sep}`)) topLevelSkip.add(entry)
    }
  } catch {}
  linkEntries(base, sessionHome, topLevelSkip, logger)

  const geminiDir = path.join(sessionHome, '.gemini')
  fs.mkdirSync(geminiDir, { recursive: true, mode: 0o700 })
  const baseGemini = path.join(base, '.gemini')
  linkEntries(baseGemini, geminiDir, new Set(['config', ANTIGRAVITY_DIR]), logger)

  // agy writes MCP tool descriptors beneath antigravity-cli/mcp. Keep that
  // subtree private to the session while sharing login, installation,
  // conversation and settings state through symlinks.
  const sessionAntigravity = path.join(geminiDir, ANTIGRAVITY_DIR)
  fs.mkdirSync(sessionAntigravity, { recursive: true, mode: 0o700 })
  linkEntries(path.join(baseGemini, ANTIGRAVITY_DIR), sessionAntigravity, new Set([MCP_DIR]), logger)
  fs.mkdirSync(path.join(sessionAntigravity, MCP_DIR), { recursive: true, mode: 0o700 })

  const configDir = path.join(geminiDir, 'config')
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 })
  linkEntries(path.join(baseGemini, 'config'), configDir, new Set([MCP_CONFIG_NAME]), logger)
  fs.writeFileSync(path.join(configDir, MCP_CONFIG_NAME), `${JSON.stringify(mcpConfig, null, 2)}\n`, {
    mode: 0o600,
  })
  return sessionHome
}

/**
 * One resident official `agy` process. A process serves one conversation at a
 * time; the session pool decides which one.
 */
export class AgyProcess {
  constructor({
    config,
    model,
    effort = null,
    sessionKey,
    runtimeDir,
    socketPath,
    token,
    shimPath,
    logger,
    conversationId = null,
    env = null,
  }) {
    this.config = config
    this.model = model
    this.effort = effort
    this.sessionKey = sessionKey
    this.runtimeDir = runtimeDir
    this.socketPath = socketPath
    this.token = token
    this.shimPath = shimPath
    this.logger = logger
    this.env = env == null ? null : { ...env }
    this.child = null
    this.dead = false
    this.init = null
    this.active = null
    this.stderr = []
    this.stderrBytes = 0
    this.settingsJson = null
    this.home = null
    this.readerEnded = false
    this.conversationId = typeof conversationId === 'string' && conversationId.trim() ? conversationId.trim() : null
    this.onConversationId = null
    this.onGone = null
    this.onNativeEvent = null
    this.onBeforeResult = null
    this.exitHandled = false
    this.exitInfo = null
    this.exitTimer = null
    this.exitDeferred = deferred()
    this.initError = null
    this.pendingResults = []
  }

  rememberConversationId(conversationId) {
    const id = typeof conversationId === 'string' ? conversationId.trim() : ''
    if (!id || this.conversationId === id) return
    this.conversationId = id
    this.onConversationId?.(id)
  }

  async spawn() {
    fs.mkdirSync(this.runtimeDir, { recursive: true })
    const base = this.config.home || baseHome()
    const mcpConfig = buildMcpConfig(this.config, {
      socketPath: this.socketPath,
      token: this.token,
      sessionKey: this.sessionKey,
      shimPath: this.shimPath,
      nodePath: process.execPath,
      home: base,
    })
    this.home = prepareSessionHome({
      runtimeDir: this.runtimeDir,
      home: base,
      mcpConfig,
      logger: this.logger,
    })
    const settings = buildSettings(this.config, { sessionHome: this.home })
    this.settingsJson = JSON.stringify(settings)

    const args = [
      ...chatArgs(this.config, this.model, this.effort, { conversationId: this.conversationId }),
      '--settings',
      this.settingsJson,
    ]

    const env = { ...agyChildEnvironment(this.config, this.env || process.env), HOME: this.home }
    if (!env.AGY_CLI_DISABLE_AUTO_UPDATE) env.AGY_CLI_DISABLE_AUTO_UPDATE = '1'
    const child = spawn(this.config.agyBin, args, {
      cwd: this.config.workdir,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })
    this.child = child

    const spawned = deferred()
    child.once('spawn', () => spawned.resolve())
    const onSpawnError = (error) => {
      this.dead = true
      spawned.reject(fail('agy_spawn_failed', `cannot start ${this.config.agyBin}: ${error.message}`))
    }
    child.once('error', onSpawnError)
    await spawned.promise
    child.off('error', onSpawnError)
    if (child.pid) {
      try {
        if (!recordAgyProcessIdentity(this.runtimeDir, child.pid)) {
          this.logger('cannot record agy process identity for orphan cleanup')
        }
      } catch (error) {
        this.logger('cannot record agy process identity for orphan cleanup', error?.message)
      }
    }

    child.stdout.on('data', (chunk) => this.onStdout(chunk))
    child.stdout.once('end', () => {
      this.readerEnded = true
      this.reader?.end()
    })
    child.stderr.on('data', (chunk) => this.onStderr(chunk))
    child.stdin.on('error', (error) => {
      this.failActive(fail('agy_stdin_closed', `agy stdin failed: ${error.message}`))
    })
    child.stdout.on('error', (error) => {
      this.failActive(fail('agy_stdout_failed', `agy stdout failed: ${error.message}`))
    })
    child.stderr.on('error', (error) => {
      this.logger('agy stderr stream failed', error?.message)
    })
    child.on('error', (error) => {
      this.failActive(fail('agy_process_error', `agy process failed: ${error.message}`))
    })
    // `exit` can fire before the last stdout chunk is delivered. Wait for
    // `close`, which means stdio drained, so a final result frame is parsed
    // before an immediate process exit is treated as a failed turn.
    child.once('exit', (code, signal) => {
      this.exitInfo = { code, signal }
      this.exitTimer = setTimeout(() => this.finishExit(), 250)
      this.exitTimer.unref?.()
    })
    child.once('close', (code, signal) => this.finishExit(code, signal))
    return this
  }

  finishExit(code = this.exitInfo?.code ?? null, signal = this.exitInfo?.signal ?? null) {
    if (this.exitHandled) return
    // A buffered final line can still be pending when the child exits
    // abruptly; flush it before the exit is treated as a failed turn.
    if (this.reader && !this.readerEnded) {
      this.readerEnded = true
      try {
        this.reader.end()
      } catch {}
    }
    this.exitHandled = true
    this.exitDeferred.resolve()
    if (this.exitTimer) {
      clearTimeout(this.exitTimer)
      this.exitTimer = null
    }
    this.onExit(code, signal)
  }

  get alive() {
    return !this.dead && this.child != null && this.child.exitCode == null && this.child.signalCode == null
  }

  onStderr(chunk) {
    let text = redactSecrets(chunk.toString('utf8'))
    if (Buffer.byteLength(text, 'utf8') > this.config.maxStderrBytes) {
      text = text.slice(-this.config.maxStderrBytes)
    }
    this.stderr.push(text)
    this.stderrBytes += Buffer.byteLength(text, 'utf8')
    while (this.stderrBytes > this.config.maxStderrBytes && this.stderr.length > 0) {
      this.stderrBytes -= Buffer.byteLength(this.stderr[0], 'utf8')
      this.stderr.shift()
    }
    if (this.config.logRaw) this.logger('agy stderr', text.trim())
  }

  stderrTail(limit = 4_000) {
    return redactSecrets(this.stderr.join('')).slice(-limit)
  }

  onStdout(chunk) {
    if (!this.reader) {
      this.reader = new LineReader({
        maxLineBytes: this.config.maxLineBytes,
        onLine: (line) => this.onLine(line),
        onOversize: () => this.failActive(fail('agy_line_too_large', 'agy emitted an oversized JSON line')),
      })
    }
    this.reader.feed(chunk)
  }

  onLine(line) {
    if (this.config.logRaw) this.logger('agy stdout', redactSecrets(line).slice(0, 2_000))
    let event
    try {
      event = JSON.parse(line)
    } catch {
      this.failActive(fail('agy_invalid_json', 'agy emitted a malformed JSON frame'))
      return
    }
    if (!isPlainObject(event) || typeof event.event !== 'string') {
      this.failActive(fail('agy_invalid_json', 'agy frame has no event name'))
      return
    }
    const kind = event.event
    const turn = this.active
    if (kind === 'init') {
      this.applyInit(event.init, event.conversation_id)
      if (!turn || turn.finished) return
      turn.touch()
      this.notifyInit(turn)
      return
    }
    if (!turn) {
      // agy can emit a terminal result before the first prompt, for example
      // when it cannot authenticate at startup. Keep it for the first turn
      // instead of dropping it and misreporting the later exit.
      if (kind === 'result') this.bufferResult(event.result)
      return
    }
    turn.touch()
    if (turn.finished) return

    if (kind === 'step_update') {
      const step = event.step_update
      if (!isPlainObject(step) || typeof step.step_type !== 'string') {
        this.failActive(fail('agy_invalid_output', 'step_update is malformed'))
        return
      }
      this.onStep(turn, step)
      return
    }
    if (kind === 'result') {
      this.onResult(turn, event.result, event.conversation_id)
      return
    }
    if (
      kind.startsWith('permission_request') ||
      kind.startsWith('control_') ||
      kind.startsWith('tool') ||
      kind.startsWith('subagent')
    ) {
      this.onNative(kind, event[kind] ?? event)
      return
    }
    turn.onNotice?.({ kind, event })
  }

  applyInit(init, conversationId = '') {
    this.init = isPlainObject(init) ? init : {}
    const id = typeof conversationId === 'string' ? conversationId.trim() : ''
    if (id) this.init.conversation_id = id
    this.rememberConversationId(id)
    const mode = this.init.permission_mode
    if (mode != null && !PERMISSION_MODES.has(mode) && !this.initError) {
      this.initError = fail(
        'agy_permission_mode',
        `agy started with permission_mode=${mode}; the bridge requires strict`,
      )
      this.failActive(this.initError)
      this.kill().catch(() => {})
    }
  }

  notifyInit(turn) {
    if (!turn || turn.finished) return
    const conversationId = typeof this.init?.conversation_id === 'string' ? this.init.conversation_id.trim() : ''
    if (turn.initNotified && (!conversationId || turn.initConversationId === conversationId)) return
    turn.initNotified = true
    turn.initConversationId = conversationId
    turn.onInit?.(this.init)
  }

  bufferResult(result) {
    if (!isPlainObject(result) || !RESULT_STATUSES.has(result.status)) return
    if (result.status === 'WAITING' || result.status === 'RUNNING') return
    this.pendingResults.push(result)
    if (this.pendingResults.length > 8) this.pendingResults.shift()
  }

  onStep(turn, step) {
    const type = step.step_type.toLowerCase()
    const native =
      type.startsWith('tool') ||
      type.startsWith('subagent') ||
      type.startsWith('permission_request') ||
      Boolean(step.tool_name || step.tool_info || step.subagent_info)
    if (native) {
      this.onNative(type, step)
      return
    }
    if (type !== 'agent_response') {
      turn.onNotice?.({ kind: 'step_update', step })
      return
    }
    if (typeof step.text_delta !== 'string') {
      if (step.state === 'DONE') return
      this.failActive(fail('agy_invalid_output', 'agent_response step has no text_delta'))
      return
    }
    if (step.state != null && step.state !== 'ACTIVE' && step.state !== 'DONE') {
      this.failActive(fail('agy_invalid_output', `unexpected agent_response state ${step.state}`))
      return
    }
    if (step.text_delta) turn.onDelta(step.text_delta)
  }

  onNative(kind, payload) {
    this.onNativeEvent?.({ kind, payload })
  }

  onResult(turn, result, conversationId = '') {
    if (turn.finished) return
    if (!isPlainObject(result)) {
      this.failActive(fail('agy_invalid_output', 'result frame is malformed'))
      return
    }
    const status = result.status
    if (!RESULT_STATUSES.has(status)) {
      this.failActive(fail('agy_invalid_output', `unknown result status ${String(status)}`))
      return
    }
    if (status === 'WAITING' || status === 'RUNNING') {
      turn.onNotice?.({ kind: 'result_pending', status })
      return
    }
    const resultConversationId =
      typeof result.conversation_id === 'string'
        ? result.conversation_id.trim()
        : typeof conversationId === 'string'
          ? conversationId.trim()
          : ''
    if (resultConversationId) {
      this.init = { ...(this.init || {}), conversation_id: resultConversationId }
      this.rememberConversationId(resultConversationId)
      this.notifyInit(turn)
    }
    if (this.onBeforeResult?.() === true) {
      this.failActive(
        fail('agy_tool_result_missing', 'agy finished while an MCP tool call was still awaiting a downstream result'),
      )
      return
    }
    const deniedCount = Array.isArray(result.denied_actions)
      ? result.denied_actions.length
      : result.denied_actions
        ? 1
        : 0
    if (deniedCount > 0) {
      this.failActive(
        fail('agy_tool_denied', 'agy denied a tool action; the bridge is not handling native tools', {
          details: { denied: deniedCount },
        }),
      )
      return
    }
    if (status === 'SUCCESS' && typeof result.error === 'string' && result.error.trim()) {
      this.failActive(fail('agy_invalid_output', 'agy reported SUCCESS together with an error'))
      return
    }
    turn.finish({
      status,
      error: typeof result.error === 'string' ? redactSecrets(result.error).slice(0, 4_000) : null,
      usage: result.usage ?? null,
      raw: result,
    })
  }

  onExit(code, signal) {
    this.dead = true
    const tail = this.stderrTail()
    if (tail) this.logger('agy exited', { code, signal, stderr: tail })
    const turn = this.active
    if (turn && !turn.finished) {
      turn.fail(fail('agy_exited', `agy exited before finishing the turn (code=${code} signal=${signal})`))
    }
    this.onGone?.({ code, signal, stderr: tail })
  }

  failActive(error) {
    const turn = this.active
    if (!turn || turn.finished) return
    turn.fail(error)
  }

  /**
   * Starts one turn. Resolves with `{ status, error, usage }` after the result
   * frame; rejects on protocol errors, timeouts, cancellation or exit.
   */
  async startTurn(prompt, { onDelta = () => {}, onNotice = () => {}, onInit, onPromptAccepted } = {}) {
    if (this.active) throw fail('agy_busy', 'a turn is already running', { status: 409 })
    if (this.initError) throw this.initError
    if (!this.alive && !this.exitHandled) {
      // The child may have exited while its final frame was still draining.
      await Promise.race([this.exitDeferred.promise, sleep(250)])
    }
    if (!this.alive && this.pendingResults.length === 0) throw fail('agy_not_running', 'agy process is not running')

    const done = deferred()
    let timer = null
    let firstByteTimer = null
    let turnTimer = null
    let sawOutput = false
    const clear = () => {
      clearTimeout(timer)
      clearTimeout(firstByteTimer)
      clearTimeout(turnTimer)
      timer = null
      firstByteTimer = null
      turnTimer = null
    }
    const finish = (value) => {
      if (turn.finished) return
      turn.finished = true
      clear()
      this.active = null
      done.resolve(value)
    }
    const failTurn = (error) => {
      if (turn.finished) return
      turn.finished = true
      clear()
      this.active = null
      this.kill().catch(() => {})
      done.reject(error)
    }
    const touch = () => {
      if (!sawOutput) {
        sawOutput = true
        clearTimeout(firstByteTimer)
      }
      clearTimeout(timer)
      timer = setTimeout(
        () => failTurn(fail('agy_idle_timeout', 'agy produced no output before the idle timeout', { status: 504 })),
        this.config.idleTimeoutMs,
      )
      timer.unref?.()
    }
    const turn = {
      finished: false,
      initNotified: false,
      initConversationId: '',
      touch,
      finish,
      fail: failTurn,
      onDelta,
      onNotice,
      onInit,
    }
    this.active = turn
    // agy emits init before the first prompt is written. Replay the cached
    // frame to this turn so its conversation id reaches the usage log.
    this.notifyInit(turn)

    turnTimer = setTimeout(
      () => failTurn(fail('agy_turn_timeout', 'agy did not finish the turn before the total timeout', { status: 504 })),
      this.config.turnTimeoutMs,
    )
    turnTimer.unref?.()

    firstByteTimer = setTimeout(
      () =>
        failTurn(fail('agy_first_byte_timeout', 'agy did not answer before the first-byte timeout', { status: 504 })),
      this.config.firstByteTimeoutMs,
    )
    firstByteTimer.unref?.()

    // A result that arrived before this turn (for example an authentication
    // failure at startup) is the answer to this turn.
    for (const result of this.pendingResults.splice(0)) this.onResult(turn, result)
    if (!turn.finished) {
      try {
        await writeLine(this.child.stdin, { event: 'user', message: { content: prompt } })
        onPromptAccepted?.()
      } catch (error) {
        failTurn(fail('agy_stdin_closed', `cannot write to agy: ${error.message}`))
      }
    }
    return done.promise
  }

  async cancel(reason = 'cancelled') {
    const turn = this.active
    if (turn && !turn.finished) turn.fail(fail('cancelled', reason, { status: 499 }))
    await this.kill()
  }

  async kill() {
    const child = this.child
    this.dead = true
    // A child killed by a signal reports exitCode=null and signalCode set;
    // waiting for another 'exit' event would then hang until the fallback timer.
    if (!child || child.exitCode != null || child.signalCode != null) return
    try {
      if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGTERM')
      else child.kill('SIGTERM')
    } catch {}
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL')
          else child.kill('SIGKILL')
        } catch {}
        resolve()
      }, 2_000)
      timer.unref?.()
      child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  cleanupFiles() {
    try {
      fs.rmSync(this.runtimeDir, { recursive: true, force: true })
    } catch {}
  }
}
