import { test, expect } from 'bun:test'
import { rejects } from 'node:assert/strict'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { ordersWithRetry } from './services.js'
import { buildAtlas } from '../src/build.js'
import { readExperience, readPerformance } from '../src/verify.js'
import { comparePerformance, queryPerformance } from '../src/performance-query.js'
import { encodePerformance, decodePerformance, performanceCoverage } from '../src/performance.js'
import { installMeter } from '../src/meter.js'
import { recorder } from '../src/waterfall.js'

const target = { id: 'retry', journey: 'orders-retry', readyDefinition: 'result-visible' }

test('steps retain independent clock, blocking task, failed attempt, background work and local trace', () =>
  ordersWithRetry(async ({ config, write, ok }) => {
    const html = await Bun.file(join(config.dist, 'index.html')).text()
    await write('dist/index.html', html.replace('const response =', `
      if (window.__atlasRead) {
        console.error('do not export private-text')
        void fetch('/background').catch(() => {})
      }
      const response =`).replace('heading.textContent = await response.text()', `
        if (window.__atlasRead && response.ok) {
          const until = performance.now() + 80
          while (performance.now() < until) {}
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
        }
        heading.textContent = await response.text()`))
    config.endpoints['/background'] = { ...ok, delayMs: 2000, background: true }
    config.performance = { trace: true, repeats: 1, targets: [target] }
    const { path, batchId } = await buildAtlas(config)
    const data = await readPerformance(path)
    const visual = await readExperience(path)
    const [sample] = data.results[0].samples
    expect(data).toMatchObject({ version: 2, batchId, trace: true })
    expect(sample).toMatchObject({ phase: 'measurement', round: 1, source: 'measured', status: 'ok' })
    expect(sample.executionId).not.toBe(visual.journeys[0].executionId)
    const [opened, retried, cancelled] = sample.steps
    expect(opened.network).toMatchObject({ requests: 2, errors: 1, pending: 1, background: 1, maxConcurrent: 2 })
    expect(opened.network.waterfall.find(r => !r.background)).toMatchObject({
      httpStatus: 503, status: 'error', sequence: 1, injectedDelayMs: 25, bodyBytes: 5,
    })
    expect(opened.network.console.some(c => c.type === 'error')).toBe(true)
    expect(retried.network.priorPending).toBe(1)
    expect(retried.network.waterfall.find(r => !r.background)).toMatchObject({
      relation: 'after-error', httpStatus: 200, status: 'complete', sequence: 2, injectedDelayMs: 40,
    })
    expect(retried.timeline.longTasks.events.some(e => e.durationMs >= 70)).toBe(true)
    expect(retried.timeline.frames.method).toBe('requestAnimationFrame')
    expect(retried.timeline.pageCLS.status).toBe('observed')
    expect(retried.readyMs).toBeGreaterThanOrEqual(115)
    expect(cancelled.timeline.marks).toEqual({ feedback: 'recorded', ready: 'recorded', content: 'missing' })
    expect(JSON.stringify(data)).not.toMatch(/hidden-secret|private-text|api\/preview|ok\.txt|private-revision/)
    expect(JSON.stringify(visual)).not.toMatch(/timeOriginMs|waterfall|injectedDelayMs|longTasks|private-text/)
    const query = (...args) => queryPerformance([...args,'--root',config.root])
    const result = await query('trace','--batch',batchId,'--observation',retried.observationId)
    expect(result.windows).toHaveLength(1)
    expect(result.windows[0]).toMatchObject({ step: 2, executionId: sample.executionId,
      browser: { clock: 'document-performance' }, router: { clock: 'host-monotonic' } })
    expect(result.windows[0].router.events.map(e => e.phase)).toContain('body')
    expect((await query('inspect','retry')).samples[0].steps[1].trace).toBeUndefined()
    expect(await query('budgets')).toEqual([])
    await rejects(query('trace','retry','--batch','other'), /batch/)
    await rejects(query('trace','retry','--observation',visual.journeys[0].steps[1].observationId), /matching/)
    await rejects(query('trace','--observation','bad','--observation','again'), /option/)
    const invalid = structuredClone(data)
    invalid.results[0].samples[0].steps[0].network.console[0].text = 'forbidden'
    expect(() => encodePerformance(invalid,'x')).toThrow('Invalid performance')
    visual.sampling.measurements[0].valid = 0
    expect(() => performanceCoverage(data,visual)).toThrow('experience graph')
  }), 30000)

test('a fully cached build remeasures strict targets and prior readings stay reference-only', () =>
  ordersWithRetry(async ({ config, error, ok }) => {
    error.delayMs = 120
    ok.delayMs = 130
    config.performance = {
      repeats: 5, warmup: 1, server: 'local', cacheState: 'fresh',
      targets: [{ ...target, workload: { revision: 'orders', layout: 'page' }, budgetMs: 1500, enforce: true }],
    }
    const first = await buildAtlas(config)
    const before = await readPerformance(config.root)
    const rows = before.results[0].samples
    expect(rows[0]).toMatchObject({ phase: 'warmup', round: 1 })
    expect(rows[1]).toMatchObject({ phase: 'measurement', round: 1 })
    expect(rows[1].steps[0].trace).toBeUndefined()
    expect(rows[1].steps[0].network.events).toBeUndefined()
    const query = (...args) => queryPerformance([...args, '--root', config.root])
    await rejects(query('trace','retry'), /No local/)
    const reference = await query('reference','retry','--batch',first.batchId)
    expect(reference).toMatchObject({ use: 'reference', newSamples: 0, eligibleForBudget: false,
      batchId: first.batchId, historical: { readyMs: { n: 5 } } })
    expect(reference.samples[1].at).toBe(rows[1].at)
    const next = await buildAtlas(config)
    expect(next).toMatchObject({ reusedStates: 3, reusedEdges: 3, reusedJourneys: 1 })
    expect(next.performance[0]).toMatchObject({ budget: 'passed', readyMs: { n: 5 } })
    const current = await readPerformance(config.root)
    expect(current.results[0].samples.every(s => !rows.some(r => r.executionId === s.executionId))).toBe(true)
    await rejects(query('reference','retry','--batch',first.batchId), /batch/)
    const changed = structuredClone(current)
    changed.injection = 'bad'
    expect(comparePerformance(before,changed)[0]).toMatchObject({ grade: 'incomparable', reasons: ['injection'] })
    changed.injection = current.injection
    changed.results[0].samples[1].source = 'reference'
    expect(() => encodePerformance(changed,'x')).toThrow('Invalid performance')
  }), 60000)

test('bounded route history distinguishes concurrent and repeated GETs without retaining raw addresses', () => {
  const network = recorder(true, 2)
  const req = { url: () => 'private-url', method: () => 'GET', resourceType: () => 'fetch' }
  const first = network.begin(req), concurrent = network.begin(req)
  first.finish(200, 10)
  concurrent.finish(200, 20)
  network.begin(req).finish(200, 15)
  network.note('log')
  const initial = network.snapshot()
  expect(initial).toMatchObject({ dropped: 1, requests: 3, maxConcurrent: 2, repeated: 2, bodyBytes: 45, console: [] })
  expect(initial.waterfall[1].relation).toBe('concurrent')
  expect(initial.eventsDropped).toBeGreaterThan(0)
  expect(JSON.stringify(initial)).not.toContain('private-url')
  network.arm()
  network.begin(req)
  expect(network.snapshot().waterfall[0].relation).toBe('repeat')
})

test('old performance reports retain original timestamps without synthesized execution metadata', () => {
  const hash = 'c'.repeat(64)
  const data = {
    version: 1, collector: hash, mode: 'build', revision: hash, repeats: 1, warmup: 0,
    environment: { browser: 'headless', platform: 'darwin', arch: 'arm64', os: 'local', cpu: 'x',
      cores: 1, memory: 1, locale: 'zh-CN', zone: 'Asia/Shanghai', devicePixelRatio: 1, reducedMotion: false },
    results: [{
      target: { id: 'home', state: 'home', readyDefinition: 'heading', enforce: false },
      path: [], definition: hash, viewport: { width: 320, height: 160, theme: 'light', pixelRatio: 1, touch: false },
      samples: [{ at: '2026-01-02T07:00:00.000Z', elapsedMs: 120, status: 'ok', steps: [{
        status: 'ok', startEpochMs: 1, observedMs: 30, feedbackMs: null, contentMs: null, readyMs: 20,
        network: { requests: 1, pending: 0, errors: 0, bodyBytes: 3, repeated: 0 },
      }] }],
    }],
  }
  expect(decodePerformance(encodePerformance(data, hash), hash)).toEqual(data)
  data.version = 2
  expect(() => encodePerformance(data, hash)).toThrow('Invalid performance')
})

test('cross-document input, missing callbacks, dropped intervals and page CLS have distinct semantics', () => {
  let frame
  const listeners = new Map()
  const page = { performance: { timeOrigin: 1000, now: () => 120,
    getEntriesByName: () => [], getEntriesByType: () => [], clearMarks() {} },
    addEventListener() {}, requestAnimationFrame: fn => { frame = fn },
    PerformanceObserver: class {
      static supportedEntryTypes = ['layout-shift']
      constructor(cb) { this.cb = cb }
      observe({ type }) { listeners.set(type, rows => this.cb({getEntries: () => rows})) }
      takeRecords() { return [] }
    },
  }
  page.window = page.top = page
  runInNewContext('(' + installMeter.toString() + ')({limit:3})', page)
  const initial = page.__atlasRead()
  expect(initial.timeline.frames.status).toBe('no-callback')
  expect(initial.timeline.longTasks.status).toBe('unsupported')
  expect(initial.status).toBe('unmeasured')
  frame(10)
  expect(page.__atlasRead().timeline.frames.status).toBe('insufficient')
  for (const t of [30,50,70]) frame(t)
  listeners.get('layout-shift')([
    { startTime: 25, value: .1, hadRecentInput: false },
    { startTime: 45, value: .4, hadRecentInput: true },
  ])
  const { frames, layoutShifts, pageCLS } = page.__atlasRead().timeline
  expect(frames).toMatchObject({ estimatedHz: 50, count: 3, dropped: 1 })
  expect(layoutShifts.count).toBe(2)
  expect(pageCLS.value).toBe(.1)
  page.__atlasArm('click')
  expect(page.__atlasRead(1000).status).toBe('no-input')
  expect(page.__atlasRead(2000).status).toBe('navigation')
})
