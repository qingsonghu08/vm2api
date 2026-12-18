import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadConfig } from '../config.mjs'
import { createAgyForwarder } from '../server.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const FAKE_AGY = path.join(HERE, 'fixtures', 'fake-agy.mjs')
export const TOKEN = 'agy-forwarder-test-token-0123456789'

export async function createHarness(t, overrides = {}, forwarderOptions = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agyf-'))
  const config = loadConfig({
    AGY_BIN: FAKE_AGY,
    AGY_FORWARD_TOKEN: TOKEN,
    AGY_WORKDIR: directory,
    AGY_SOCKET_DIR: directory,
    AGY_HOME: directory,
    AGY_RESUME_STATE_FILE: path.join(directory, 'agy-resume.json'),
    AGY_MODELS: 'gemini-test,gemini-test-two',
    AGY_TURN_TIMEOUT_MS: '5000',
    AGY_FIRST_BYTE_TIMEOUT_MS: '1000',
    AGY_IDLE_TIMEOUT_MS: '1000',
    AGY_TOOL_TIMEOUT_MS: '2000',
    AGY_TOOL_BATCH_MS: '5',
    AGY_QUEUE_WAIT_MS: '2000',
    AGY_SESSION_TTL_MS: '60000',
    AGY_LOG_RAW: process.env.AGY_LOG_RAW,
    ...overrides,
  })
  const forwarder = createAgyForwarder({
    config,
    ...forwarderOptions,
    logger:
      forwarderOptions?.logger ||
      (process.env.AGY_TEST_LOGS
        ? (message, detail) => console.error(`[agy-forwarder] ${message}`, detail ?? '')
        : () => {}),
  })
  const address = await forwarder.listen(0, '127.0.0.1')
  const base = `http://127.0.0.1:${address.port}`
  t.after(async () => {
    await forwarder.close().catch(() => {})
    fs.rmSync(directory, { recursive: true, force: true })
  })
  return { base, config, forwarder, directory }
}

export async function postJson(base, route, body, headers = {}) {
  return fetch(`${base}${route}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  })
}

export async function getJson(base, route, headers = {}) {
  return fetch(`${base}${route}`, {
    headers: { authorization: `Bearer ${TOKEN}`, ...headers },
  })
}

export function tool(name) {
  return {
    type: 'function',
    function: {
      name,
      description: `test tool ${name}`,
      parameters: {
        type: 'object',
        properties: { value: { type: 'string' } },
        required: ['value'],
      },
    },
  }
}

export function parseSse(text) {
  const events = []
  for (const block of String(text).split('\n\n')) {
    const data = block
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => line.slice(6))
      .join('\n')
    if (!data || data === '[DONE]') continue
    events.push(JSON.parse(data))
  }
  return events
}

export function pidOf(text) {
  return /pid=(\d+)/.exec(String(text))?.[1] || ''
}

/**
 * Returns an environment where every non-loopback HTTP(S) connection goes to
 * the caller's local test proxy. The proxy can reject connections without
 * contacting Google, so a real agy binary can be exercised offline.
 */
export function offlineEnvironment(proxyUrl, base = process.env) {
  return {
    ...base,
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    ALL_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    all_proxy: proxyUrl,
    NO_PROXY: '',
    no_proxy: '',
    AGY_CLI_DISABLE_AUTO_UPDATE: '1',
  }
}
