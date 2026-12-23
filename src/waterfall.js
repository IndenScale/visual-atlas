// One recorder per measured session. Each window is frozen when read.
// Later completions never rewrite earlier steps. An ordinal links attempts
// across steps, without exposing the URL or even its hash to the consumer.
const kinds = new Set(['document','script','stylesheet','image','font','xhr','fetch','media'])
export function recorder(trace = false, limit = 128) {
  const seen = new Map()
  const epoch = performance.now()
  let pending = 0, serial = 0, active
  function arm() {
    active = {
      beginMs: performance.now() - epoch, priorPending: pending, maxConcurrent: pending,
      requests: 0, pending: 0, errors: 0, bodyBytes: 0, repeated: 0, background: 0,
      waterfall: [], dropped: 0, console: [], consoleDropped: 0,
      ...(trace && { events: [], eventsDropped: 0 }),
    }
  }
  const time = () => Math.max(0, performance.now() - epoch - active.beginMs)
  function event(id, phase) {
    if (!trace) return
    if (active.events.length < limit) active.events.push({ id, phase, atMs: time() })
    else active.eventsDropped++
  }
  function begin(request, endpoint) {
    const window = active
    const get = request.method() === 'GET'
    const previous = get ? seen.get(request.url()) : undefined
    const kind = request.resourceType()
    const row = {
      id: ++serial, startMs: time(), type: kinds.has(kind) ? kind : 'other', status: 'pending',
      background: !!endpoint?.background, injectedDelayMs: endpoint?.delayMs ?? 0,
      ...(endpoint && { sequence: endpoint.position }),
      ...(previous && {
        previous: previous.id,
        relation: previous.status === 'pending' ? 'concurrent'
          : previous.status === 'error' ? 'after-error' : 'repeat',
      }),
    }
    if (get) seen.set(request.url(), row)
    if (previous) window.repeated++
    if (row.background) window.background++
    window.requests++
    window.pending++
    window.maxConcurrent = Math.max(window.maxConcurrent, ++pending)
    if (window.waterfall.length < limit) window.waterfall.push(row)
    else window.dropped++
    event(row.id, 'start')
    return {
      headers() { event(row.id, 'headers') },
      finish(status, size) {
        pending--
        window.pending--
        window.bodyBytes += size
        const failed = status >= 400
        if (failed) window.errors++
        row.status = failed ? 'error' : 'complete'
        row.httpStatus = status
        row.endMs = performance.now() - epoch - window.beginMs
        row.bodyBytes = size
        event(row.id, failed ? 'error' : 'body')
      },
    }
  }
  function note(type) {
    if (!['error','warning'].includes(type)) return
    if (active.console.length < limit) active.console.push({ type, atMs: time() })
    else active.consoleDropped++
  }
  arm()
  return {
    arm, begin, note,
    snapshot() {
      return structuredClone({ ...active, clock: 'host-monotonic', observedMs: time(), pendingAtEnd: pending })
    },
  }
}
