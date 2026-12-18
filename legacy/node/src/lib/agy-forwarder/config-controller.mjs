import { applyAgyRuntime } from './runtime-settings.mjs'

function withSessionDrop(error, dropped) {
  if (error && typeof error === 'object') error.sessions_dropped = dropped
  return error
}

function runtimePersistError(cause) {
  return Object.assign(new Error('failed to persist AGY runtime settings'), {
    code: 'agy_runtime_persist_failed',
    cause,
  })
}

/**
 * Serializes every AGY configuration handoff. Runtime updates, installer
 * hot-switches and account manager state then change as one ordered sequence
 * instead of racing on independent copies of the config.
 */
export function createAgyConfigController({
  config,
  replaceForwarder,
  setAccountConfig,
  persistRuntime,
  onConfig = () => {},
  logger = () => {},
}) {
  let current = config
  let queue = Promise.resolve()

  function enqueue(task) {
    const run = queue.then(task, task)
    queue = run.catch(() => {})
    return run
  }

  async function rollback(previous, dropped) {
    const failures = []
    try {
      await replaceForwarder?.(previous, { dropSessions: false })
    } catch (error) {
      failures.push(error)
    }
    try {
      setAccountConfig?.(previous)
    } catch (error) {
      failures.push(error)
    }
    if (failures.length) {
      logger('AGY config rollback failed', failures.map((error) => error?.message || String(error)).join('; '))
    }
    return dropped
  }

  async function commit(previous, next, { persist, dropSessions = false } = {}) {
    try {
      await replaceForwarder?.(next, { dropSessions })
      setAccountConfig?.(next)
      if (persist) {
        try {
          await persist()
        } catch (error) {
          throw runtimePersistError(error)
        }
      }
      current = next
      onConfig(next)
      return next
    } catch (error) {
      // replaceConfig assigns the child pool configuration before it can
      // throw. Roll back even when the forwarder replacement itself failed so
      // a partial application cannot leave the controller and runtime split.
      await rollback(previous, dropSessions)
      throw withSessionDrop(error, dropSessions)
    }
  }

  return {
    get current() {
      return current
    },

    updateRuntime(settings) {
      return enqueue(async () => {
        const previous = current
        const next = applyAgyRuntime(previous, settings)
        const modeChanged =
          next.processMode !== previous.processMode ||
          next.historyMode !== previous.historyMode ||
          next.proxyId !== previous.proxyId
        return commit(previous, next, {
          dropSessions: modeChanged,
          persist: persistRuntime ? () => persistRuntime(settings) : null,
        })
      })
    },

    activateBinary(binary) {
      return enqueue(async () => {
        if (typeof binary !== 'string' || !binary) return current
        const previous = current
        const next = Object.freeze({ ...previous, agyBin: binary })
        return commit(previous, next)
      })
    },
  }
}
