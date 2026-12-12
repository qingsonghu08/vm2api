import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const SHIM = fileURLToPath(new URL('../shim.mjs', import.meta.url))

function startBridge(t, { closeAfterHandshake = false } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agyf-shim-'))
  const socketPath = path.join(directory, 'bridge.sock')
  let sawHello
  const hello = new Promise((resolve) => {
    sawHello = resolve
  })
  const server = net.createServer((socket) => {
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      buffer += chunk
      for (;;) {
        const newline = buffer.indexOf('\n')
        if (newline === -1) break
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        if (!line.trim()) continue
        const message = JSON.parse(line)
        if (message?.id !== '__hello') continue
        if (closeAfterHandshake) {
          socket.destroy()
          sawHello()
          return
        }
        socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: '__hello', result: { ok: true } })}\n`)
        sawHello()
      }
    })
  })
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(directory, { recursive: true, force: true })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => {
      server.off('error', reject)
      resolve({ socketPath, hello })
    })
  })
}

function launch(socketPath) {
  const child = spawn(process.execPath, [SHIM], {
    env: {
      ...process.env,
      AGY_BRIDGE_SOCKET: socketPath,
      AGY_BRIDGE_TOKEN: 'shim-test-token',
      AGY_BRIDGE_SESSION: 'shim-test-session',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  const exit = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal, stderr }))
  })
  return { child, exit }
}

test('shim treats stdin EOF as a successful MCP shutdown', async (t) => {
  const bridge = await startBridge(t)
  const { child, exit } = launch(bridge.socketPath)
  t.after(() => child.kill('SIGKILL'))
  await bridge.hello
  child.stdin.end()
  const result = await exit
  assert.equal(result.code, 0, result.stderr)
})

test('shim reports an unexpected bridge disconnect as failure', async (t) => {
  const bridge = await startBridge(t, { closeAfterHandshake: true })
  const { child, exit } = launch(bridge.socketPath)
  t.after(() => child.kill('SIGKILL'))
  await bridge.hello
  const result = await exit
  assert.equal(result.code, 1, result.stderr)
})
