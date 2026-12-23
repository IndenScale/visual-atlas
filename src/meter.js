// Executed in the isolated measurement document. Only numeric readings and
// fixed categories cross the boundary. Never serialize PerformanceEntry
// directly: names, attribution and sources may contain private information.
export function installMeter({ trace = false, limit = 128 } = {}) {
  if (window !== window.top) return
  const clock = performance
  let start = 0, armed
  const buffers = [], observers = []
  function buffer() {
    const rows = []
    const series = {
      rows, dropped: 0,
      add(value) {
        if (rows.length < limit) rows.push(value)
        else series.dropped++
      },
      reset() { rows.length = series.dropped = 0 },
    }
    buffers.push(series)
    return series
  }

  // The page score uses all non-input shifts since navigation. Its session
  // windows are independent of action boundaries and the capped event list.
  let score = 0, running = 0, first = 0, previous = 0, incomplete = false
  function updateScore(entry) {
    if (entry.hadRecentInput) return
    const at = entry.startTime
    if (at - previous >= 1000 || at - first >= 5000 || !running) {
      first = at
      running = 0
    }
    previous = at
    running += entry.value
    score = Math.max(score, running)
  }
  function watch(type, target) {
    if (!window.PerformanceObserver?.supportedEntryTypes?.includes(type)) return false
    function record(entries, dropped = 0) {
      target.dropped += dropped
      if (type === 'layout-shift' && dropped) incomplete = true
      for (const entry of entries) {
        if (type === 'layout-shift') updateScore(entry)
        if (start === null || entry.startTime < start) continue
        const atMs = entry.startTime - start
        if (type === 'layout-shift') target.add({ atMs, value: entry.value, recentInput: entry.hadRecentInput })
        else if (type === 'longtask') target.add({ atMs, durationMs: entry.duration })
        else target.add({ atMs, durationMs: entry.duration, type })
      }
    }
    const observer = new PerformanceObserver((list, _, options) =>
      record(list.getEntries(), options?.droppedEntriesCount))
    observer.observe({ type, buffered: true })
    observers.push(() => record(observer.takeRecords()))
    return true
  }
  const tasks = buffer(), shifts = buffer(), frames = buffer(), details = buffer()
  const tasksSupported = watch('longtask', tasks)
  const shiftsSupported = watch('layout-shift', shifts)
  const sources = trace ? ['paint', 'event', 'long-animation-frame'].filter(type => watch(type, details)) : []
  function onFrame(at) {
    if (start !== null && at >= start) frames.add(at - start)
    requestAnimationFrame(onFrame)
  }
  requestAnimationFrame(onFrame)
  for (const type of ['pointerdown', 'keydown', 'beforeinput']) {
    addEventListener(type, event => {
      if (event.isTrusted && armed?.includes(type)) {
        start = clock.now()
        armed = null
      }
    }, true)
  }
  window.__atlasArm = type => {
    for (const flush of observers) flush()
    for (const sample of buffers) sample.reset()
    start = null
    armed = type === 'type' ? ['keydown', 'beforeinput']
      : type === 'press' ? ['keydown'] : ['pointerdown']
    for (const name of ['feedback', 'content', 'ready']) clock.clearMarks('atlas:' + name)
    return clock.timeOrigin
  }
  window.__atlasAdapterStart = () => {
    armed = null
    start = clock.now()
  }
  window.__atlasRead = origin => {
    if (origin !== undefined && origin !== clock.timeOrigin) return { status: 'navigation' }
    if (start === null || (origin !== undefined && start === 0)) return { status: 'no-input' }
    for (const flush of observers) flush()
    const now = clock.now()
    const marks = {}
    const elapsed = name => {
      const events = clock.getEntriesByName('atlas:' + name, 'mark')
      marks[name] = !events.length ? 'missing'
        : events.length !== 1 || events[0].startTime < start || events[0].startTime > now ? 'invalid' : 'recorded'
      return marks[name] === 'recorded' ? events[0].startTime - start : null
    }
    const feedbackMs = elapsed('feedback'), contentMs = elapsed('content'), readyMs = elapsed('ready')
    const invalid = Object.values(marks).includes('invalid')
    const nav = clock.getEntriesByType('navigation')[0]
    const navigation = origin === undefined && nav ? {
      responseStartMs: nav.responseStart,
      domContentLoadedMs: nav.domContentLoadedEventEnd || null,
      loadMs: nav.loadEventEnd || null,
      firstContentfulPaintMs: clock.getEntriesByName('first-contentful-paint', 'paint')[0]?.startTime ?? null,
    } : undefined
    const events = (series, supported) => ({
      status: !supported ? 'unsupported' : series.rows.length ? 'sampled' : 'none-observed',
      count: series.rows.length, dropped: series.dropped, events: series.rows,
    })
    const offsets = frames.rows
    const sampled = offsets.length >= 3 && offsets.at(-1) > offsets[0]
    const timeline = {
      clock: 'document-performance', timeOriginMs: clock.timeOrigin, startMs: start,
      marks,
      frames: {
        method: 'requestAnimationFrame', count: offsets.length, dropped: frames.dropped,
        status: sampled ? 'sampled' : offsets.length ? 'insufficient' : 'no-callback',
        firstMs: offsets[0] ?? null, intervalsMs: offsets.slice(1).map((t,i) => t - offsets[i]),
        ...(sampled && { estimatedHz: (offsets.length - 1) * 1000 / (offsets.at(-1) - offsets[0]) }),
      },
      longTasks: events(tasks, tasksSupported),
      layoutShifts: events(shifts, shiftsSupported),
      pageCLS: { status: !shiftsSupported ? 'unsupported' : incomplete ? 'partial' : 'observed',
        value: shiftsSupported ? score : null },
    }
    return {
      status: invalid ? 'invalid-marks' : readyMs === null ? 'unmeasured' : 'ok',
      startEpochMs: clock.timeOrigin + start, observedMs: now - start,
      feedbackMs, contentMs, readyMs: invalid ? null : readyMs, navigation, timeline,
      ...(trace && { trace: { sources, events: details.rows, dropped: details.dropped } }),
    }
  }
}
