import { z } from 'zod'
import { cpus, totalmem } from 'node:os'
import { randomUUID } from 'node:crypto'
import { fingerprint, journeyPlans } from './contract.js'
import { checkWindow, network, observationId, timeline, totals, trace } from './measurement.js'
import { scopeFields } from './scope.js'

const id = z.string().min(1).max(256).refine(s => !!s.trim())
const known = id.refine(s => !/^(unknown|unspecified|未知|不明|n\/a)$/i.test(s.trim()))
const number = z.number().nonnegative()
const count = z.int().nonnegative()
const workload = z.strictObject({
  revision: known, layout: known, records: count.optional(), bytes: count.optional(), page: count.optional(),
})
const common = {
  id, readyDefinition: known, workload: workload.optional(),
  budgetMs: number.optional(), enforce: z.boolean().default(false),
}
const target = z.union([
  z.strictObject({ ...common, state: id }),
  z.strictObject({ ...common, from: id, action: id }),
  z.strictObject({ ...common, journey: id }),
])
const settings = {
  repeats: z.int().min(1).max(100).default(5),
  warmup: z.int().min(0).max(10).default(0),
  server: known.optional(), cacheState: known.optional(),
}
const config = z.strictObject({ ...settings, trace: z.boolean().default(false), targets: z.array(target).min(1) })
const route = z.strictObject({ from: id, action: id, to: id })
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const observation = z.strictObject({
  status: z.enum(['ok','unmeasured','invalid-marks','no-input','navigation']),
  actionSource: z.enum(['browser','adapter']).optional(),
  inputType: z.enum(['click','press','type','tap','drag']).optional(),
  startEpochMs: number.optional(), observedMs: number.optional(),
  feedbackMs: number.nullable().optional(), contentMs: number.nullable().optional(),
  readyMs: number.nullable().optional(),
  navigation: z.strictObject({
    responseStartMs: number, domContentLoadedMs: number.nullable(),
    loadMs: number.nullable(), firstContentfulPaintMs: number.nullable(),
  }).optional(),
  network: totals,
})
const sample = z.strictObject({
  at: z.iso.datetime(), elapsedMs: number,
  status: z.enum(['ok','unmeasured','invalid-marks','no-input','navigation','failed','timeout']),
  failedStep: count.optional(), steps: z.array(observation),
})
const measured = sample.extend({
  executionId: z.uuid(), source: z.literal('measured'), phase: z.enum(['warmup','measurement']), round: z.int().positive(),
  steps: z.array(observation.extend({ network, timeline: timeline.optional(), trace: trace.optional(), observationId: hash })),
})
function report(version) {
  return z.strictObject({
    deploymentBuild: id.optional(), version: z.literal(version), collector: hash, mode: z.enum(['build','deployment']), revision: hash,
    ...(version === 2 && { batchId: z.uuid(), trace: z.boolean(), injection: hash, dataRevision: hash }),
    environment: z.strictObject({
      browser: id, platform: id, arch: id, os: id, cpu: id, cores: count, memory: count,
      locale: id, zone: id, devicePixelRatio: number, reducedMotion: z.boolean(),
      fixedTime: id.optional(), randomSeed: count.optional(),
    }),
    ...settings,
    results: z.array(z.strictObject({
      target, path: z.array(route), definition: hash,
      viewport: z.strictObject({
        width: count, height: count, pixelRatio: number, theme: id, touch: z.boolean(),
        scenarioId: hash.optional(), locale: id.optional(), timezoneId: id.optional(), reducedMotion: z.boolean().optional(),
      }),
      samples: z.array(version === 2 ? measured : sample),
    })).min(1),
  })
}
const reports = new Map([[1, report(1)], [2, report(2)]])

function outcome(steps) {
  return steps.find(s => s.status !== 'ok')?.status ?? 'ok'
}

function validate(value) {
  const invalid = () => { throw Error('Invalid performance evidence') }
  const parsed = reports.get(value?.version)?.safeParse(value)
  if (!parsed?.success) invalid()
  const data = parsed.data
  const ids = new Set()
  const executions = new Set()
  let traceBytes = 0
  for (const { target, path, samples } of data.results) {
    if (ids.has(target.id) || samples.length !== data.repeats + data.warmup) invalid()
    ids.add(target.id)
    if (target.state ? path.length : !path.length) invalid()
    if (target.from && (path.length !== 1 || path[0].from !== target.from || path[0].action !== target.action)) invalid()
    for (const [i, step] of path.entries()) if (i && path[i-1].to !== step.from) invalid()
    for (const [index, row] of samples.entries()) {
      if (data.version === 2) {
        if (executions.has(row.executionId) || row.phase !== (index < data.warmup ? 'warmup' : 'measurement') ||
            row.round !== (index < data.warmup ? index+1 : index-data.warmup+1)) invalid()
        executions.add(row.executionId)
      }
      if (['failed','timeout'].includes(row.status)) {
        if (row.steps.length || (row.failedStep ?? 0) > path.length) invalid()
        continue
      }
      if (row.failedStep !== undefined || row.steps.length !== (path.length || 1) || row.status !== outcome(row.steps)) invalid()
      for (const [i,step] of row.steps.entries()) {
        if (!!step.actionSource !== !!path.length || (step.actionSource === 'browser') !== !!step.inputType) invalid()
        if ((step.status === 'ok') !== (step.readyMs != null)) invalid()
        if (['ok','unmeasured'].includes(step.status) &&
          (step.startEpochMs == null || step.observedMs == null ||
           [step.feedbackMs, step.contentMs, step.readyMs].some(v => v === undefined || v > step.observedMs))) invalid()
        const n = step.network
        if (n.pending + n.errors > n.requests || n.repeated > n.requests) invalid()
        if (data.version === 2) {
          if (observationId(data.batchId, target.id, row, i) !== step.observationId) invalid()
          checkWindow(step, data.trace, invalid)
          if (data.trace) traceBytes += Buffer.byteLength(JSON.stringify([step.trace, n.events]))
          if (traceBytes > 4 * 1024 * 1024) throw Error('Local performance trace exceeds 4 MiB')
        }
      }
    }
  }
  return data
}

export function distribution(values) {
  const sorted = values.filter(Number.isFinite).sort((a,b) => a-b)
  const n = sorted.length
  if (!n) return { n }
  const middle = Math.floor(n/2)
  const median = (sorted[middle] + sorted[n-1-middle])/2
  const rank = p => sorted[Math.ceil(n*p)-1]
  return {
    n, min: sorted[0], median, max: sorted[n-1], q1: rank(.25), q3: rank(.75),
    ...(n >= 10 && { p90: rank(.9) }),
    ...(n >= 20 && { p95: rank(.95) }),
    ...(n >= 100 && { p99: rank(.99) }),
  }
}

export function summarize(data, result) {
  const { target, samples, path } = result
  const rows = samples.slice(data.warmup)
  const valid = rows.filter(s => s.status === 'ok')
  const readyMs = distribution(valid.map(row => row.steps.reduce((sum,s) => sum+s.readyMs,0)))
  const reasons = []
  if (data.mode !== 'build') reasons.push('deployment')
  if (!target.workload) reasons.push('workload')
  if (data.environment?.cpu === 'unknown') reasons.push('cpu')
  if (!data.server) reasons.push('server')
  if (!data.cacheState) reasons.push('cacheState')
  if (samples.some(s => s.status !== 'ok')) reasons.push('incomplete')
  if (readyMs.n < 5) reasons.push('samples')
  if (readyMs.n && readyMs.q3-readyMs.q1 > readyMs.median*.3) reasons.push('variation')
  const budget = target.budgetMs === undefined ? undefined
    : !readyMs.n ? 'unmeasured' : reasons.length ? 'inconclusive'
    : readyMs.median <= target.budgetMs ? 'passed' : target.enforce ? 'failed' : 'warning'
  return {
    ...target, readyMs, budget, reasons,
    counts: Object.fromEntries([...new Set(rows.map(s => s.status))].map(k => [k, rows.filter(s => s.status === k).length])),
    steps: Array.from({ length: path.length || 1 }, (_,i) => {
      const steps = rows.flatMap(row => row.steps[i] ?? [])
      return {
        ...path[i],
        feedbackMs: distribution(steps.map(s => s.feedbackMs)),
        contentMs: distribution(steps.map(s => s.contentMs)),
        readyMs: distribution(steps.map(s => s.readyMs)),
        requests: distribution(steps.map(s => s.network.requests)),
        bodyBytes: distribution(steps.map(s => s.network.bodyBytes)),
        longTaskCount: distribution(steps.map(s => s.timeline?.longTasks).filter(t => t && t.status !== 'unsupported').map(t => t.count)),
        frameIntervalMs: distribution(steps.flatMap(s => s.timeline?.frames.intervalsMs ?? [])),
      }
    }),
  }
}

export async function measurePerformance({ options, plan, environment, revision, collector, run, signal,
  deploymentBuild, mode = 'build', batchId = randomUUID(), injection = fingerprint([]) }) {
  const parsed = config.safeParse(options.performance)
  if (!parsed.success) throw Error('Invalid performance configuration at ' + parsed.error.issues[0].path.join('.'))
  const { targets, ...settings } = parsed.data
  const states = new Map(plan.scenarios.map(s => [s.id,s]))
  const journeys = journeyPlans(states, plan.transitions, options.journeys ?? [])
  const ids = new Set()
  const tasks = targets.map(target => {
    if (ids.has(target.id)) throw Error('Duplicate performance target')
    ids.add(target.id)
    if (target.enforce && (mode !== 'build' || target.budgetMs === undefined))
      throw Error('Enforcement requires a build and a budget')
    const journey = journeys.find(j => j.journey.id === target.journey)
    const scenario = journey?.scenario ?? states.get(target.state ?? target.from)
    const steps = journey?.steps ?? (target.state ? [] :
      [plan.transitions.find(e => e.from === target.from && e.action === target.action)])
    if (!scenario || scenario.discovered || steps.some(e => !e || e.discovered))
      throw Error('Performance requires declared states and actions: ' + target.id)
    const { width, height, pixelRatio, theme, touch, scenarioId, locale, timezoneId, reducedMotion } = scenario
    return {
      scenario, steps,
      result: {
        target, viewport: { width, height, pixelRatio, theme, touch, scenarioId, locale, timezoneId, reducedMotion },
        path: steps.map(({from,action,to}) => ({from,action,to})),
        definition: fingerprint([scenario, steps, target.readyDefinition]), samples: [],
      },
    }
  })
  for (const { scenario, steps, result } of tasks) {
    for (let i=0; i<settings.warmup+settings.repeats; i++) {
      signal.throwIfAborted()
      const job = { scenario, steps, measuring: true, trace: settings.trace, executionId: randomUUID() }
      const at = new Date().toISOString(), start = performance.now()
      const observation = await run(job)
      const row = { ...observation, at, source: 'measured', executionId: job.executionId,
        phase: i < settings.warmup ? 'warmup' : 'measurement',
        round: i < settings.warmup ? i+1 : i-settings.warmup+1, elapsedMs: performance.now()-start }
      row.steps.forEach((step, index) => {
        step.observationId = observationId(batchId, result.target.id, row, index)
      })
      result.samples.push(row)
    }
  }
  const cpu = cpus()
  const data = validate(JSON.parse(JSON.stringify({
    version: 2, batchId, injection, dataRevision: fingerprint(options.dataRevision ?? null),
    collector, mode, deploymentBuild, revision, ...settings,
    environment: { ...environment, cpu: cpu[0]?.model || 'unknown', cores: cpu.length, memory: totalmem() },
    results: tasks.map(t => t.result),
  })))
  for (const result of data.results) {
    const { enforce, id, budget, reasons, readyMs } = summarize(data,result)
    if (enforce && budget !== 'passed')
      throw Error('Performance budget ' + id + ': ' + budget + ' (' + (reasons.join(', ') || readyMs.median + ' ms') + ')')
  }
  return data
}

export function encodePerformance(data, experienceHash) {
  validate(data)
  const packet = JSON.stringify({ data, experienceHash, digest: fingerprint([data, experienceHash]) })
  if (Buffer.byteLength(packet) > 64 * 1024 * 1024) throw Error('Performance evidence exceeds 64 MiB')
  return packet
}

export function decodePerformance(bytes, hash) {
  let packet
  try { packet = JSON.parse(bytes) } catch { throw Error('Invalid performance JSON') }
  if (!packet?.data || packet.experienceHash !== hash || packet.digest !== fingerprint([packet.data,hash]))
    throw Error('Performance evidence mismatch')
  return validate(packet.data)
}

// A standalone edge never substitutes for a continuous step, even when its
// endpoints and action match. Bind every successful input to its visual proof.
export function performanceCoverage(data, packet) {
  const states = new Map(packet.states.map(s => [s.id, s]))
  const key = e => JSON.stringify([e.from,e.action,e.to])
  const edges = new Map(packet.edges.map(e => [key(e), e]))
  const journeys = new Map(packet.journeys.map(j => [j.id, j]))
  const missing = {
    states: new Set(states.keys()), edges: new Set(edges.keys()), journeys: new Set(journeys.keys()),
  }
  const incomplete = []
  function requireMatch(value) {
    if (!value) throw Error('Performance evidence does not match the experience graph')
  }
  if (data.version === 2) requireMatch(data.batchId === packet.batchId && !!packet.sampling)
  if (packet.sampling)
    requireMatch(fingerprint(scopeFields(null, data).sampling.measurements) === fingerprint(packet.sampling.measurements))
  for (const field of ['browser','locale','zone','reducedMotion'])
    requireMatch(data.environment[field] === packet.environment[field])
  for (const result of data.results) {
    const { target, path, samples, viewport } = result
    const state = states.get(target.state ?? path[0]?.from)
    requireMatch(state?.verified)
    for (const field of ['width','height','theme','pixelRatio'])
      requireMatch(state.fidelity[field] === viewport[field])
    if (packet.schemaVersion === 2) {
      requireMatch(state.scenarioId === viewport.scenarioId)
      for (const field of ['touch', 'locale', 'timezoneId', 'reducedMotion'])
        requireMatch(state.fidelity[field] === viewport[field])
    }
    let steps
    if (target.state) {
      missing.states.delete(target.state)
      steps = []
    } else if (target.journey) {
      const journey = journeys.get(target.journey)
      requireMatch(journey?.verified)
      missing.journeys.delete(target.journey)
      steps = journey.steps
    } else {
      const id = key(path[0])
      missing.edges.delete(id)
      steps = [edges.get(id)]
    }
    requireMatch(path.length === steps.length)
    for (const [i, proof] of steps.entries()) {
      requireMatch(proof?.verified && key(path[i]) === key(proof))
      for (const sample of samples) {
        const observed = sample.steps[i]
        if (observed) requireMatch(proof.actionSource === observed.actionSource && proof.inputType === observed.inputType)
      }
    }
    const summary = summarize(data,result)
    if (summary.reasons.includes('incomplete')) incomplete.push({
      id: target.id, counts: summary.counts,
      warmupFailures: samples.slice(0,data.warmup).filter(row => row.status !== 'ok').length,
    })
  }
  return {
    configured: data.results.length,
    incomplete,
    unconfigured: {
      states: [...missing.states],
      edges: [...missing.edges].map(id => {
        const { from, action, to } = edges.get(id)
        return { from, action, to }
      }),
      journeys: [...missing.journeys],
    },
  }
}
