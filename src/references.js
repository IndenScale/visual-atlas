import { isDeepStrictEqual } from 'node:util'
import { fingerprint, point, transitionId } from './contract.js'
import { assertEnvironment } from './scenarios.js'

// A media digest identifies bytes. The observation also binds their roles,
// original sampling context and target. Two identical frames can be distinct
// observations, including adjacent steps in a single execution.
function observation(record, { batchId, executionId, capturedAt }, journeyId, step) {
  const state = record.image !== undefined
  const target = state
    ? { kind: 'state', stateId: record.id }
    : { kind: 'edge', transitionId: record.transitionId }
  if (journeyId !== undefined) Object.assign(target, { kind: 'step', journeyId, step })
  const media = state ? [record.image] : [...new Set([
    record.before, record.after, record.clip, ...(record.previewFrames ?? []).map(f => f.src),
  ].filter(Boolean))]
  const source = { batchId, executionId, capturedAt, ...target, scenarioId: record.scenarioId, media }
  const content = state
    ? [record.businessId, record.observedId, record.appTheme, record.observedAppTheme, record.image,
       record.signature, record.variantId]
    : [record.from, record.action, record.to, record.observedFrom, record.observedTo,
       record.actionSource, record.inputType, record.before, record.after, record.motion,
       record.beforeAppTheme, record.afterAppTheme,
       record.beforeSignature, record.afterSignature, record.unresolved,
       record.clip, record.encoding, record.durationMs, record.actionAtMs, record.previewFrames]
  // Preserve v2 IDs from before optional layout measurements were introduced.
  if (state && record.geometry !== undefined) content.push(record.geometry)
  if (!state && record.beforeGeometry !== undefined) content.push(record.beforeGeometry, record.afterGeometry)
  return { id: fingerprint([source, record.fidelity, content]), ...source }
}

export function observedRecord(record, batchId, executionId, journeyId, step) {
  const source = { batchId, executionId, capturedAt: new Date().toISOString() }
  const sample = observation(record, source, journeyId, step)
  return { ...record, observationId: sample.id, observation: sample }
}

// Only the archive may issue reuse records, after checking definition, inputs,
// the original receipt and all bytes. A reader must never mint these on load.
export function referenceTables(batchId, scenarios, states, edges, journeys) {
  const observations = [], revalidations = [], files = new Set()
  for (const item of [...states, ...edges, ...journeys]) {
    for (const record of item.steps ?? [item]) {
      const sample = record.observation
      if ((sample.batchId !== batchId) !== item.cached) throw Error('Unexpected observation batch')
      observations.push(sample)
      if (item.cached) revalidations.push({ batchId, observationId: sample.id })
      for (const ref of sample.media) files.add(ref)
    }
  }
  const media = [...files].map(ref => ({ ref, sha256: ref.slice(0, 64) }))
  return { schemaVersion: 2, batchId, scenarios, observations, revalidations, media }
}

function index(items, key) {
  const map = new Map(items.map(item => [item[key], item]))
  if (map.size !== items.length) throw Error('Duplicate evidence reference')
  return map
}

export function validateReferences(packet, files) {
  const { batchId } = packet
  const scenarios = index(packet.scenarios, 'id')
  const states = index(packet.states, 'id')
  const samples = index(packet.observations, 'id')
  const receipts = index(packet.revalidations, 'observationId')
  const media = index(packet.media, 'ref')
  const used = new Set(), points = new Set(), executions = new Set()
  if (media.size !== files.size || packet.media.some(m => !files.has(m.ref) || m.sha256 !== m.ref.slice(0, 64)))
    throw Error('Inconsistent PNG or recording references')
  for (const { id, declared, injected, observed } of scenarios.values()) {
    if (id !== fingerprint(declared)) throw Error('Invalid scenario identity')
    assertEnvironment(declared, injected)
    assertEnvironment(injected, observed)
  }

  function check(record, journey, step) {
    const sample = samples.get(record.observationId)
    if (record.discovered && states.get(record.discoveryEntry)?.scenarioId !== record.scenarioId)
      throw Error('Discovery entry belongs to another scenario')
    if (!sample || !Number.isFinite(Date.parse(sample.capturedAt)) ||
        new Date(sample.capturedAt).toISOString() !== sample.capturedAt ||
        !isDeepStrictEqual(sample, observation(record, sample, journey?.id, step)))
      throw Error('Missing or inconsistent observation')
    samples.delete(sample.id)
    if (sample.batchId !== batchId) {
      if (receipts.get(sample.id)?.batchId !== batchId) throw Error('Unvalidated observation from another batch')
      receipts.delete(sample.id)
    }
    if (journey && (sample.executionId !== journey.executionId || sample.scenarioId !== journey.scenarioId))
      throw Error('Mismatched continuous execution')
    if (!journey || step === 1) {
      if (executions.has(sample.executionId)) throw Error('Repeated evidence execution')
      executions.add(sample.executionId)
    }
    return sample.batchId
  }
  for (const state of packet.states) {
    const scenario = scenarios.get(state.scenarioId)
    if (!scenario) throw Error('Unknown scenario reference')
    used.add(scenario.id)
    const key = JSON.stringify(point(state))
    if (points.has(key)) throw Error('Ambiguous business state in scenario')
    points.add(key)
    assertEnvironment(scenario.observed, state.fidelity)
    if (state.businessId !== state.observedId || state.appTheme !== state.observedAppTheme)
      throw Error('Inconsistent business identity')
    for (const key of ['role', 'profile'])
      if (state[key] !== (state.discovered ? undefined : scenario.declared[key]))
        throw Error('Inconsistent scenario condition')
    check(state)
  }
  function transition(edge, journey, step) {
    if (edge.transitionId !== transitionId(edge, states) ||
        edge.scenarioId !== states.get(edge.from).scenarioId ||
        edge.scenarioId !== states.get(edge.to).scenarioId ||
        edge.beforeSignature !== states.get(edge.from).signature ||
        edge.afterSignature !== states.get(edge.to).signature ||
        (edge.unresolved && (journey || !edge.discovered)) ||
        edge.beforeAppTheme !== states.get(edge.from).appTheme ||
        edge.afterAppTheme !== states.get(edge.to).appTheme)
      throw Error('Inconsistent transition reference')
    assertEnvironment(scenarios.get(edge.scenarioId).observed, edge.fidelity)
    return check(edge, journey, step)
  }
  for (const edge of packet.edges) transition(edge)
  for (const journey of packet.journeys) {
    let origin
    for (const [i, edge] of journey.steps.entries()) {
      const batch = transition(edge, journey, i + 1)
      origin ??= batch
      if (batch !== origin) throw Error('Mixed batches in continuous execution')
    }
  }
  if (samples.size || receipts.size || used.size !== scenarios.size)
    throw Error('Unreferenced evidence or revalidation')
}
