import { randomBytes } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'

/** Error that maps 1:1 onto an HTTP status and a stable machine code. */
export class ForwarderError extends Error {
  constructor(code, message, { status = 502, details = undefined, retryable = false } = {}) {
    super(message)
    this.name = 'ForwarderError'
    this.code = code
    this.status = status
    this.details = details
    this.retryable = retryable
  }
}

export function fail(code, message, options) {
  return new ForwarderError(code, message, options)
}

export function invalid(message, code = 'invalid_request') {
  return new ForwarderError(code, message, { status: 400 })
}

export function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value)
}

export function asInteger(value, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return fallback
  return parsed
}

export function asBoolean(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const text = String(value).trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(text)) return true
  if (['0', 'false', 'no', 'off'].includes(text)) return false
  return fallback
}

export function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

export function randomId(prefix) {
  return `${prefix}_${randomBytes(12).toString('hex')}`
}

export function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/**
 * Races `promise` against a timer. Rejects with a ForwarderError carrying
 * `code`/`status` and always clears the timer so the event loop can exit.
 */
export function withTimeout(promise, ms, { code, message, status = 504 }) {
  if (!Number.isFinite(ms) || ms <= 0) return promise
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(fail(code, message, { status, retryable: true })), ms)
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi
const OAUTH_RE = /\b(?:ya29\.[A-Za-z0-9._-]+|1\/\/[A-Za-z0-9._-]{8,})/g
const API_KEY_RE = /\bAIza[0-9A-Za-z_-]{35}\b/g

export function redactSecrets(text) {
  return String(text || '')
    .replace(OAUTH_RE, '[redacted-oauth]')
    .replace(API_KEY_RE, '[redacted-key]')
    .replace(BEARER_RE, 'Bearer [redacted]')
}

/**
 * Incremental NDJSON reader. An oversized line is reported once and skipped up
 * to the next newline so the stream stays synchronised afterwards.
 */
export class LineReader {
  constructor({ maxLineBytes = 1024 * 1024, onLine, onError, onOversize } = {}) {
    this.maxLineBytes = maxLineBytes
    this.onLine = onLine
    this.onError = onError
    this.onOversize = onOversize
    this.decoder = new StringDecoder('utf8')
    this.parts = []
    this.size = 0
    this.skipping = false
  }

  feed(chunk) {
    if (chunk == null || chunk.length === 0) return
    this.consume(this.decoder.write(chunk))
  }

  end() {
    this.consume(this.decoder.end())
    if (!this.skipping && this.size > 0) this.emitLine()
    this.parts = []
    this.size = 0
  }

  consume(text) {
    let start = 0
    for (;;) {
      const newline = text.indexOf('\n', start)
      if (newline === -1) {
        this.append(text.slice(start))
        return
      }
      this.append(text.slice(start, newline))
      const wasSkipping = this.skipping
      this.skipping = false
      if (!wasSkipping) this.emitLine()
      this.parts = []
      this.size = 0
      start = newline + 1
    }
  }

  append(part) {
    if (!part) return
    if (this.skipping) return
    this.size += Buffer.byteLength(part, 'utf8')
    if (this.size > this.maxLineBytes) {
      this.skipping = true
      this.parts = []
      this.size = 0
      this.onOversize?.(this.maxLineBytes)
      return
    }
    this.parts.push(part)
  }

  emitLine() {
    let line = this.parts.join('')
    this.parts = []
    this.size = 0
    if (line.endsWith('\r')) line = line.slice(0, -1)
    if (!line.trim()) return
    try {
      this.onLine?.(line)
    } catch (error) {
      this.onError?.(error)
    }
  }
}

/** Writes one JSON line to a child stdin and resolves after the kernel accepts it. */
export function writeLine(stream, value) {
  return new Promise((resolve, reject) => {
    if (!stream || stream.destroyed || stream.writableEnded) {
      reject(fail('agy_stdin_closed', 'agy stdin is already closed'))
      return
    }
    stream.write(`${JSON.stringify(value)}\n`, (error) => (error ? reject(error) : resolve()))
  })
}

export function errorBody(code, message, details) {
  return { error: { code, message, ...(details === undefined ? {} : { details }) } }
}

/** Counts UTF-8 bytes without allocating a Buffer for very large strings. */
export function utf8Bytes(text) {
  return Buffer.byteLength(String(text ?? ''), 'utf8')
}
