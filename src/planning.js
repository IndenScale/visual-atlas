import { contract, idOK } from './contract.js'
import { resolveScenarios } from './scenarios.js'
import { requirements } from './evidence.js'
import { pairs, validateModel } from './scope.js'
import { planPriors, applyPriors } from './priors.js'

// Presets describe candidates, never invent adapter data or turn a page action
// into a grant. A host can override every dimension before binding journeys.
export function presetConditions(preset, options = {}) {
  if (!['quick', 'standard', 'release'].includes(preset)) throw Error('Unknown planning preset')
  const wide = { width: 1440, height: 900 }
  const narrow = { width: 390, height: 844 }
  const release = preset === 'release'
  const defaults = {
    viewport: preset === 'quick' ? [wide] : release ? [wide, narrow, { width: 800, height: 900 }] : [wide, narrow],
    theme: preset === 'quick' ? ['light'] : ['light', 'dark'],
    locale: release ? ['zh-CN', 'de-DE'] : ['zh-CN'],
    reducedMotion: release ? [false, true] : [false],
    dataCondition: preset === 'quick' ? ['normal'] : release ? ['normal','empty','dense'] : ['normal','empty'],
    serviceCondition: release ? ['normal','slow','retry'] : ['normal'],
  }
  let rows = [{}]
  for (const key of Object.keys(options)) if (!Object.hasOwn(defaults, key)) throw Error('Unknown preset dimension')
  for (const [key, values] of Object.entries({ ...defaults, ...options })) {
    if (!Array.isArray(values) || !values.length || rows.length * values.length > 4096)
      throw Error('Invalid preset size')
    for (const value of values) {
      const valid = key === 'viewport'
        ? [value?.width, value?.height].every(n => Number.isSafeInteger(n) && n > 0 && n <= 16384)
        : key === 'reducedMotion' ? typeof value === 'boolean'
        : key === 'theme' ? ['light','dark'].includes(value) : idOK(value)
      if (!valid) throw Error('Invalid preset condition: ' + key)
    }
    rows = rows.flatMap(row => values.map(value => key === 'viewport'
      ? { ...row, width: value.width, height: value.height } : { ...row, [key]: value }))
  }
  return rows
}

function names(values) {
  if (!Array.isArray(values) || !values.every(idOK) || new Set(values).size !== values.length)
    throw Error('Expected a list of unique IDs')
  return new Set(values)
}

function prioritize(rows, strategy, preferred) {
  const pending = new Set(rows)
  const ordered = []
  const covered = new Set()
  function take(row, reason) {
    if (!pending.delete(row)) return
    ordered.push({ row, reason })
    for (const key of pairs(row)) covered.add(key)
  }
  for (const row of rows) if (row.required) take(row, 'required')
  for (const row of rows) if (preferred.has(row.id)) take(row, 'selected')
  if (strategy === 'all') for (const row of pending) take(row, 'remaining')
  if (strategy === 'pairwise') {
    // Remove a pair from every matching candidate once. Recounting all
    // pairs after every pick grows prohibitively expensive on large models.
    const owners = new Map(), scores = new Map()
    for (const row of pending) {
      const missing = pairs(row).filter(key => !covered.has(key))
      scores.set(row, missing.length)
      for (const key of missing) {
        if (!owners.has(key)) owners.set(key, [])
        owners.get(key).push(row)
      }
    }
    while (pending.size) {
      let best, score = 0
      for (const row of pending) {
        const gain = scores.get(row)
        if (gain > score) {
          best = row
          score = gain
        }
      }
      if (!best) break
      for (const key of pairs(best)) {
        for (const row of owners.get(key) ?? []) scores.set(row, scores.get(row) - 1)
        owners.delete(key)
      }
      take(best, 'pairwise')
    }
  }
  return ordered
}

// Cases are an independent finite inventory. Multiple executions of the
// same case bind to one row. Only the mapped journeys are subject to sampling.
export function planAtlas(options) {
  const { planning = {}, transitions = [], journeys = [] } = options
  const states = resolveScenarios(options)
  const explicit = (options.exploration?.mode ?? 'declared') === 'declared'
  contract(states, transitions, explicit ? options : {})
  const required = requirements(options.requirements)
  const forced = new Set([...required.journeys,
    ...(options.performance?.targets ?? []).flatMap(t => t.journey ? [t.journey] : [])])
  const blocked = []
  const priors = planning.priors === undefined ? undefined : planPriors(
    planning.priors, states, transitions, journeys, options.groups ?? options.publishOptions?.groups, forced, blocked,
  )
  const { preset, cases = [], maxCases = cases.length } = planning
  const strategy = planning.strategy ?? (planning.select ? 'explicit' : 'all')
  const must = names(planning.required ?? [])
  const preferred = names(planning.select ?? [])
  if (!Array.isArray(cases) || cases.length > 4096 || !Number.isSafeInteger(maxCases) || maxCases < 0 ||
      !['explicit','all','pairwise'].includes(strategy)) throw Error('Invalid planning budget or strategy')
  const ids = names(cases.map(c => c.id))
  for (const id of [...must, ...preferred]) if (!ids.has(id)) throw Error('Unknown planning case: ' + id)
  const constraints = planning.exclude ?? []
  if (!Array.isArray(constraints) || constraints.some(rule => !idOK(rule?.reason) ||
      !rule.when || !Object.keys(rule.when).length ||
      !Object.entries(rule.when).every(([key, value]) => idOK(value) &&
        cases.some(c => Object.hasOwn(c.dimensions ?? {}, key) && c.dimensions[key] === value))))
    throw Error('Invalid planning constraint')
  const candidates = cases.map(c => {
    if (!c.dimensions || typeof c.dimensions !== 'object' || Array.isArray(c.dimensions))
      throw Error('Expected case dimensions')
    const dimensions = Object.entries(c.dimensions ?? {}).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([axis, value]) => ({ axis, value }))
    const targets = [...names(c.journeys ?? [])]
    const required = must.has(c.id) || targets.some(id => forced.has(id))
    const excluded = constraints.find(rule => Object.entries(rule.when).every(([k,v]) => c.dimensions[k] === v))
    const unsupported = c.unsupported ?? excluded?.reason
    return { id: c.id, dimensions, journeys: targets, required,
      motionSteps: c.motionSteps ?? [], measurements: [...names(c.measurements ?? [])],
      selected: false, reason: unsupported !== undefined ? 'unsupported' : targets.length ? 'not-selected' : 'unmapped',
      ...(unsupported !== undefined && { unsupported }) }
  })
  const declared = names(journeys.map(j => j.id))
  const mapped = new Set()
  for (const row of candidates) for (const id of row.journeys) {
    if (!declared.has(id) || mapped.has(id)) throw Error('Missing or ambiguous journey binding: ' + id)
    mapped.add(id)
  }
  for (const row of candidates) if (row.reason !== 'not-selected' && (row.required || preferred.has(row.id)))
    blocked.push({ id: row.id, reason: row.reason })
  validateModel({ strategy, candidates, preset })
  if (strategy === 'pairwise' && candidates.some(row => row.dimensions.length < 2))
    throw Error('Pairwise planning needs at least two dimensions')
  if (preset === 'quick' && planning.impact?.journeys) {
    const { added = [], recaptured = [] } = planning.impact.journeys
    const affected = new Set([...added, ...recaptured].map(j => j.id ?? j))
    for (const c of candidates) if (c.journeys.some(id => affected.has(id))) preferred.add(c.id)
  }
  const ranking = prioritize(candidates.filter(c => c.reason === 'not-selected'), strategy, preferred)
  for (const [index, { row, reason }] of ranking.entries()) {
    row.selected = row.required || index < maxCases
    row.reason = row.selected ? reason : 'budget'
    if (row.required && index >= maxCases) blocked.push({ id: row.id, reason: 'required-over-budget' })
  }
  const model = { strategy, candidates, ...(preset && { preset }) }
  validateModel(model)
  const selected = new Set(candidates.flatMap(row => row.selected ? row.journeys : []))
  const active = journeys.filter(j => !mapped.has(j.id) || selected.has(j.id))
  if (priors) for (const row of priors.candidates) {
    const id = row.target?.journey
    if (id && mapped.has(id) && !selected.has(id)) row.status = 'not-selected'
  }
  const conditions = preset ? presetConditions(preset, planning.conditions) : []
  const missing = conditions.filter(row => !states.some(state =>
    Object.entries(row).every(([k,v]) => (state[k] ?? 'normal') === v)))
  const measurements = (options.performance?.targets?.length ?? 0) *
    ((options.performance?.repeats ?? 5) + (options.performance?.warmup ?? 0))
  return {
    model, maxCases, blocked, conditions, missing,
    ...(priors && { priors }),
    pending: candidates.filter(c => c.reason === 'unmapped').map(c => c.id),
    journeys: active.map(j => j.id),
    estimate: { states: states.length, edges: transitions.length, journeys: active.length, measurements,
      actions: transitions.length + active.reduce((n, j) => n + j.actions.length, 0),
      dynamicExploration: !explicit },
  }
}

export function applyPlan(options) {
  if ('sampling' in options) throw Error('Sampling results are assigned by the planner')
  if (options.planning === undefined) return options
  const plan = planAtlas(options)
  if (plan.blocked.length) throw Error('Blocked scenario plan: ' + JSON.stringify(plan.blocked))
  const selected = new Set(plan.journeys)
  const result = { ...options, journeys: (options.journeys ?? []).filter(j => selected.has(j.id)), sampling: plan.model }
  if (plan.priors) applyPriors(result, plan.priors)
  return result
}
