import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const CONVERSATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const MAX_RECORDS = 512
const RECORD_TTL_MS = 7 * 24 * 60 * 60 * 1000

export function validConversationId(value) {
  return typeof value === 'string' && CONVERSATION_ID_RE.test(value)
}

export function conversationDbPath(home, conversationId) {
  return path.join(path.resolve(home), '.gemini', 'antigravity-cli', 'conversations', `${conversationId}.db`)
}

export function conversationDbExists(home, conversationId) {
  if (!home || !validConversationId(conversationId)) return false
  try {
    return fs.statSync(conversationDbPath(home, conversationId)).isFile()
  } catch {
    return false
  }
}

function recordKey(key) {
  return crypto.createHash('sha256').update(String(key)).digest('hex')
}

function normalizedRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  if (!validConversationId(value.conversationId)) return null
  if (typeof value.model !== 'string' || !value.model) return null
  if (value.effort != null && typeof value.effort !== 'string') return null
  if (value.tenant != null && typeof value.tenant !== 'string') return null
  if (!Number.isSafeInteger(value.turnCount) || value.turnCount < 1) return null
  if (!Number.isSafeInteger(value.userTurnCount) || value.userTurnCount < 1) return null
  if (typeof value.userTurnHash !== 'string') return null
  if (typeof value.lastAssistantHash !== 'string') return null
  if (typeof value.toolGuideSignature !== 'string') return null
  const expiresAt = Number.isSafeInteger(value.expiresAt) ? value.expiresAt : Date.now() + RECORD_TTL_MS
  return {
    conversationId: value.conversationId,
    model: value.model,
    effort: value.effort ?? null,
    tenant: value.tenant ?? '',
    turnCount: value.turnCount,
    userTurnCount: value.userTurnCount,
    userTurnHash: value.userTurnHash,
    lastAssistantHash: value.lastAssistantHash,
    toolGuideSignature: value.toolGuideSignature,
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : new Date().toISOString(),
    expiresAt,
  }
}

/**
 * Persists the last settled agy conversation per gateway session key. The
 * binding is written only after a successful final result, so a process killed
 * mid-turn can never replay a user turn that agy already recorded.
 */
export class ResumeStore {
  constructor({ file = '', logger = () => {} } = {}) {
    this.file = file ? path.resolve(file) : ''
    this.logger = logger
    this.loaded = false
    this.records = new Map()
  }

  ensureLoaded() {
    if (this.loaded) return
    this.loaded = true
    if (!this.file) return
    try {
      const raw = fs.readFileSync(this.file, 'utf8')
      const parsed = JSON.parse(raw)
      const sessions = parsed?.sessions
      if (!sessions || typeof sessions !== 'object' || Array.isArray(sessions)) return
      const now = Date.now()
      for (const [keyHash, value] of Object.entries(sessions)) {
        if (!/^[0-9a-f]{64}$/.test(keyHash)) continue
        const record = normalizedRecord(value)
        if (!record || record.expiresAt <= now) continue
        this.records.set(keyHash, record)
      }
      this.prune(now)
    } catch (error) {
      if (error?.code !== 'ENOENT') this.logger('cannot read agy resume state', error?.message)
    }
  }

  prune(now = Date.now()) {
    for (const [keyHash, record] of this.records) {
      if (record.expiresAt <= now) this.records.delete(keyHash)
    }
    if (this.records.size <= MAX_RECORDS) return
    const ordered = [...this.records.entries()].sort((left, right) => left[1].expiresAt - right[1].expiresAt)
    for (let index = 0; index < ordered.length - MAX_RECORDS; index += 1) {
      this.records.delete(ordered[index][0])
    }
  }

  get(key) {
    this.ensureLoaded()
    const keyHash = recordKey(key)
    const record = this.records.get(keyHash)
    if (!record) return null
    if (record.expiresAt <= Date.now()) {
      this.records.delete(keyHash)
      this.persist()
      return null
    }
    return record
  }

  set(key, value) {
    this.ensureLoaded()
    const record = normalizedRecord({
      ...value,
      updatedAt: new Date().toISOString(),
      expiresAt: Date.now() + RECORD_TTL_MS,
    })
    if (!record) return null
    this.records.set(recordKey(key), record)
    this.prune()
    this.persist()
    return record
  }

  delete(key) {
    this.ensureLoaded()
    if (!this.records.delete(recordKey(key))) return
    this.persist()
  }

  clear() {
    this.ensureLoaded()
    if (this.records.size === 0) return
    this.records.clear()
    this.persist()
  }

  persist() {
    if (!this.file) return
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
      const tmp = `${this.file}.tmp-${process.pid}`
      fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, sessions: Object.fromEntries(this.records) })}\n`, {
        mode: 0o600,
      })
      fs.renameSync(tmp, this.file)
    } catch (error) {
      this.logger('cannot persist agy resume state', error?.message)
    }
  }
}
