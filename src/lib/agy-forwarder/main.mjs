import { loadConfig } from './config.mjs'
import { createAgyForwarder } from './server.mjs'

const config = loadConfig(process.env)
const forwarder = createAgyForwarder({
  config,
  logger: (message, detail) => {
    const suffix = detail === undefined ? '' : ` ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`
    process.stderr.write(`[agy-forwarder] ${message}${suffix}\n`)
  },
})

const address = await forwarder.listen()
process.stdout.write(
  `${JSON.stringify({ service: 'vm2api-agy-forwarder', host: address.address, port: address.port, models: config.models || (config.model ? [config.model] : []) })}\n`,
)

let shuttingDown = false
const shutdown = async (signal) => {
  if (shuttingDown) return
  shuttingDown = true
  process.stderr.write(`[agy-forwarder] shutting down after ${signal}\n`)
  try {
    await forwarder.close()
    process.exitCode = 0
  } catch (error) {
    process.stderr.write(`[agy-forwarder] shutdown failed: ${error.message}\n`)
    process.exitCode = 1
  }
}
process.once('SIGTERM', () => shutdown('SIGTERM'))
process.once('SIGINT', () => shutdown('SIGINT'))
