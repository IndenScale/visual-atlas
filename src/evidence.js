import { traversable } from './paths.js'
import { assertScope } from './scope.js'

// This module is also used by clients that have no browser, local file system
// or access to capture configuration. Keep the protocol strictly data-only.
// Unversioned driver graphs have no capture provenance. Preserve the legacy
// representation for those inputs rather than fabricating a v2 observation.
export function protocolVersion(value) {
  if (value !== 1 && value !== 2) throw Error('Unknown evidence protocol version')
  return value
}

const id = (value) => typeof value === 'string' && value.trim().length > 0 && value.length <= 256
const edgeKey = (e) => JSON.stringify([e.from, e.action, e.to])
const edgeRef = ({ from, action, to }) => ({ from, action, to })
const keys = ['states', 'edges', 'journeys', 'reachable']

export function requirements(value = {}) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !keys.includes(key))
  )
    throw Error('Invalid coverage requirements')
  const result = {}
  for (const key of keys) {
    const items = value[key] === undefined ? [] : value[key]
    if (!Array.isArray(items)) throw Error('Expected requirements.' + key + ' to be an array')
    if (key === 'edges') {
      result.edges = items.map((item) => {
        if (!id(item?.from) || !id(item.action) || !id(item.to)) throw Error('Invalid required edge')
        return edgeRef(item)
      })
    } else {
      for (const item of items) if (!id(item)) throw Error('Invalid ID in requirements.' + key)
      result[key] = [...items]
    }
  }
  return result
}

export function coverageReport({ states, edges, journeys = [], schemaVersion }, required) {
  const contract = requirements(required)
  const observed = new Set(
    states.filter((s) => s.verified === true && s.observedId === (schemaVersion === 2 ? s.businessId : s.id)).map((s) => s.id),
  )
  const measured = new Set(edges.filter(traversable).map(edgeKey))
  const continuous = new Set(journeys.filter((j) => j.verified === true).map((j) => j.id))
  const ids = (status) => states.filter((s) => s.reachability === status).map((s) => s.id)
  const computed = ids('computed')
  const reachable = new Set([...ids('entry'), ...computed])
  const missing = {
    missingStates: contract.states.filter((id) => !observed.has(id)),
    missingEdges: contract.edges.filter((e) => !measured.has(edgeKey(e))),
    missingJourneys: contract.journeys.filter((id) => !continuous.has(id)),
    missingReachable: contract.reachable.filter((id) => !observed.has(id) || !reachable.has(id)),
  }
  return {
    requirements: contract,
    requirementsMet: Object.values(missing).every((items) => items.length === 0),
    ...missing,
    computed,
    unreachable: ids('unreachable'),
    unknown: ids('unknown'),
    unverifiedStates: states.filter((s) => !observed.has(s.id)).map((s) => s.id),
    unverifiedEdges: edges.filter((e) => !traversable(e)).map(edgeRef),
    verifiedJourneyIds: [...continuous],
  }
}

export function enforceCoverage(coverage) {
  if (coverage.requirementsMet) return
  const missing = Object.fromEntries(
    Object.entries(coverage).filter(([name, items]) => name.startsWith('missing') && items.length),
  )
  throw Error('Unmet coverage requirements: ' + JSON.stringify(missing))
}

const budgetReasons = new Set(['depth-limit', 'action-limit', 'state-limit'])
const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
export function safeSkipped(skipped = [], v2 = false) {
  return skipped.map(({ from, reason, action, arrival }) => {
    if (!id(from)) throw Error('Missing skipped-action source')
    // An unapproved candidate can contain arbitrary page content.
    if (!budgetReasons.has(reason) && !(v2 && reason === 'identity-conflict' && digest(arrival)))
      return { from, reason: 'not-allowed' }
    return { from, reason, ...(id(action) && { action }), ...(v2 && digest(arrival) && { arrival }) }
  })
}

export function explorationInfo(summary, v2 = false) {
  if (!summary || summary.mode === 'declared') return { mode: 'declared' }
  const { mode, limits, complete, states, edges, probes } = summary
  const { maxDepth, maxStates, maxActions, replays = 1 } = limits ?? {}
  if (
    !['hybrid', 'discovered'].includes(mode) ||
    typeof complete !== 'boolean' ||
    !Number.isSafeInteger(replays) ||
    replays < 1 ||
    ![maxDepth, maxStates, maxActions, states, edges, probes].every((n) => Number.isSafeInteger(n) && n >= 0)
  )
    throw Error('Invalid exploration summary')
  const result = { mode, limits: { maxDepth, maxStates, maxActions, replays }, complete, states, edges, probes }
  if (!v2) return result
  // Never copy page candidates, identity field values, selectors or input descriptors.
  result.comparisons = summary.comparisons
  result.arrivals = summary.arrivals.map(({ id: key, entry, path, state, status, businessId, appTheme, signature, digests, observationId }) => ({
    id: key, entry, path: path.filter(id), ...(id(state) && { state }), status, businessId,
    ...(id(appTheme) && { appTheme }), signature,
    ...(digest(observationId) && { observationId }),
    digests: Object.fromEntries(['actions', 'business', 'structure', 'route']
      .filter(k => digest(digests[k])).map(k => [k, digests[k]])),
  }))
  result.conflicts = summary.conflicts.map(({ first, other, reason, resolution, action, compared, unexpanded }) => ({
    first, other, reason, resolution, ...(id(action) && { action }),
    compared: compared.filter(id), unexpanded: unexpanded.filter(id),
  }))
  return result
}

const environmentFields = [
  'browser',
  'devicePixelRatio',
  'locale',
  'zone',
  'reducedMotion',
  'platform',
  'os',
  'arch',
  'fixedTime',
  'randomSeed',
]
function environmentInfo(value) {
  const result = {}
  for (const key of environmentFields)
    if (['string', 'number', 'boolean'].includes(typeof value?.[key])) result[key] = value[key]
  return result
}

// A met contract is deliberately independent of the exploration frontier.
// Only explicit requirements are build gates. Limitations stay visible to reviewers.
export function evidenceSummary(graph) {
  const entries = graph.states.filter((s) => s.entry === true).map((s) => s.id)
  const v2 = graph.schemaVersion === 2
  const skipped = safeSkipped(graph.skipped, v2)
  const exploration = explorationInfo(graph.exploration ?? graph.explorationSummary, v2)
  const coverage = coverageReport(graph, graph.requirements ?? graph.coverage?.requirements)
  if (v2 && graph.sampling) assertScope({ ...graph, coverage, skipped })
  const limitations = [exploration.mode === 'declared' ? 'declared-scope' : 'bounded-exploration']
  if (!entries.length) limitations.push('no-declared-entry')
  if (coverage.computed.length) limitations.push('computed-paths')
  if (coverage.unreachable.length) limitations.push('unreachable-states')
  if (coverage.unverifiedStates.length) limitations.push('unverified-states')
  if (coverage.unverifiedEdges.length) limitations.push('unverified-edges')
  if (skipped.length) limitations.push('skipped-actions')
  if (exploration.complete === false) limitations.push('exploration-incomplete')
  if (exploration.conflicts?.some(c => c.resolution === 'unresolved')) limitations.push('unresolved-identities')
  if (graph.edges.some((e) => e.actionSource === 'adapter')) limitations.push('adapter-actions')
  if (graph.edges.some((e) => e.motion)) limitations.push('sampled-motion')
  return {
    schemaVersion: graph.schemaVersion === undefined ? 1 : protocolVersion(graph.schemaVersion),
    ...(v2 && graph.sampling && { sampling: graph.sampling }),
    environment: environmentInfo(graph.capture?.environment ?? graph.environment),
    entries,
    exploration,
    skipped,
    coverage,
    limitations,
  }
}

export function timeline({ previewFrames, frameCount, durationMs, actionAtMs }) {
  const validTime = (time) => Number.isSafeInteger(time) && time >= 0 && time <= durationMs
  return (
    Number.isSafeInteger(durationMs) &&
    durationMs > 0 &&
    validTime(actionAtMs) &&
    Array.isArray(previewFrames) &&
    previewFrames.length === frameCount &&
    frameCount >= 2 &&
    previewFrames.at(-1)?.atMs >= actionAtMs &&
    previewFrames.every(
      (frame, i) =>
        validTime(frame?.atMs) && (i ? frame.atMs >= previewFrames[i - 1].atMs : frame.atMs === 0),
    )
  )
}
