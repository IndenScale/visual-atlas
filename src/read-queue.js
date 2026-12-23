const messages = {
  BUSY: 'Evidence queue is full. Retry later.',
  LIMIT: 'Evidence exceeds size limit. Use a smaller query.',
  STALE: 'The evidence changed or is unavailable. Confirm the current build and reconnect.',
  CANCELLED: 'Request cancelled or timed out.',
  UNKNOWN: 'Unknown or unreferenced evidence target.',
  INVALID: 'Invalid evidence query or cursor.',
  CORRUPT: 'Evidence check failed. Run visual-atlas verify locally for details.',
  NO_INDEX: 'This publication has no index. Use the legacy queries or rebuild with index enabled.',
}

export function readError(code) {
  return Object.assign(Error(messages[code]), { atlasCode: code, code })
}

// A queued cancellation releases its slot immediately. The underlying reader
// is responsible for propagating the same signal to I/O already in flight.
export function readQueue() {
  const pending = new Set()
  let active = 0
  function start() {
    while (pending.size && active < 4) {
      const item = pending.values().next().value
      pending.delete(item)
      item.signal?.removeEventListener('abort', item.cancel)
      active++
      Promise.resolve().then(item.work).then(item.resolve, item.reject).finally(() => {
        active--
        start()
      })
    }
  }
  return (work, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(readError('CANCELLED'))
    if (pending.size >= 128) return reject(readError('BUSY'))
    const item = { work, signal, resolve, reject, cancel() {
      if (pending.delete(item)) reject(readError('CANCELLED'))
    } }
    signal?.addEventListener('abort', item.cancel, { once: true })
    pending.add(item)
    start()
  })
}
