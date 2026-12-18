#!/usr/bin/env node
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import readline from 'node:readline'

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

function parseArgs(argv) {
  let model = null
  let conversation = null
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--model') model = argv[index + 1] || null
    if (argv[index] === '--conversation') conversation = argv[index + 1] || null
  }
  return { model, conversation }
}

if (process.argv.slice(2)[0] === 'models') {
  process.stdout.write('gemini-4-hydrogen  Gemini 4 Hydrogen\ngemini-4-neon  Gemini 4 Neon\n')
  process.exit(0)
}

const { model, conversation } = parseArgs(process.argv.slice(2))
let bridge = null
const conversationId = conversation || process.env.FAKE_AGY_CONVERSATION_ID || '11111111-1111-4111-8111-111111111111'
if (process.env.FAKE_AGY_ARGS_FILE) {
  try {
    fs.appendFileSync(
      process.env.FAKE_AGY_ARGS_FILE,
      `${JSON.stringify({ args: process.argv.slice(2), conversationId })}\n`,
    )
  } catch {}
}
const preTurnInit = process.env.FAKE_AGY_PRETURN_INIT === '1'
const skipInit = process.env.FAKE_AGY_SKIP_INIT === '1'

if (preTurnInit) {
  emit({
    event: 'init',
    conversation_id: conversationId,
    init: { permission_mode: 'strict', model },
  })
}

// Simulates official agy rejecting a turn at startup, before any prompt is
// read (for example a missing login). The frame must still reach the turn.
if (process.env.FAKE_AGY_STARTUP_RESULT) {
  const status = process.env.FAKE_AGY_STARTUP_RESULT
  fs.writeSync(
    1,
    `${JSON.stringify({ event: 'result', result: { status, error: status === 'ERROR' ? 'authentication failed or timed out' : undefined } })}\n`,
  )
  setTimeout(() => process.exit(status === 'ERROR' ? 1 : 0), 50)
}

function readMcpConfig() {
  const fromEnv = process.env.AGY_MCP_CONFIG_JSON
  if (fromEnv) return JSON.parse(fromEnv)
  const home = process.env.HOME || ''
  const file = `${home}/.gemini/config/mcp_config.json`
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function startBridge() {
  if (bridge) return bridge
  const entry = readMcpConfig()?.mcpServers?.vm2api
  if (!entry?.command || !Array.isArray(entry.args)) throw new Error('fake agy: vm2api MCP entry is missing')
  const child = spawn(entry.command, entry.args, {
    env: { ...process.env, ...(entry.env || {}) },
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  let nextId = 0
  let buffer = ''
  const pending = new Map()

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    for (;;) {
      const newline = buffer.indexOf('\n')
      if (newline === -1) break
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      if (!line.trim()) continue
      const message = JSON.parse(line)
      const waiter = pending.get(message.id)
      if (!waiter) continue
      pending.delete(message.id)
      if (message.error) waiter.reject(new Error(message.error.message))
      else waiter.resolve(message.result)
    }
  })
  child.on('exit', () => {
    for (const waiter of pending.values()) waiter.reject(new Error('MCP shim exited'))
    pending.clear()
  })

  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`)
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = `fake_${++nextId}`
      pending.set(id, { resolve, reject })
      send({ jsonrpc: '2.0', id, method, params })
    })

  bridge = {
    close() {
      try {
        child.stdin.end()
      } catch {}
      try {
        child.kill('SIGTERM')
      } catch {}
    },
    async initialize() {
      await request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'fake-agy', version: '1.0.0' },
      })
      send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    },
    request,
  }
  return bridge
}

async function tools(mcp) {
  const result = await mcp.request('tools/list', {})
  return Array.isArray(result?.tools) ? result.tools : []
}

async function callTool(mcp, name, args) {
  const result = await mcp.request('tools/call', { name, arguments: args })
  const content = Array.isArray(result?.content) ? result.content : []
  return content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('')
}

function text(delta) {
  emit({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: delta } })
}

let usageIndex = 0

function nextUsage() {
  if (process.env.FAKE_AGY_USAGE_SEQUENCE_JSON) {
    try {
      const sequence = JSON.parse(process.env.FAKE_AGY_USAGE_SEQUENCE_JSON)
      if (Array.isArray(sequence) && sequence.length > 0) {
        const usage = sequence[Math.min(usageIndex, sequence.length - 1)]
        usageIndex += 1
        if (usage && typeof usage === 'object') return usage
      }
    } catch {}
  }
  if (process.env.FAKE_AGY_USAGE_JSON) {
    try {
      const parsed = JSON.parse(process.env.FAKE_AGY_USAGE_JSON)
      if (parsed && typeof parsed === 'object') return parsed
    } catch {}
  }
  return { input_tokens: 3, output_tokens: 4, total_tokens: 7 }
}

function success(extra = {}) {
  emit({
    event: 'result',
    result: {
      status: 'SUCCESS',
      conversation_id: conversationId,
      usage: nextUsage(),
      ...extra,
    },
  })
}

function logPrompt(prompt) {
  const file = process.env.FAKE_AGY_PROMPT_FILE
  if (!file) return
  try {
    fs.appendFileSync(file, `${JSON.stringify({ prompt })}\n`)
  } catch {}
}

async function runTurn(prompt) {
  logPrompt(prompt)
  const mode = /mode=([a-z_]+)/.exec(prompt)?.[1] || 'text'
  if (mode === 'noinit') return
  if (!preTurnInit && !skipInit) {
    emit({ event: 'init', conversation_id: conversationId, init: { permission_mode: 'strict', model } })
  }
  if (mode === 'exit') process.exit(9)
  if (mode === 'exit_after_result') {
    const response = JSON.stringify({
      event: 'step_update',
      step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: 'exiting after result' },
    })
    const result = JSON.stringify({ event: 'result', result: { status: 'SUCCESS' } })
    fs.writeSync(1, `${response}\n${result}\n`)
    process.exit(0)
    return
  }
  if (mode === 'exit_after_error') {
    const result = JSON.stringify({
      event: 'result',
      result: { status: 'ERROR', error: 'authentication failed or timed out' },
    })
    fs.writeSync(1, `${result}\n`)
    process.exit(1)
    return
  }
  if (mode === 'malformed') {
    process.stdout.write('{not-json}\n')
    return
  }
  if (mode === 'hang') return
  if (mode === 'invalid_status') {
    emit({ event: 'result', result: { status: 'BROKEN' } })
    return
  }
  if (mode === 'status_error') {
    emit({ event: 'result', result: { status: 'ERROR', error: 'upstream rejected this turn' } })
    return
  }
  if (mode === 'success_error') {
    emit({ event: 'result', result: { status: 'SUCCESS', error: 'contradictory result' } })
    return
  }
  if (mode === 'denied_object') {
    emit({ event: 'result', result: { status: 'SUCCESS', denied_actions: { reason: 'denied' } } })
    return
  }
  if (mode === 'native') {
    emit({ event: 'step_update', step_update: { step_type: 'tool_call', tool_name: 'read_file' } })
    return
  }
  if (mode === 'tool_early_result') {
    const mcp = startBridge()
    await mcp.initialize()
    const declared = await tools(mcp)
    if (declared.length > 0) {
      const pending = callTool(mcp, declared[0].name, { value: 'must-not-finish' })
      await new Promise((resolve) => setTimeout(resolve, 100))
      success()
      await pending.catch(() => {})
    }
    return
  }
  if (mode === 'tool' || mode === 'tool_events' || mode === 'tool_nested_events' || mode === 'two_tools') {
    const mcp = startBridge()
    await mcp.initialize()
    const declared = await tools(mcp)
    if (declared.length === 0) {
      text('no-tools')
      success()
      return
    }
    if (mode === 'tool' || mode === 'tool_events' || mode === 'tool_nested_events') {
      const first = declared[0]
      if (mode === 'tool_events') {
        emit({
          event: 'step_update',
          step_update: { step_type: 'tool_call', state: 'ACTIVE', tool_name: `mcp__vm2api__${first.name}` },
        })
      }
      if (mode === 'tool_nested_events') {
        emit({
          event: 'step_update',
          step_update: {
            step_type: 'tool_call',
            state: 'ACTIVE',
            tool_info: { server_name: 'vm2api', name: first.name },
          },
        })
      }
      text(`before-tool pid=${process.pid}`)
      const value = await callTool(mcp, first.name, { value: 'from-fake-agy' })
      if (process.env.FAKE_AGY_CONTINUATION_HANG === '1') return
      if (mode === 'tool_events') {
        emit({
          event: 'step_update',
          step_update: { step_type: 'tool_result', state: 'DONE', tool_name: `mcp__vm2api__${first.name}` },
        })
      }
      if (mode === 'tool_nested_events') {
        emit({
          event: 'step_update',
          step_update: {
            step_type: 'tool_result',
            state: 'DONE',
            tool_info: { mcp_server_name: 'vm2api', tool_name: first.name },
          },
        })
      }
      text(`tool-result:${value} pid=${process.pid}`)
      success()
      return
    }
    if (declared.length < 2) {
      text('fewer-than-two-tools')
      success()
      return
    }
    const values = await Promise.all([
      callTool(mcp, declared[0].name, { value: 'one' }),
      callTool(mcp, declared[1].name, { value: 'two' }),
    ])
    text(`tool-results:${values.join(',')} pid=${process.pid}`)
    success()
    return
  }
  if (mode === 'slow') {
    text('partial')
    return
  }
  if (mode === 'waiting') {
    emit({ event: 'result', result: { status: 'WAITING' } })
    return
  }
  text('hello')
  text(' world')
  text(` pid=${process.pid}`)
  success()
}

let queue = Promise.resolve()
const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
input.on('line', (line) => {
  if (!line.trim()) return
  const frame = JSON.parse(line)
  if (frame?.event !== 'user' || typeof frame?.message?.content !== 'string') return
  queue = queue
    .then(() => runTurn(frame.message.content))
    .catch((error) => {
      process.stderr.write(`fake agy: ${error.stack || error.message}\n`)
      process.exitCode = 1
    })
})
input.on('close', () => {
  queue.finally(() => {
    bridge?.close()
    setTimeout(() => process.exit(process.exitCode || 0), 10).unref()
  })
})

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => {
    bridge?.close()
    process.exit(0)
  })
}
