import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'

export const AGY_MANIFEST_URL =
  'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json'

const MANIFEST_HOST = 'antigravity-cli-auto-updater-974169037036.us-central1.run.app'
const ARCHIVE_HOST = 'storage.googleapis.com'
const ARCHIVE_PREFIX = '/antigravity-public/antigravity-cli/'
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9._-]+)?$/
const SHA512_RE = /^[a-f0-9]{128}$/
const MAX_MANIFEST_BYTES = 64 * 1024
const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024
const MAX_EXTRACTED_BYTES = 512 * 1024 * 1024
const DOWNLOAD_ATTEMPTS = 3
const RETRY_DELAYS_MS = [500, 1_500]
const LOCK_STALE_MS = 30 * 60_000
const STATUS_VERSION_CACHE_MS = 30_000

function installerError(code, message, status = 502, details = undefined) {
  const error = new Error(message)
  error.code = code
  error.status = status
  if (details !== undefined) error.details = details
  return error
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function nowIso() {
  return new Date().toISOString()
}

function isRegularFile(file) {
  try {
    return fs.lstatSync(file).isFile()
  } catch {
    return false
  }
}

function isDirectory(file) {
  try {
    return fs.lstatSync(file).isDirectory()
  } catch {
    return false
  }
}

function isWithin(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

export function agyHome(env = process.env) {
  return path.resolve(String(env.AGY_HOME || env.HOME || '').trim() || os.homedir())
}

export function managedAgyRoot(env = process.env) {
  const configured = String(env.AGY_INSTALL_ROOT || '').trim()
  return configured ? path.resolve(configured) : path.join(agyHome(env), '.local', 'share', 'agy-official')
}

function installedVersions(root) {
  let entries
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .filter((entry) => entry.isDirectory() && VERSION_RE.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
}

export function resolveManagedAgyBinary(env = process.env) {
  const explicit = String(env.AGY_BIN || '').trim()
  if (explicit) return explicit
  const root = managedAgyRoot(env)
  for (const version of installedVersions(root)) {
    const candidate = path.join(root, version, 'antigravity')
    if (isRegularFile(candidate)) return candidate
  }
  return 'agy'
}

function resolvePathBinary(command, env = process.env) {
  const value = String(command || '').trim()
  if (!value || value.includes('/') || value.includes('\\')) {
    return isRegularFile(value) ? path.resolve(value) : null
  }
  for (const directory of String(env.PATH || '').split(path.delimiter)) {
    if (!directory) continue
    const candidate = path.join(directory, value)
    if (isRegularFile(candidate)) return candidate
  }
  return null
}

function activeBinary(env, root) {
  const explicit = String(env.AGY_BIN || '').trim()
  if (explicit) {
    const resolved = resolvePathBinary(explicit, env)
    return {
      binary: resolved || explicit,
      source: 'configured',
      exists: Boolean(resolved),
    }
  }
  const managed = resolveManagedAgyBinary(env)
  if (isRegularFile(managed)) return { binary: managed, source: 'managed', exists: true }
  const pathBinary = resolvePathBinary('agy', env)
  if (pathBinary) return { binary: pathBinary, source: 'path', exists: true }
  return { binary: null, source: 'missing', exists: false }
}

function versionFromBinaryPath(binary) {
  if (!binary || path.basename(binary) !== 'antigravity') return null
  const value = path.basename(path.dirname(binary))
  return VERSION_RE.test(value) ? value : null
}

function sanitizeText(text) {
  return String(text || '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .trim()
}

async function readBinaryVersion(binary, env, timeoutMs = 15_000) {
  if (!binary || !isRegularFile(binary)) return null
  const child = spawn(binary, ['--version'], {
    cwd: os.tmpdir(),
    env: {
      PATH: env.PATH || '/usr/bin:/bin',
      HOME: agyHome(env),
      TMPDIR: env.TMPDIR || os.tmpdir(),
      LANG: env.LANG || 'C.UTF-8',
      LC_ALL: env.LC_ALL || 'C.UTF-8',
      AGY_CLI_DISABLE_AUTO_UPDATE: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  let settled = false
  const collect = (chunk) => {
    if (output.length < 64 * 1024) output += chunk.toString('utf8')
  }
  child.stdout.on('data', collect)
  child.stderr.on('data', collect)
  return await new Promise((resolve) => {
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM')
      } catch {}
      finish(null)
    }, timeoutMs)
    timer.unref?.()
    child.once('error', () => finish(null))
    child.once('close', (code) => {
      if (code !== 0) return finish(null)
      const first = sanitizeText(output).split(/\r?\n/, 1)[0]
      finish(first && first.length <= 128 ? first : null)
    })
  })
}

function validateManifestUrl(raw) {
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    throw installerError('agy_manifest_invalid', 'official AGY manifest URL is invalid')
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== MANIFEST_HOST ||
    parsed.username ||
    parsed.password ||
    parsed.port ||
    parsed.search ||
    parsed.hash
  ) {
    throw installerError('agy_manifest_untrusted', 'official AGY manifest URL is not trusted')
  }
  return parsed.toString()
}

function validateManifest(data, { allowInsecureTestUrls = false } = {}) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw installerError('agy_manifest_invalid', 'official AGY manifest is not a JSON object')
  }
  const version = data.version
  const sha512 = data.sha512
  if (typeof version !== 'string' || !VERSION_RE.test(version)) {
    throw installerError('agy_manifest_invalid', 'official AGY manifest has an invalid version')
  }
  if (typeof sha512 !== 'string' || !SHA512_RE.test(sha512)) {
    throw installerError('agy_manifest_invalid', 'official AGY manifest has an invalid SHA-512')
  }
  let archive
  try {
    archive = new URL(data.url)
  } catch {
    throw installerError('agy_manifest_invalid', 'official AGY manifest has an invalid archive URL')
  }
  const trustedArchive =
    allowInsecureTestUrls &&
    (archive.protocol === 'http:' || archive.protocol === 'https:') &&
    ['127.0.0.1', 'localhost', '::1'].includes(archive.hostname)
  if (
    !trustedArchive &&
    (archive.protocol !== 'https:' ||
      archive.hostname !== ARCHIVE_HOST ||
      archive.username ||
      archive.password ||
      archive.port ||
      archive.search ||
      archive.hash ||
      !archive.pathname.startsWith(ARCHIVE_PREFIX) ||
      !archive.pathname.endsWith('/cli_linux_x64.tar.gz') ||
      archive.pathname.split('/').includes('..'))
  ) {
    throw installerError('agy_archive_untrusted', 'official AGY manifest points to an untrusted archive URL')
  }
  return { version, sha512, url: archive.toString() }
}

async function fetchImplFor({ fetchImpl, proxyUrl, env }) {
  if (typeof fetchImpl === 'function') return fetchImpl
  const proxy = String(proxyUrl || '').trim()
  if (!proxy) return globalThis.fetch
  const [{ default: nodeFetch }, { createProxyAgent }] = await Promise.all([
    import('node-fetch'),
    import('../vm/proxy-agent.mjs'),
  ])
  const agent = createProxyAgent(proxy)
  return (url, options = {}) => nodeFetch(url, { ...options, agent })
}

async function* bodyChunks(body) {
  if (!body) return
  if (typeof body.getReader === 'function') {
    const reader = body.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return
        yield Buffer.from(value)
      }
    } finally {
      reader.releaseLock?.()
    }
  }
  if (typeof body[Symbol.asyncIterator] === 'function') {
    for await (const chunk of body) yield Buffer.from(chunk)
    return
  }
  throw installerError('agy_download_invalid', 'download response has no readable body')
}

async function fetchWithTimeout(fetchImpl, url, { timeoutMs, headers = {} }) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  try {
    return await fetchImpl(url, {
      method: 'GET',
      headers,
      redirect: 'follow',
      signal: controller.signal,
    })
  } finally {
    clearTimeout(timer)
  }
}

function retryableStatus(status) {
  return [408, 425, 429, 500, 502, 503, 504].includes(status)
}

async function withRetries(task) {
  let lastError
  for (let attempt = 0; attempt < DOWNLOAD_ATTEMPTS; attempt += 1) {
    try {
      return await task(attempt)
    } catch (error) {
      lastError = error
      const retryable =
        error?.retryable === true ||
        error?.name === 'AbortError' ||
        error?.code === 'ECONNRESET' ||
        error?.code === 'ETIMEDOUT' ||
        error?.code === 'EAI_AGAIN'
      if (!retryable || attempt + 1 >= DOWNLOAD_ATTEMPTS) throw error
      await sleep(RETRY_DELAYS_MS[attempt] || RETRY_DELAYS_MS.at(-1))
    }
  }
  throw lastError
}

async function resolveManifest({ fetchImpl, url, userAgent, allowInsecureTestUrls = false }) {
  return await withRetries(async () => {
    let response
    try {
      response = await fetchWithTimeout(fetchImpl, url, {
        timeoutMs: 30_000,
        headers: { 'user-agent': userAgent, accept: 'application/json' },
      })
    } catch (error) {
      error.retryable = true
      throw error
    }
    if (!response.ok) {
      const error = installerError(
        'agy_manifest_http_error',
        `official AGY manifest returned HTTP ${response.status}`,
        502,
        { status: response.status },
      )
      error.retryable = retryableStatus(response.status)
      throw error
    }
    const chunks = []
    let size = 0
    try {
      for await (const chunk of bodyChunks(response.body)) {
        size += chunk.length
        if (size > MAX_MANIFEST_BYTES) {
          throw installerError('agy_manifest_too_large', 'official AGY manifest is too large')
        }
        chunks.push(chunk)
      }
    } catch (error) {
      if (!error.code) error.retryable = true
      throw error
    }
    let data
    try {
      data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      throw installerError('agy_manifest_invalid', 'official AGY manifest is not valid JSON')
    }
    return validateManifest(data, { allowInsecureTestUrls })
  })
}

async function downloadArchive({ fetchImpl, manifest, destination, userAgent }) {
  return await withRetries(async () => {
    try {
      await fsp.unlink(destination)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    let response
    try {
      response = await fetchWithTimeout(fetchImpl, manifest.url, {
        timeoutMs: 120_000,
        headers: { 'user-agent': userAgent, accept: 'application/gzip, application/octet-stream' },
      })
    } catch (error) {
      error.retryable = true
      throw error
    }
    if (!response.ok) {
      const error = installerError(
        'agy_download_http_error',
        `official AGY archive returned HTTP ${response.status}`,
        502,
        { status: response.status },
      )
      error.retryable = retryableStatus(response.status)
      throw error
    }

    const hash = crypto.createHash('sha512')
    let size = 0
    const output = await fsp.open(destination, 'wx', 0o600)
    try {
      try {
        for await (const chunk of bodyChunks(response.body)) {
          size += chunk.length
          if (size > MAX_ARCHIVE_BYTES) {
            throw installerError('agy_download_too_large', 'official AGY archive exceeds the size limit')
          }
          hash.update(chunk)
          await output.write(chunk)
        }
      } catch (error) {
        if (!error.code) error.retryable = true
        throw error
      }
    } finally {
      await output.close().catch(() => {})
    }
    if (!size) throw installerError('agy_download_invalid', 'official AGY archive is empty')
    const digest = hash.digest('hex')
    if (digest !== manifest.sha512) {
      throw installerError(
        'agy_download_checksum_mismatch',
        'official AGY archive SHA-512 does not match the manifest',
        502,
        {
          expected: manifest.sha512,
          actual: digest,
        },
      )
    }
    return { size, sha512: digest }
  })
}

function parseTarNumber(block, offset, length, label) {
  const raw = block
    .subarray(offset, offset + length)
    .toString('ascii')
    .replace(/\0.*$/, '')
    .trim()
  if (!raw || !/^[0-7]+$/.test(raw)) {
    throw installerError('agy_archive_invalid', `AGY archive has an invalid ${label}`)
  }
  const value = Number.parseInt(raw, 8)
  if (!Number.isSafeInteger(value) || value < 0) {
    throw installerError('agy_archive_invalid', `AGY archive has an invalid ${label}`)
  }
  return value
}

function verifyTarHeader(block) {
  const stored = parseTarNumber(block, 148, 8, 'header checksum')
  const copy = Buffer.from(block)
  copy.fill(0x20, 148, 156)
  let total = 0
  for (const byte of copy) total += byte
  if (stored !== total) {
    throw installerError('agy_archive_invalid', 'AGY archive tar header checksum mismatch')
  }
}

async function extractSingleAgy(tarPath, outputPath) {
  const handle = await fsp.open(tarPath, 'r')
  const output = await fsp.open(outputPath, 'wx', 0o700)
  try {
    const header = Buffer.alloc(512)
    const read = await handle.read(header, 0, 512, 0)
    if (read.bytesRead !== 512 || header.every((byte) => byte === 0)) {
      throw installerError('agy_archive_invalid', 'AGY archive is empty')
    }
    verifyTarHeader(header)
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '')
    const type = header[156]
    if (prefix || name !== 'antigravity' || (type !== 0 && type !== 0x30)) {
      throw installerError('agy_archive_invalid', 'AGY archive must contain only a regular antigravity file')
    }
    const size = parseTarNumber(header, 124, 12, 'member size')
    if (!size || size > MAX_EXTRACTED_BYTES) {
      throw installerError('agy_archive_invalid', 'AGY archive member size is invalid')
    }
    let remaining = size
    let offset = 512
    while (remaining > 0) {
      const length = Math.min(1024 * 1024, remaining)
      const chunk = Buffer.allocUnsafe(length)
      const part = await handle.read(chunk, 0, length, offset)
      if (part.bytesRead !== length) {
        throw installerError('agy_archive_invalid', 'AGY archive is truncated')
      }
      await output.write(chunk, 0, length)
      offset += length
      remaining -= length
    }
    const nextOffset = 512 + Math.ceil(size / 512) * 512
    const next = Buffer.alloc(512)
    const nextRead = await handle.read(next, 0, 512, nextOffset)
    if (nextRead.bytesRead > 0 && !next.every((byte) => byte === 0)) {
      throw installerError('agy_archive_invalid', 'AGY archive contains unexpected additional entries')
    }
  } finally {
    await output.close().catch(() => {})
    await handle.close().catch(() => {})
  }
}

class ByteLimit extends Transform {
  constructor(limit) {
    super()
    this.limit = limit
    this.total = 0
  }

  _transform(chunk, _encoding, callback) {
    this.total += chunk.length
    if (this.total > this.limit) {
      callback(installerError('agy_archive_too_large', 'decompressed AGY archive exceeds the size limit'))
      return
    }
    callback(null, chunk)
  }
}

async function extractArchive(archivePath, outputPath, tarPath) {
  await pipeline(
    fs.createReadStream(archivePath),
    createGunzip(),
    new ByteLimit(MAX_EXTRACTED_BYTES),
    fs.createWriteStream(tarPath, { flags: 'wx', mode: 0o600 }),
  )
  await extractSingleAgy(tarPath, outputPath)
}

async function pathExists(target) {
  try {
    await fsp.lstat(target)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

export class AgyInstallManager {
  constructor({
    env = process.env,
    fetchImpl = null,
    manifestUrl = AGY_MANIFEST_URL,
    allowInsecureTestUrls = false,
    proxyUrl = null,
    getProxyUrl = null,
    logger = () => {},
    onInstalled = null,
  } = {}) {
    this.env = env
    this.fetchImpl = fetchImpl
    this.manifestUrl = allowInsecureTestUrls ? manifestUrl : validateManifestUrl(manifestUrl)
    this.allowInsecureTestUrls = allowInsecureTestUrls
    this.proxyUrl =
      proxyUrl ?? env.AGY_INSTALL_PROXY ?? env.HTTPS_PROXY ?? env.https_proxy ?? env.ALL_PROXY ?? env.all_proxy ?? ''
    this.getProxyUrl = typeof getProxyUrl === 'function' ? getProxyUrl : null
    this.logger = logger
    this.onInstalled = onInstalled
    this.root = managedAgyRoot(env)
    this.job = null
    this.running = null
    this.versionCache = null
  }

  get supported() {
    return process.platform === 'linux' && process.arch === 'x64'
  }

  async status({ refresh = false } = {}) {
    const current = activeBinary(this.env, this.root)
    let binaryVersion = null
    const cached = this.versionCache
    if (
      current.binary &&
      (!cached || refresh || cached.binary !== current.binary || Date.now() - cached.at >= STATUS_VERSION_CACHE_MS)
    ) {
      binaryVersion = await readBinaryVersion(current.binary, this.env)
      this.versionCache = { at: Date.now(), binary: current.binary, value: binaryVersion }
    } else if (!binaryVersion && cached?.binary === current.binary) {
      binaryVersion = cached.value
    }
    binaryVersion ||= versionFromBinaryPath(current.binary)
    return {
      supported: this.supported,
      installed: current.exists,
      version: binaryVersion,
      binary: current.binary,
      source: current.source,
      root: this.root,
      platform: `${process.platform}-${process.arch}`,
      installing: Boolean(this.running),
      job: this.job ? { ...this.job } : null,
    }
  }

  startInstall() {
    if (this.running) return { ...this.job }
    if (!this.supported) {
      throw installerError(
        'agy_install_unsupported',
        `the official AGY installer supports linux-x64 only (current ${process.platform}-${process.arch})`,
        409,
      )
    }
    const job = {
      id: crypto.randomUUID(),
      state: 'running',
      started_at: nowIso(),
      finished_at: null,
      version: null,
      error: null,
    }
    this.job = job
    this.running = this.install()
      .then(async (result) => {
        let activationError = null
        if (result.activate && typeof this.onInstalled === 'function') {
          try {
            await this.onInstalled(result)
          } catch (error) {
            activationError = error?.message || String(error)
            this.logger('AGY installed but activation failed', activationError)
          }
        }
        Object.assign(job, {
          state: 'succeeded',
          finished_at: nowIso(),
          version: result.version,
          binary: result.binary,
          changed: result.changed,
          activation_error: activationError,
        })
        this.versionCache = null
        return result
      })
      .catch((error) => {
        Object.assign(job, {
          state: 'failed',
          finished_at: nowIso(),
          error: {
            code: error?.code || 'agy_install_failed',
            message: error?.message || String(error),
          },
        })
        throw error
      })
      .finally(() => {
        this.running = null
      })
    this.running.catch(() => {})
    return { ...job }
  }

  async awaitInstall() {
    if (!this.running) return null
    return await this.running
  }

  async install() {
    if (!this.supported) {
      throw installerError('agy_install_unsupported', 'official AGY installation requires linux-x64', 409)
    }
    await fsp.mkdir(this.root, { recursive: true, mode: 0o700 })
    const lock = await this.acquireLock()
    try {
      const proxyUrl = this.getProxyUrl?.() || this.proxyUrl
      const fetchImpl = await fetchImplFor({ fetchImpl: this.fetchImpl, proxyUrl, env: this.env })
      const manifest = await resolveManifest({
        fetchImpl,
        url: this.manifestUrl,
        userAgent: 'vm2api-agy-installer/1.0',
        allowInsecureTestUrls: this.allowInsecureTestUrls,
      })
      const targetDir = path.join(this.root, manifest.version)
      const targetBinary = path.join(targetDir, 'antigravity')
      if (isRegularFile(targetBinary)) {
        const binaryVersion = await readBinaryVersion(targetBinary, this.env)
        return {
          version: manifest.version,
          binary: targetBinary,
          binary_version: binaryVersion,
          changed: false,
          activate: this.shouldActivate(targetBinary),
        }
      }

      const workspace = await fsp.mkdtemp(path.join(this.root, '.install-'))
      const archivePath = path.join(workspace, 'cli_linux_x64.tar.gz')
      const tarPath = path.join(workspace, 'cli_linux_x64.tar')
      const packageDir = path.join(workspace, 'package')
      const stagedBinary = path.join(packageDir, 'antigravity')
      try {
        await fsp.mkdir(packageDir, { mode: 0o700 })
        const archive = await downloadArchive({
          fetchImpl,
          manifest,
          destination: archivePath,
          userAgent: 'vm2api-agy-installer/1.0',
        })
        await extractArchive(archivePath, stagedBinary, tarPath)
        await fsp.chmod(stagedBinary, 0o755)
        const binaryVersion = await readBinaryVersion(stagedBinary, this.env)
        if (!binaryVersion) {
          throw installerError('agy_install_verify_failed', 'installed AGY binary did not answer --version', 502)
        }
        if (await pathExists(targetDir)) {
          const quarantine = path.join(this.root, `.broken-${Date.now()}-${manifest.version}`)
          await fsp.rename(targetDir, quarantine)
        }
        await fsp.rename(packageDir, targetDir)
        await fsp.chmod(targetDir, 0o700)
        await fsp.chmod(targetBinary, 0o755)
        return {
          version: manifest.version,
          binary: targetBinary,
          binary_version: binaryVersion,
          archive_sha512: archive.sha512,
          changed: true,
          activate: this.shouldActivate(targetBinary),
        }
      } finally {
        await fsp.rm(workspace, { recursive: true, force: true }).catch(() => {})
      }
    } finally {
      await lock.release()
    }
  }

  shouldActivate(binary) {
    const explicit = String(this.env.AGY_BIN || '').trim()
    if (!explicit) return true
    return isWithin(this.root, explicit) && path.resolve(explicit) === path.resolve(binary)
  }

  async acquireLock() {
    const lockPath = path.join(this.root, '.install.lock')
    const token = `${process.pid}:${crypto.randomUUID()}`
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const handle = await fsp.open(lockPath, 'wx', 0o600)
        await handle.writeFile(token)
        return {
          release: async () => {
            await handle.close().catch(() => {})
            try {
              const current = await fsp.readFile(lockPath, 'utf8')
              if (current === token) await fsp.unlink(lockPath)
            } catch {}
          },
        }
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
        try {
          const info = await fsp.stat(lockPath)
          if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
            await fsp.unlink(lockPath)
            continue
          }
        } catch {}
        throw installerError('agy_install_busy', 'another AGY installation is already running', 409)
      }
    }
    throw installerError('agy_install_busy', 'another AGY installation is already running', 409)
  }
}

export function createAgyInstallManager(options) {
  return new AgyInstallManager(options)
}
