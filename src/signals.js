// Keep one pair of listeners while CLI, Vite and direct captures overlap.
// Vite's CLI can resend the same signal after releasing its command lock.
// Stay subscribed through cleanup, without changing the host's listeners.
const active = new Set()
function interrupt() {
  for (const controller of [...active]) controller.abort()
}

export async function withCaptureSignals(work) {
  const shutdown = new AbortController()
  if (!active.size) {
    process.on('SIGINT', interrupt)
    process.on('SIGTERM', interrupt)
  }
  active.add(shutdown)
  try {
    return await work(shutdown.signal)
  } finally {
    active.delete(shutdown)
    if (!active.size) {
      process.off('SIGINT', interrupt)
      process.off('SIGTERM', interrupt)
    }
  }
}
