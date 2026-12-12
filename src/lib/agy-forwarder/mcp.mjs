import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import readline from 'node:readline'

import { LineReader, fail, isPlainObject, randomId } from './util.mjs'

const PROTOCOL_VERSION = '2025-06-18'
const SERVER_INFO = Object.freeze({ name: 'vm2api-agy', version: '1.0.0' })
const HELLO_TIMEOUT_MS = 5_000
const MAX_SOCKET_LINE = 8 * 1024 * 1024
const MAX_UNIX_SOCKET_BYTES = 107
const MAX_PENDING_CALLS = 128
const TOOL_NAME_RE = /^[A-Za-z0-9_.:-]{1,128}$/

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result }
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

function sameSecret(left, right) {
  const a = Buffer.from(String(left || ''), 'utf8')
  const b = Buffer.from(String(right || ''), 'utf8')
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b)
}

/**
 * MCP server exposed to agy over a private Unix socket. A tools/call request
 * stays pending until the downstream API client supplies its result.
 */
export class McpBridge {
  constructor({
    socketDir = '/tmp',
    token,
    sessionKey = '',
    logger = () => {},
    onToolCall = null,
    onClientClosed = null,
  } = {}) {
    if (!token) throw fail('invalid_config', 'MCP bridge token is required', { status: 500 })
    this.logger = logger
    this.onToolCall = onToolCall
    this.onClientClosed = onClientClosed
    this.token = String(token)
    this.sessionKey = String(sessionKey)
    this.tools = []
    this.toolNames = new Set()
    this.clients = new Set()
    this.pending = new Map()
    this.closed = false
    this.toolsListRequests = 0
    this.socketPath = path.join(socketDir, `bridge-${randomId('s')}.sock`)
    if (Buffer.byteLength(this.socketPath, 'utf8') > MAX_UNIX_SOCKET_BYTES) {
      throw fail(
        'socket_path_too_long',
        `Unix socket path exceeds ${MAX_UNIX_SOCKET_BYTES} bytes; set AGY_SOCKET_DIR to a shorter directory`,
        { status: 500 },
      )
    }
    this.server = null
  }

  async listen() {
    fs.mkdirSync(path.dirname(this.socketPath), { recursive: true, mode: 0o700 })
    try {
      fs.chmodSync(path.dirname(this.socketPath), 0o700)
    } catch {}
    await new Promise((resolve, reject) => {
      const server = net.createServer((socket) => this.accept(socket))
      server.once('error', reject)
      server.listen(this.socketPath, () => {
        server.off('error', reject)
        server.on('error', (error) => this.logger('bridge server error', error?.message))
        resolve()
      })
      this.server = server
    })
    try {
      fs.chmodSync(this.socketPath, 0o600)
    } catch {}
    return this.socketPath
  }

  setTools(tools) {
    const next = Array.isArray(tools) ? tools : []
    const names = new Set()
    for (const tool of next) {
      const name = String(tool?.name || '')
      if (!name) throw fail('invalid_tool', 'a declared tool has no name', { status: 400 })
      if (!TOOL_NAME_RE.test(name)) {
        throw fail('invalid_tool', `tool name is not path-safe: ${name}`, { status: 400 })
      }
      if (names.has(name)) throw fail('duplicate_tool', `tool ${name} was declared more than once`, { status: 400 })
      names.add(name)
    }
    this.tools = next
    this.toolNames = names
    for (const client of this.clients) {
      if (client.ready) client.send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
    }
  }

  get connected() {
    return [...this.clients].some((client) => client.ready)
  }

  accept(socket) {
    if (this.closed) {
      socket.destroy()
      return
    }
    const client = { socket, ready: false, send: (message) => writeSocket(socket, message) }
    this.clients.add(client)
    const reader = new LineReader({
      maxLineBytes: MAX_SOCKET_LINE,
      onLine: (line) => this.dispatch(client, line),
      onOversize: () => {
        this.logger('bridge client sent an oversized JSON-RPC line')
        socket.destroy()
      },
    })
    socket.on('data', (chunk) => reader.feed(chunk))
    socket.on('error', () => {})
    socket.on('close', () => {
      this.clients.delete(client)
      if (!client.ready) return
      const pending = [...this.pending.values()].filter((call) => call.client === client)
      if (pending.length === 0 || typeof this.onClientClosed !== 'function') return
      try {
        this.onClientClosed({ client, calls: pending })
      } catch (error) {
        this.logger('bridge client close handler failed', error?.message)
      }
    })
    const timer = setTimeout(() => {
      if (!client.ready) socket.destroy()
    }, HELLO_TIMEOUT_MS)
    timer.unref?.()
    socket.once('close', () => clearTimeout(timer))
    client.hello = (token, sessionKey) => {
      if (client.ready) return true
      if (!sameSecret(token, this.token) || (this.sessionKey && !sameSecret(sessionKey, this.sessionKey))) {
        client.send(rpcError('__hello', -32001, 'unauthorized bridge client'))
        socket.destroy()
        return false
      }
      client.ready = true
      clearTimeout(timer)
      return true
    }
  }

  dispatch(client, line) {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      writeSocket(client.socket, rpcError(null, -32700, 'parse error'))
      return
    }
    if (!isPlainObject(message)) return

    if (message.method === '__hello') {
      const ok = client.hello(String(message.params?.token || ''), String(message.params?.session || ''))
      if (ok && message.id !== undefined) {
        client.send(rpcResult(message.id, { ok: true, session: message.params?.session || null }))
      }
      return
    }
    if (!client.ready) {
      if (message.id !== undefined) writeSocket(client.socket, rpcError(message.id, -32000, 'handshake required'))
      return
    }
    if (message.method === undefined || message.id === undefined) return
    if (typeof message.id !== 'string' && typeof message.id !== 'number') {
      client.send(rpcError(null, -32600, 'request id must be a string or number'))
      return
    }

    this.handleRequest(client, message).catch((error) => {
      writeSocket(client.socket, rpcError(message.id, -32603, error?.message || 'internal error'))
    })
  }

  async handleRequest(client, message) {
    const { id, method, params } = message
    if (method === 'initialize') {
      client.send(
        rpcResult(id, {
          protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: true } },
          serverInfo: SERVER_INFO,
        }),
      )
      return
    }
    if (method === 'ping') {
      client.send(rpcResult(id, {}))
      return
    }
    if (method === 'tools/list') {
      this.toolsListRequests += 1
      client.send(
        rpcResult(id, {
          tools: this.tools.map((tool) => ({
            name: tool.name,
            description: tool.description || '',
            inputSchema: tool.parameters || { type: 'object', properties: {} },
          })),
        }),
      )
      return
    }
    if (method === 'tools/call') {
      const name = String(params?.name || '')
      const args = params?.arguments == null ? {} : params.arguments
      if (!isPlainObject(args)) {
        client.send(rpcError(id, -32602, 'tools/call arguments must be an object'))
        return
      }
      if (!name) {
        client.send(rpcError(id, -32602, 'tools/call requires a name'))
        return
      }
      if (!this.toolNames.has(name)) {
        client.send(rpcError(id, -32602, `tool is not declared by this session: ${name}`))
        return
      }
      const callId = String(id)
      if (this.pending.has(callId)) {
        client.send(rpcError(id, -32600, `duplicate in-flight request id ${callId}`))
        return
      }
      if (this.pending.size >= MAX_PENDING_CALLS) {
        client.send(rpcError(id, -32000, 'too many in-flight tool calls'))
        return
      }
      const call = { id: callId, name, arguments: args, client, rpcId: id }
      this.pending.set(callId, call)
      let outcome
      try {
        if (typeof this.onToolCall !== 'function') throw new Error('downstream tool handler is unavailable')
        outcome = await this.onToolCall(call)
      } catch (error) {
        outcome = { content: [{ type: 'text', text: error?.message || 'tool failed' }], isError: true }
      } finally {
        this.pending.delete(callId)
      }
      if (this.closed || client.socket.destroyed) return
      client.send(rpcResult(id, normalizeToolResult(outcome)))
      return
    }
    client.send(rpcError(id, -32601, `method not found: ${method}`))
  }

  rejectPending(reason) {
    for (const call of this.pending.values()) {
      try {
        call.client.send(rpcResult(call.rpcId, { content: [{ type: 'text', text: reason }], isError: true }))
      } catch {}
    }
    this.pending.clear()
  }

  async close() {
    if (this.closed) return
    this.closed = true
    this.rejectPending('bridge closed')
    for (const client of this.clients) {
      try {
        client.socket.destroy()
      } catch {}
    }
    this.clients.clear()
    const server = this.server
    this.server = null
    if (server) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 2_000)
        timer.unref?.()
        server.close(() => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
    try {
      fs.unlinkSync(this.socketPath)
    } catch {}
  }
}

function normalizeToolResult(outcome) {
  if (isPlainObject(outcome) && Array.isArray(outcome.content)) {
    return { content: outcome.content, ...(outcome.isError ? { isError: true } : {}) }
  }
  return { content: [{ type: 'text', text: String(outcome ?? '') }] }
}

function writeSocket(socket, message) {
  if (!socket || socket.destroyed) return
  try {
    socket.write(`${JSON.stringify(message)}\n`)
  } catch {}
}

/**
 * stdio MCP server spawned by agy. It authenticates to the daemon socket before
 * releasing queued JSON-RPC input, so agy cannot bypass the bridge handshake.
 */
export function runShim({ env = process.env, stdin = process.stdin, stdout = process.stdout } = {}) {
  const socketPath = String(env.AGY_BRIDGE_SOCKET || '')
  const token = String(env.AGY_BRIDGE_TOKEN || '')
  const session = String(env.AGY_BRIDGE_SESSION || '')
  if (!socketPath || !token) {
    process.stderr.write('agy-forwarder shim: AGY_BRIDGE_SOCKET and AGY_BRIDGE_TOKEN are required\n')
    process.exitCode = 2
    return null
  }

  const socket = net.connect(socketPath)
  let closed = false
  let ready = false
  let queuedBytes = 0
  const queued = []
  let input = null
  const finish = (code) => {
    if (closed) return
    closed = true
    try {
      input?.close()
    } catch {}
    stdin.pause?.()
    try {
      socket.end()
    } catch {}
    process.exitCode = code
  }
  const forward = (line) => {
    if (socket.destroyed) return
    if (!socket.write(`${line}\n`)) stdin.pause()
  }

  socket.on('connect', () => {
    socket.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: '__hello', method: '__hello', params: { token, session } })}\n`,
    )
  })
  socket.on('error', (error) => {
    process.stderr.write(`agy-forwarder shim: ${error.message}\n`)
    finish(1)
  })
  socket.on('close', () => finish(closed ? process.exitCode || 0 : 1))

  const out = new LineReader({
    maxLineBytes: MAX_SOCKET_LINE,
    onLine: (line) => {
      if (!ready) {
        let message
        try {
          message = JSON.parse(line)
        } catch {
          process.stderr.write('agy-forwarder shim: malformed bridge handshake response\n')
          finish(1)
          return
        }
        if (message?.id !== '__hello') return
        if (message?.error) {
          process.stderr.write(`agy-forwarder shim: bridge rejected handshake: ${message.error.message}\n`)
          finish(1)
          return
        }
        ready = true
        for (const pending of queued.splice(0)) forward(pending)
        queuedBytes = 0
        return
      }
      if (!stdout.write(`${line}\n`)) socket.pause()
    },
    onOversize: () => {
      process.stderr.write('agy-forwarder shim: bridge output exceeded the line limit\n')
      finish(1)
      socket.destroy()
    },
  })
  socket.on('data', (chunk) => out.feed(chunk))
  socket.on('drain', () => {
    stdin.resume()
  })
  stdout.on?.('drain', () => socket.resume())

  input = readline.createInterface({ input: stdin, crlfDelay: Infinity })
  input.on('line', (line) => {
    if (!line.trim() || socket.destroyed) return
    const lineBytes = Buffer.byteLength(line, 'utf8') + 1
    if (lineBytes > MAX_SOCKET_LINE) {
      process.stderr.write('agy-forwarder shim: input exceeded the line limit\n')
      finish(1)
      socket.destroy()
      return
    }
    if (!ready) {
      queuedBytes += lineBytes
      if (queuedBytes > MAX_SOCKET_LINE) {
        process.stderr.write('agy-forwarder shim: input exceeded the handshake queue limit\n')
        finish(1)
        socket.destroy()
        return
      }
      queued.push(line)
      return
    }
    forward(line)
  })
  input.on('close', () => {
    // EOF is the normal MCP shutdown path. Mark the shim closed before the
    // socket's close event so it cannot be mistaken for an abnormal bridge
    // disconnect and overwrite the exit status with 1.
    finish(0)
  })

  const shutdown = () => finish(0)
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
  return { socket, close: shutdown }
}

export { MAX_UNIX_SOCKET_BYTES, PROTOCOL_VERSION }
