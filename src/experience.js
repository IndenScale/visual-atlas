import { replayPaths, traversable } from './paths.js'
import { evidenceSummary, safeSkipped, protocolVersion, timeline } from './evidence.js'
import schema from '../public/experience.schema.json' with { type: 'json' }
import { checkedGeometry } from './geometry.js'

// A positive list keeps application internals, routes with credentials, DOM and cache
// metadata out of the payload, even when a driver returns more than requested.
function pick(record, fields) {
  const result = {}
  for (const key of fields)
    if (['string', 'number', 'boolean'].includes(typeof record?.[key])) result[key] = record[key]
  return result
}
function captureInfo(value, v2) {
  return pick(value, [
    ...(v2 ? ['touch', 'timezoneId'] : []),
    'method',
    'width',
    'height',
    'pixelWidth',
    'pixelHeight',
    'pixelRatio',
    'devicePixelRatio',
    'locale',
    'theme',
    'reducedMotion',
    'browser',
    'warningCount',
  ])
}

export function recordedStep(step, identities) {
  const action =
    step.actionSource === 'adapter'
      ? step.inputType === undefined
      : step.actionSource === 'browser' && ['click', 'tap', 'press', 'type', 'drag'].includes(step.inputType)
  return (
    (identities?.get(step.from) ?? step.from) === step.observedFrom &&
    (identities?.get(step.to) ?? step.to) === step.observedTo &&
    action &&
    !!step.before &&
    !!step.after &&
    (!step.motion || (!!step.clip && timeline(step) && step.previewFrames.every((f) => !!f.src)))
  )
}

export function measuredStep(step, identities) {
  return traversable(step) && recordedStep(step, identities)
}

// A driver's verified transition describes its observations while exploring.
// Publishing a verified visual claim additionally requires the supporting evidence.
function observations(graph) {
  const identities = graph.schemaVersion === 2 ? new Map(graph.states.map(s => [s.id, s.businessId])) : undefined
  const states = graph.states.map((s) => ({
    ...s,
    verified: s.verified === true && s.observedId === (identities ? s.businessId : s.id) && !!s.image,
  }))
  const observed = new Set(states.filter((s) => s.verified).map((s) => s.id))
  const edges = graph.edges.map((e) => ({
    ...e,
    verified: observed.has(e.from) && observed.has(e.to) && measuredStep(e, identities),
  }))
  return { states, edges }
}

export function measurements(graph) {
  const { states, edges } = observations(graph)
  return { states: replayPaths(states, edges), edges }
}

function stateInfo(state, v2) {
  return {
    ...(v2 && state.geometry !== undefined && { geometry: checkedGeometry(state.geometry, state.fidelity) }),
    ...(v2 && pick(state, ['businessId', 'scenarioId', 'observationId', 'appTheme', 'observedAppTheme',
      'variantId', 'signature'])),
    ...pick(state, [
      'id',
      'name',
      'group',
      'image',
      'width',
      'height',
      'theme',
      'role',
      'profile',
      'entry',
      'verified',
      'discovered',
      'discoveryEntry',
      'observedId',
      'reachability',
    ]),
    pathEntry: typeof state.pathEntry === 'string' ? state.pathEntry : null,
    path:
      typeof state.pathEntry === 'string' && Array.isArray(state.path)
        ? state.path.filter((k) => typeof k === 'string')
        : null,
    fidelity: captureInfo(state.fidelity, v2),
  }
}
function edgeInfo(edge, v2) {
  return {
    ...(v2 && (edge.beforeGeometry !== undefined || edge.afterGeometry !== undefined) && {
      beforeGeometry: checkedGeometry(edge.beforeGeometry, edge.fidelity),
      afterGeometry: checkedGeometry(edge.afterGeometry, edge.fidelity),
    }),
    ...(v2 && pick(edge, ['transitionId', 'scenarioId', 'observationId', 'beforeAppTheme', 'afterAppTheme',
      'beforeSignature', 'afterSignature', 'unresolved'])),
    ...pick(edge, [
      'from',
      'action',
      'label',
      'to',
      'observedFrom',
      'observedTo',
      'actionSource',
      'inputType',
      'before',
      'after',
      'clip',
      'durationMs',
      'actionAtMs',
      'frameCount',
      'verified',
      'discovered',
      'discoveryEntry',
      'motion',
    ]),
    ...(edge.fidelity ? { fidelity: captureInfo(edge.fidelity, v2) } : {}),
    ...(edge.encoding ? { encoding: pick(edge.encoding, ['encoder', 'crf']) } : {}),
    ...(Array.isArray(edge.previewFrames)
      ? { previewFrames: edge.previewFrames.map((frame) => pick(frame, ['src', 'atMs'])) }
      : {}),
  }
}
function journeyInfo(journey, v2) {
  return {
    ...(v2 && pick(journey, ['executionId', 'scenarioId'])),
    ...pick(journey, ['id', 'entry', 'verified']),
    actions: journey.actions.filter((action) => typeof action === 'string'),
    steps: journey.steps.map(step => edgeInfo(step, v2)),
  }
}

const fields = type => Object.keys(schema.$defs[type].properties)
function references(graph) {
  return {
    batchId: graph.batchId,
    scenarios: graph.scenarios.map(s => ({
      id: s.id, declared: pick(s.declared, fields('coordinate')),
      injected: pick(s.injected, fields('browserConditions')),
      observed: pick(s.observed, fields('browserConditions')),
    })),
    observations: graph.observations.map(o => ({
      ...pick(o, fields('observation')), media: o.media.filter(ref => typeof ref === 'string'),
    })),
    media: graph.media.map(m => pick(m, fields('media'))),
    revalidations: graph.revalidations.map(r => pick(r, fields('revalidation'))),
  }
}

// The graph entry also runs in a browser. Project an already checked graph
// without importing the local verifier or granting access to unrelated files.
export function referenceScope(packet) {
  if (packet.schemaVersion !== 2) return () => ({})
  const byId = rows => new Map(rows.map(row => [row.id, row]))
  const scenarios = byId(packet.scenarios), observations = byId(packet.observations)
  const media = new Map(packet.media.map(m => [m.ref, m]))
  const receipts = new Map(packet.revalidations.map(r => [r.observationId, r]))
  return (states, edges, journeys) => {
    const samples = [], files = new Set(), contexts = new Set(), revalidations = []
    function add(record, kind, journey, step) {
      const sample = observations.get(record.observationId)
      const receipt = receipts.get(record.observationId)
      const refs = new Set(kind === 'state' ? [record.image] :
        [record.before, record.after, record.clip, ...(record.previewFrames ?? []).map(f => f.src)].filter(Boolean))
      if (!sample || sample.kind !== kind || sample.scenarioId !== record.scenarioId ||
          !scenarios.has(sample.scenarioId) || sample.media.length !== refs.size ||
          !sample.media.every(ref => refs.delete(ref) && media.get(ref)?.sha256 === ref.slice(0, 64)) ||
          sample.stateId !== record.id || sample.transitionId !== record.transitionId ||
          sample.journeyId !== journey?.id || sample.step !== step ||
          (journey && sample.executionId !== journey.executionId) ||
          (sample.batchId !== packet.batchId ? receipt?.batchId !== packet.batchId : !!receipt))
        throw Error('Invalid scoped observation')
      samples.push(sample)
      contexts.add(sample.scenarioId)
      if (receipt) revalidations.push(receipt)
      for (const ref of sample.media) files.add(ref)
    }
    for (const state of states) add(state, 'state')
    for (const edge of edges) add(edge, 'edge')
    for (const journey of journeys)
      journey.steps.forEach((item, i) => add(item, 'step', journey, i + 1))
    return {
      batchId: packet.batchId, scenarios: [...contexts].map(id => scenarios.get(id)),
      observations: samples, revalidations, media: [...files].map(ref => media.get(ref)),
    }
  }
}

// Reapply the same field allow-list at a process boundary, even if an adapter
// was called directly. Keep the graph's global reachability and limitations.
export function reviewPacket(packet) {
  const schemaVersion = protocolVersion(packet.schemaVersion)
  const v2 = schemaVersion === 2
  const { states: [state, ...neighbors], edges } = observations({
    schemaVersion,
    states: [packet.state, ...packet.neighbors].map(s => stateInfo(s, v2)),
    edges: packet.edges.map(e => edgeInfo(e, v2)),
  })
  const journeys = packet.journeys.map(j => journeyInfo(j, v2))
  const skipped = safeSkipped(packet.skipped, v2)
  if (v2) {
    const signatures = new Map()
    function check(id, signature) {
      if ((signature !== undefined && (typeof signature !== 'string' || !/^[0-9a-f]{64}$/.test(signature))) ||
          (signatures.has(id) && signatures.get(id) !== signature))
        throw Error('Invalid review identity signature')
      signatures.set(id, signature)
    }
    for (const s of [state, ...neighbors]) {
      check(s.id, s.signature)
      if (s.variantId !== undefined && (!s.signature || !/^[0-9a-f]{64}$/.test(s.variantId)))
        throw Error('Invalid review variant')
    }
    for (const edge of [...edges, ...journeys.flatMap(j => j.steps)]) {
      check(edge.from, edge.beforeSignature)
      check(edge.to, edge.afterSignature)
    }
  }
  const adjacent = new Set()
  const actions = new Map()
  for (const edge of edges) {
    if (edge.from !== state.id && edge.to !== state.id) throw Error('Unrelated edge')
    const key = JSON.stringify([edge.from, edge.action])
    if (actions.has(key)) throw Error('Ambiguous review edge')
    actions.set(key, edge)
    if (edge.from !== state.id) adjacent.add(edge.from)
    if (edge.to !== state.id) adjacent.add(edge.to)
  }
  if (neighbors.some((s) => !adjacent.delete(s.id)) || adjacent.size || skipped.some((s) => s.from !== state.id))
    throw Error('Unrelated state')
  const sessions = new Set()
  const identities = v2 ? new Map([state, ...neighbors].map(s => [s.id, s.businessId])) : undefined
  for (const journey of journeys) {
    if (sessions.has(journey.id) || journey.verified !== true ||
        !journey.actions.length || journey.actions.length !== journey.steps.length ||
        !journey.steps.some((step) => step.from === state.id || step.to === state.id))
      throw Error('Unrelated or incomplete journey')
    sessions.add(journey.id)
    let current = journey.entry
    for (const [index, step] of journey.steps.entries()) {
      // A scoped review can include a journey endpoint outside the neighborhood.
      // Retain its observed identity and require agreement on every later visit.
      if (v2) {
        if (!identities.has(step.from)) identities.set(step.from, step.observedFrom)
        if (!identities.has(step.to)) identities.set(step.to, step.observedTo)
      }
      if (step.from !== current || step.action !== journey.actions[index] || !measuredStep(step, identities))
        throw Error('Invalid review journey step')
      if (step.from === state.id || step.to === state.id) {
        const edge = actions.get(JSON.stringify([step.from, step.action]))
        if (!edge?.verified || edge.to !== step.to || edge.motion !== step.motion ||
            edge.actionSource !== step.actionSource || edge.inputType !== step.inputType)
          throw Error('Unrelated review journey step')
      }
      current = step.to
    }
  }
  return {
    schemaVersion,
    ...(v2 && references(referenceScope(packet)([state, ...neighbors], edges, journeys))),
    environment: pick(packet.environment, Object.keys(schema.$defs.environment.properties)),
    limitations: packet.limitations.filter((item) =>
      schema.$defs['experienceV' + schemaVersion].properties.limitations.items.enum.includes(item)),
    skipped, state, edges, neighbors, journeys,
  }
}

export function experience(graph) {
  const { states, edges } = measurements(graph)
  const v2 = graph.schemaVersion === 2
  return {
    ...evidenceSummary({ ...graph, states, edges }),
    ...(v2 && references(graph)),
    states: states.map(s => stateInfo(s, v2)),
    edges: edges.map(e => edgeInfo(e, v2)),
    journeys: (graph.journeys ?? []).map(j => journeyInfo(j, v2)),
    ...(v2 && graph.indexHash !== undefined && { indexHash: graph.indexHash }),
  }
}
export function packets(graph) {
  const packet = experience(graph)
  const { states, edges, journeys, skipped, schemaVersion, environment, limitations } = packet
  const scope = referenceScope(packet)
  const omissions = new Map(states.map((s) => [s.id, []]))
  for (const item of skipped) omissions.get(item.from)?.push(item)
  const byId = new Map(states.map((s) => [s.id, s]))
  const links = new Map(states.map((s) => [s.id, []]))
  const visits = new Map(states.map((s) => [s.id, []]))
  for (const edge of edges) {
    links.get(edge.from).push(edge)
    if (edge.to !== edge.from) links.get(edge.to).push(edge)
  }
  for (const journey of journeys) {
    const ids = new Set([journey.entry, ...journey.steps.map((step) => step.to)])
    for (const id of ids) visits.get(id).push(journey)
  }
  return states.map((state) => {
    const adjacent = links.get(state.id)
    const ids = new Set(adjacent.flatMap((e) => [e.from, e.to]))
    ids.delete(state.id)
    const neighbors = [...ids].map((id) => byId.get(id))
    return {
      schemaVersion,
      ...scope([state, ...neighbors], adjacent, visits.get(state.id)),
      environment,
      limitations,
      skipped: omissions.get(state.id),
      state,
      edges: adjacent,
      neighbors,
      journeys: visits.get(state.id),
    }
  })
}

export function validateJourneys({ states, edges, journeys, schemaVersion }) {
  const identities = schemaVersion === 2 ? new Map(states.map(s => [s.id, s.businessId])) : undefined
  const entries = new Set(states.filter((s) => s.entry === true).map((s) => s.id))
  const key = (e) => JSON.stringify([e.from, e.action, e.to])
  const measured = new Map(edges.map((edge) => [key(edge), edge]))
  const ids = new Set()
  for (const { id, entry, actions, steps, verified } of journeys) {
    if (
      typeof id !== 'string' ||
      !id.trim() ||
      ids.has(id) ||
      !entries.has(entry) ||
      verified !== true ||
      !Array.isArray(actions) ||
      !actions.length ||
      !Array.isArray(steps) ||
      actions.length !== steps.length
    )
      throw Error('Invalid journey')
    ids.add(id)
    let current = entry
    for (const [i, step] of steps.entries()) {
      const edge = measured.get(key(step))
      if (
        !traversable(edge) ||
        !measuredStep(step, identities) ||
        step.from !== current ||
        step.action !== actions[i] ||
        step.motion !== edge.motion ||
        step.actionSource !== edge.actionSource ||
        step.inputType !== edge.inputType
      )
        throw Error('Invalid journey step: ' + id + ' at ' + (i + 1))
      current = step.to
    }
  }
}
