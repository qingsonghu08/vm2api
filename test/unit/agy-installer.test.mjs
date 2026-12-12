import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { gzipSync } from 'node:zlib'

import { AgyInstallManager } from '../../src/lib/agy-installer/install.mjs'

function octal(value, width) {
  return `${value.toString(8).padStart(width - 1, '0')}\0`
}

function tarHeader(name, content, { type = '0', prefix = '' } = {}) {
  const header = Buffer.alloc(512)
  header.write(name, 0, 100, 'utf8')
  header.write(octal(0o755, 8), 100, 8, 'ascii')
  header.write(octal(0, 8), 108, 8, 'ascii')
  header.write(octal(0, 8), 116, 8, 'ascii')
  header.write(octal(content.length, 12), 124, 12, 'ascii')
  header.write(octal(Math.floor(Date.now() / 1000), 12), 136, 12, 'ascii')
  header.fill(0x20, 148, 156)
  header.write(type, 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  header.write(prefix, 345, 155, 'utf8')
  let checksum = 0
  for (const byte of header) checksum += byte
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return header
}

function tarEntry(name, content, options) {
  const body = Buffer.from(content)
  const padding = Buffer.alloc((512 - (body.length % 512)) % 512)
  return [tarHeader(name, body, options), body, padding]
}

function archive(entries) {
  const parts = []
  for (const [name, content, options] of entries) parts.push(...tarEntry(name, content, options))
  parts.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(parts))
}

function fakeAgy(version = '1.5.28') {
  return `#!/bin/sh\nif [ "$1" = "--version" ]; then echo ${version}; exit 0; fi\nexit 1\n`
}

async function startSource(t, { entries, version = '1.5.28', checksum = null } = {}) {
  const archiveBytes = archive(entries || [['antigravity', fakeAgy(version)]])
  const sha512 = checksum || crypto.createHash('sha512').update(archiveBytes).digest('hex')
  let archiveRequests = 0
  const server = http.createServer((req, res) => {
    if (req.url === '/manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          version,
          sha512,
          url: `http://127.0.0.1:${server.address().port}/cli_linux_x64.tar.gz`,
        }),
      )
      return
    }
    if (req.url === '/cli_linux_x64.tar.gz') {
      archiveRequests += 1
      res.writeHead(200, { 'content-type': 'application/gzip' })
      res.end(archiveBytes)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return {
    manifestUrl: `http://127.0.0.1:${server.address().port}/manifest.json`,
    archiveRequests: () => archiveRequests,
  }
}

function managerFor(root, manifestUrl, options = {}) {
  return new AgyInstallManager({
    env: { HOME: root, PATH: process.env.PATH || '', AGY_INSTALL_ROOT: path.join(root, 'agy') },
    manifestUrl,
    allowInsecureTestUrls: true,
    ...options,
  })
}

test('installs the official single-file archive atomically and reports status', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vm2api-agy-install-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const source = await startSource(t)
  const activated = []
  const manager = managerFor(root, source.manifestUrl, {
    onInstalled: async (result) => activated.push(result),
  })

  const job = manager.startInstall()
  assert.equal(job.state, 'running')
  const result = await manager.awaitInstall()
  assert.equal(result.changed, true)
  assert.equal(result.activate, true)
  assert.equal(result.binary_version, '1.5.28')
  assert.equal(activated.length, 1)

  const binary = path.join(root, 'agy', '1.5.28', 'antigravity')
  assert.equal(fs.statSync(binary).mode & 0o777, 0o755)
  assert.equal(fs.readFileSync(binary, 'utf8'), fakeAgy())
  const status = await manager.status({ refresh: true })
  assert.equal(status.installed, true)
  assert.equal(status.version, '1.5.28')
  assert.equal(status.binary, binary)
  assert.equal(status.job.state, 'succeeded')

  const again = await manager.install()
  assert.equal(again.changed, false)
  assert.equal(source.archiveRequests(), 1)
})

test('rejects traversal, symlinks and extra archive members', async (t) => {
  for (const [label, entries] of [
    ['traversal', [['../antigravity', fakeAgy()]]],
    ['symlink', [['antigravity', '', { type: '2' }]]],
    ['extra member', [['antigravity', fakeAgy()], ['payload', 'unexpected']]],
  ]) {
    await t.test(label, async (t) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vm2api-agy-bad-'))
      t.after(() => fs.rmSync(root, { recursive: true, force: true }))
      const source = await startSource(t, { entries })
      const manager = managerFor(root, source.manifestUrl)
      await assert.rejects(manager.install(), (error) => error.code === 'agy_archive_invalid')
      assert.equal(fs.existsSync(path.join(root, 'agy', '1.5.28')), false)
    })
  }
})

test('does not install an archive whose SHA-512 differs from the official manifest', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vm2api-agy-sha-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const source = await startSource(t, { checksum: '0'.repeat(128) })
  const manager = managerFor(root, source.manifestUrl)
  await assert.rejects(manager.install(), (error) => error.code === 'agy_download_checksum_mismatch')
  assert.equal(fs.existsSync(path.join(root, 'agy', '1.5.28')), false)
})

