// Pure projections, also used by graph-only clients. Coverage is counted by
// distinct model coordinates, never by the number of observations.
export function pairs(row) {
  const keys = []
  for (const [i, a] of row.dimensions.entries())
    for (const b of row.dimensions.slice(i + 1)) keys.push(JSON.stringify([a.axis,a.value,b.axis,b.value]))
  return keys
}
const id = s => typeof s === 'string' && !!s.trim() && s.length <= 256
const unique = rows => new Set(rows).size === rows.length
const error = () => { throw Error('Invalid sampling contract') }

export function validateModel({ candidates, strategy, preset, measurements = [] }) {
  if (!['all','pairwise','explicit'].includes(strategy) ||
      (preset !== undefined && !['quick','standard','release'].includes(preset)) ||
      !Array.isArray(candidates) || candidates.length > 4096 ||
      !unique(candidates.map(c => c.id)) || !unique(candidates.flatMap(c => c.journeys)) ||
      !unique(measurements.map(t => t.id))) error()
  const seen = new Set()
  const axes = candidates[0]?.dimensions.map(d => d.axis)
  for (const row of candidates) {
    const { dimensions, motionSteps, reason, selected, journeys, unsupported } = row
    const key = JSON.stringify(dimensions.map(d => d.value))
    if (!id(row.id) || !dimensions.length || dimensions.length > 16 || seen.has(key) ||
        dimensions.length !== axes.length ||
        dimensions.some(({axis,value},i) => !id(axis) || !id(value) || axes[i] !== axis || (i && axes[i-1] >= axis)) ||
        !journeys.every(id) || !row.measurements.every(id) || !unique(row.measurements) ||
        !Array.isArray(motionSteps) || !unique(motionSteps) || motionSteps.some(n => !Number.isSafeInteger(n) || n < 1) ||
        (unsupported !== undefined && !id(unsupported)) ||
        (reason === 'unsupported') !== !!unsupported ||
        (!unsupported && (reason === 'unmapped') !== !journeys.length) ||
        selected !== ['required','selected','remaining','pairwise'].includes(reason) ||
        (selected && row.required !== (reason === 'required'))) error()
    seen.add(key)
  }
  for (const row of measurements) if (row.valid > row.attempts) error()
}

// Raw readings and host workload labels stay in performance.json.
export function scopeFields(model, report) {
  if (!model && !report) return {}
  const measurements = report?.results.map(({ target, viewport, samples }) => {
    const rows = samples.slice(report.warmup)
    return { id: target.id, scenarioId: viewport.scenarioId,
      ...(target.journey && { journey: target.journey }),
      attempts: rows.length, valid: rows.filter(s => s.status === 'ok').length }
  }) ?? []
  return { sampling: { ...(model ?? { strategy: 'all', candidates: [] }), measurements } }
}

const ratio = (covered, total) => ({ covered, total, rate: total ? covered / total : null })
function tally(rows, ok, key = item => item.id) {
  const missing = rows.filter(r => !ok(r)).map(key)
  return { ...ratio(rows.length - missing.length, rows.length), missing }
}
function movie(step) {
  return step?.verified && step.motion && step.clip && step.previewFrames?.length >= 2 &&
    step.previewFrames.every(f => f.src)
}

export function scopeReport(packet) {
  const { states, edges, journeys, sampling, coverage, skipped = [] } = packet
  const { measurements = [], candidates = [] } = sampling ?? {}
  const reused = new Set((packet.revalidations ?? []).map(r => r.observationId))
  const sessions = new Map(journeys.map(j => [j.id, j]))
  const readings = new Map(measurements.map(t => [t.id, t]))
  const valid = candidates.filter(row => !row.unsupported)
  const covered = new Set(), possible = new Set()
  const rows = candidates.map(row => {
    const runs = row.journeys.map(id => sessions.get(id)).filter(Boolean)
    const missing = []
    for (const j of runs) {
      if (!j.verified || !j.steps.length || j.steps.some(s => !s.verified || !s.before || !s.after))
        missing.push({ journey: j.id, kind: 'journey' })
      for (const step of row.motionSteps) if (!movie(j.steps[step-1])) missing.push({ journey: j.id, kind: 'motion', step })
    }
    for (const id of row.measurements) {
      const t = readings.get(id)
      if (!t || !runs.some(j => j.id === t.journey) || !t.valid || t.valid !== t.attempts)
        missing.push({ id, kind: t ? 'incomplete-measurement' : 'unconfigured' })
    }
    const status = row.unsupported ? 'unsupported' : !row.journeys.length ? 'unconfigured' : !runs.length
      ? 'not-executed' : missing.length || runs.length !== row.journeys.length ? 'missing-evidence' : 'complete'
    if (!row.unsupported) for (const key of pairs(row)) {
      possible.add(key)
      if (status === 'complete') covered.add(key)
    }
    const fresh = runs.filter(j => j.steps.every(s => !reused.has(s.observationId))).length
    return { ...row, status, executions: runs.length, fresh, missing }
  })
  const complete = row => row.status === 'complete'
  const executed = rows.filter(r => r.executions && !r.unsupported)
  const byScenario = (packet.scenarios ?? [{ id: null }]).map(({ id }) => {
    const belongs = x => (x.scenarioId ?? null) === id
    const points = states.filter(belongs), links = edges.filter(belongs)
    const paths = journeys.filter(belongs), timings = measurements.filter(belongs)
    const required = coverage.requirements
    const key = ({ from, action, to }) => ({ from, action, to })
    const recording = links.filter(e => e.motion).map(e => ({ ...e, target: key(e) }))
    for (const j of paths) for (const [i,step] of j.steps.entries())
      if (step.motion) recording.push({ ...step, target: { journey: j.id, step: i+1 } })
    return {
      scenarioId: id,
      states: tally(points, s => s.verified && s.image),
      reachable: tally(points, s => ['computed','entry'].includes(s.reachability)),
      edges: tally(links, e => e.verified && e.before && e.after, key),
      journeys: tally(paths, j => j.verified),
      motion: tally(recording, movie, r => r.target),
      measurements: tally(timings, t => t.valid && t.valid === t.attempts),
      requirements: {
        states: tally(points.filter(p => required.states.includes(p.id)), s => s.verified),
        reachable: tally(points.filter(p => required.reachable.includes(p.id)), s => ['computed','entry'].includes(s.reachability)),
        edges: tally(links.filter(e => required.edges.some(r => r.from === e.from && r.action === e.action && r.to === e.to)), e => e.verified, key),
        journeys: tally(paths.filter(p => required.journeys.includes(p.id)), j => j.verified),
      },
      conflicts: links.filter(e => e.unresolved).map(key),
      skipped: skipped.filter(item => points.some(p => p.id === item.from)),
    }
  })
  return {
    inventory: candidates.length ? 'declared' : 'unknown',
    combinations: ratio(rows.filter(complete).length, candidates.length ? valid.length : null),
    plan: tally(rows.filter(r => r.selected), complete),
    required: tally(rows.filter(r => r.required), complete),
    pairwise: ratio(covered.size, candidates.length ? possible.size : null),
    executed: executed.length, executions: executed.reduce((n,row) => n + row.executions, 0),
    freshExecutions: executed.reduce((n,row) => n + row.fresh, 0),
    cases: rows, measurements, byScenario,
  }
}

export function assertScope(packet) {
  if (!packet.sampling) return
  validateModel(packet.sampling)
  const report = scopeReport(packet)
  for (const row of report.cases) {
    if (!!row.executions !== row.selected || (row.required && !row.selected) ||
        (row.selected && row.status !== 'complete'))
      throw Error('Missing required scenario evidence: ' + row.id)
  }
  for (const m of report.measurements) {
    if (!packet.scenarios.some(s => s.id === m.scenarioId) ||
        (m.journey && !packet.journeys.some(j => j.id === m.journey && j.scenarioId === m.scenarioId))) error()
  }
}
