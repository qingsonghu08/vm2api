import http from 'node:http'

/**
 * A deliberately non-forwarding HTTP proxy for real-agy tests. It records the
 * requested CONNECT targets and rejects them before any upstream connection is
 * opened. TLS-terminating capture is intentionally not part of this helper.
 */
export async function startOfflineProxy() {
  const events = []
  const server = http.createServer((req, res) => {
    events.push({ kind: 'request', method: req.method || '', target: req.url || '' })
    res.writeHead(502, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { code: 502, message: 'offline test proxy' } }))
  })

  server.on('connect', (req, socket) => {
    events.push({ kind: 'connect', target: req.url || '' })
    socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
  })
  server.on('clientError', (_error, socket) => socket.destroy())

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })

  const address = server.address()
  return {
    events,
    url: `http://127.0.0.1:${address.port}`,
    close() {
      return new Promise((resolve) => server.close(resolve))
    },
  }
}
