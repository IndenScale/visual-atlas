import { isDeepStrictEqual as equal } from 'node:util'
import { readPerformance } from './verify.js'
import { summarize } from './performance.js'

export function comparePerformance(before, after) {
  const index = data => new Map(data.results.map(r => [r.target.id, r]))
  const a = index(before), b = index(after)
  return [...new Set([...a.keys(), ...b.keys()])].map(id => {
    const left = a.get(id), right = b.get(id)
    if (!left || !right) return { id, grade: 'incomparable', reasons: [left ? 'removed' : 'added'] }
    const reasons = []
    for (const key of ['mode','version','collector','environment','server','cacheState','repeats','warmup',
      'trace','injection','dataRevision'])
      if (!equal(before[key],after[key])) reasons.push(key)
    for (const key of ['path','definition','viewport'])
      if (!equal(left[key],right[key])) reasons.push(key)
    for (const key of ['state','journey','workload','readyDefinition'])
      if (!equal(left.target[key],right.target[key])) reasons.push(key)
    const old = summarize(before,left), current = summarize(after,right)
    const grade = reasons.length ? 'incomparable'
      : old.reasons.length || current.reasons.length ? 'partially-comparable' : 'comparable'
    const baselineMs = old.readyMs.median, currentMs = current.readyMs.median
    const deltaMs = currentMs - baselineMs
    return {
      id, grade, baselineMs, currentMs,
      reasons: [...new Set([...reasons,...old.reasons,...current.reasons])],
      ...(grade === 'comparable' && {
        deltaMs, changeRatio: baselineMs ? deltaMs / baselineMs : null,
      }),
    }
  })
}

const limitations = [
  'Business milestones are host marks, not compositor timestamps.',
  'Requests include background activity during the observation window. Body bytes exclude headers and do not measure wire traffic.',
  'Fresh routed contexts have no HTTP cache. Server and cache state are host declarations. Background load is unknown.',
  'Journey ready time sums step waits. Elapsed time includes preparation and automation.',
  'Frame callback intervals estimate browser scheduling only. Page CLS is cumulative through the observation.',
  'Request times use a separate host clock. Injected endpoint delays are local waits.',
]

function withoutTrace(result) {
  return { ...result, samples: result.samples.map(sample => ({
    ...sample, steps: sample.steps.map(({ trace, network: { events, eventsDropped, ...network }, ...step }) =>
      ({ ...step, network })),
  })) }
}

function readTrace(data, id, observation) {
  if (!data.trace) throw Error('No local performance trace in this batch')
  const windows = []
  for (const { target, samples } of data.results) {
    if (id && id !== target.id) continue
    for (const { at, round, phase, executionId, steps } of samples) {
      for (const [i, step] of steps.entries()) {
        if (observation && observation !== step.observationId) continue
        const { observationId, status, timeline, trace, network } = step
        windows.push({
          target: target.id, step: i+1, at, phase, round, executionId, observationId, status,
          browser: trace ? { ...trace, clock: timeline.clock, timeOriginMs: timeline.timeOriginMs,
            startMs: timeline.startMs, observedMs: step.observedMs } : null,
          router: { clock: network.clock, beginMs: network.beginMs, observedMs: network.observedMs,
            events: network.events, dropped: network.eventsDropped },
        })
      }
    }
  }
  if (!windows.length) throw Error('No matching measurement in this batch')
  return { mode: data.mode, batchId: data.batchId, windows }
}

export function performanceQuery(data, command, id, { batch, observation } = {}) {
  if (batch !== undefined && data.batchId !== batch) throw Error('Performance batch changed or unavailable')
  if (command === 'trace') return readTrace(data, id, observation)
  const origin = {
    version: data.version, mode: data.mode, batchId: data.batchId ?? null, revision: data.revision,
    injection: data.injection ?? null, dataRevision: data.dataRevision ?? null,
    traceEnabled: data.trace ?? false, collector: data.collector,
  }
  if (command === 'environment') {
    const { environment, server, cacheState, repeats, warmup } = data
    return { ...origin, deploymentBuild: data.deploymentBuild ?? null, environment, server: server ?? null,
      cacheState: cacheState ?? null, repeats, warmup, limitations }
  }
  if (command === 'inspect' || command === 'reference') {
    const result = data.results.find(r => r.target.id === id)
    if (!result) throw Error('Unknown performance target')
    const original = withoutTrace(result)
    const metadata = { ...origin, environment: data.environment, warmup: data.warmup, repeats: data.repeats,
      server: data.server ?? null, cacheState: data.cacheState ?? null }
    if (command === 'reference') {
      const { readyMs, counts, reasons } = summarize(data,result)
      return { ...metadata, use: 'reference', newSamples: 0, eligibleForBudget: false,
        historical: { readyMs, counts, reasons }, ...original }
    }
    return { ...metadata, summary: summarize(data,result), ...original }
  }
  const rows = data.results.map(r => summarize(data,r))
  if (command === 'budgets') return rows.filter(r => r.budget)
  if (command === 'slowest') return rows.filter(r => r.readyMs.n)
    .sort((a,b) => b.readyMs.median - a.readyMs.median).slice(0,10)
  if (command !== 'summary') throw Error('Unknown performance query')
  return { ...origin, repeats: data.repeats, warmup: data.warmup, results: rows, limitations }
}

export async function queryPerformance(args) {
  if (args[0] === 'compare' && args.length === 3)
    return comparePerformance(await readPerformance(args[1]), await readPerformance(args[2]))
  const flags = {}
  const words = []
  for (let i=0; i<args.length; i++) {
    const arg = args[i]
    if (arg === '--json') continue
    if (!arg.startsWith('--')) { words.push(arg); continue }
    const match = /^--(root|batch|observation)(?:=(.*))?$/.exec(arg)
    if (!match || Object.hasOwn(flags, match[1])) throw Error('Invalid performance option')
    const value = match[2] ?? args[++i]
    if (!value || value.startsWith('--')) throw Error('Missing performance option')
    flags[match[1]] = value
  }
  const { root, batch, observation } = flags
  const [command = 'summary', id] = words
  if (command === 'coverage' && words.length === 1 && !observation && !batch) return readPerformance(root, true)
  if ((observation && command !== 'trace') ||
      (command === 'trace' ? words.length > 2 || (!id && !observation)
        : ['inspect','reference'].includes(command) ? words.length !== 2 : words.length > 1) ||
      !['summary','inspect','slowest','environment','budgets','reference','trace'].includes(command))
    throw Error('Invalid performance query')
  return performanceQuery(await readPerformance(root),command,id,{ batch, observation })
}
