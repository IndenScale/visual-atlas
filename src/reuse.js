import { isDeepStrictEqual } from 'node:util'
import { edgeId, idOK } from './contract.js'

const reasons = new Set([
  'new', 'disabled', 'refresh', 'global', 'state', 'edge', 'definition',
  'resource', 'build', 'record', 'media',
])

const edgeRef = ({ from, action, to }) => ({ from, action, to })
const named = ({ id }) => ({ id })
const inputKinds = new Set(['missing','ambiguous','file','directory','vite','endpoint'])
const fallbacks = new Set(['no-requests','pending','ambiguous','untracked','whole-build','disabled'])
const invalid = () => { throw Error('Missing or inconsistent local capture report') }

// Keep dependency chains as references to their direct parents. A shared
// state need only be explained once even when hundreds of journeys visit it.
export function impactReport(graph, previous) {
  const states = new Map(graph.states.map(s => [s.id, s]))
  const edges = new Map(graph.edges.map(e => [edgeId(e), e]))
  const records = new Map([...graph.states, ...graph.edges].map(r => [r.observationId, r]))
  function classify(items, old, key, ref, causes) {
    const group = { added: [], removed: [], recaptured: [], reused: [], fallback: [] }
    const retained = new Set()
    for (const item of items) {
      retained.add(key(item))
      const target = ref(item)
      const { reason, changedInputs } = item
      const dependency = item.dependencies?.fallback
      if (dependency) {
        if (!fallbacks.has(dependency)) invalid()
        group.fallback.push({ ...target, reason: dependency })
      }
      if (reason === 'reused') group.reused.push(target)
      else if (reason === 'new') group.added.push(target)
      else {
        const row = { ...target, reason }
        if (reason === 'state' || reason === 'edge') row.causes = causes(item)
        if (reason === 'resource') {
          if (!Array.isArray(changedInputs) || !changedInputs.every(k => inputKinds.has(k))) invalid()
          row.inputs = changedInputs
        }
        group.recaptured.push(row)
      }
    }
    if (Array.isArray(old)) for (const prior of old) {
      if (!prior || retained.has(key(prior))) continue
      const target = ref(prior)
      if (Object.values(target).every(idOK)) group.removed.push(target)
    }
    return group
  }
  const byId = item => item.id
  const prefixes = (graph.exploration?.arrivals ?? []).filter(a => a.observationId).map(a => ({
    ...records.get(a.observationId), id: a.id,
  }))
  const previousPrefixes = previous?.exploration?.arrivals?.filter?.(a => a?.observationId) ?? previous?.prefixes
  return {
    states: classify(graph.states, previous?.states, byId, named),
    edges: classify(graph.edges, previous?.edges, edgeId, edgeRef, edge =>
      [...new Set([edge.from, edge.to])].filter(id => !states.get(id).cached)
        .map(id => ({ id, reason: states.get(id).reason }))),
    journeys: classify(graph.journeys, previous?.journeys, byId, named, journey =>
      [...new Set(journey.steps.map(edgeId))].map(key => edges.get(key)).filter(e => !e.cached)
        .map(e => ({ ...edgeRef(e), reason: e.reason }))),
    prefixes: classify(prefixes, previousPrefixes, byId, named, row =>
      [...new Set([row.from, row.to])].filter(id => !states.get(id).cached)
        .map(id => ({ id, reason: states.get(id).reason }))),
  }
}

// Engineering-only output. Project IDs (including retired targets) and fixed
// reason codes. Never return arbitrary fields from the local manifest.
export function reuseReport({ capture, states, edges, journeys }, packet) {
  const { mode, viteGraph, wholeBuildRecords } = capture?.incremental ?? {}
  if (!['off', 'build', 'resources'].includes(mode) || typeof viteGraph !== 'boolean' ||
      !Number.isSafeInteger(wholeBuildRecords) || wholeBuildRecords < 0 ||
      wholeBuildRecords > packet.states.length + packet.edges.length + packet.journeys.length) invalid()
  function group(records, evidence, reused, edge = false) {
    if (!Array.isArray(records) || records.length !== evidence.length) invalid()
    const recaptured = []
    for (const [i, item] of evidence.entries()) {
      const record = records[i]
      if (!record || (edge ? edgeId(record) !== edgeId(item) : record.id !== item.id)) invalid()
      if (record.cached === true && record.reason === 'reused') continue
      if (record.cached !== false || !reasons.has(record.reason)) invalid()
      const id = edge ? { from: item.from, action: item.action, to: item.to } : { id: item.id }
      recaptured.push({ ...id, reason: record.reason })
    }
    if (reused !== records.length - recaptured.length) invalid()
    return { reused, recaptured }
  }
  const result = {
    mode, viteGraph, wholeBuildRecords,
    states: group(states, packet.states, capture.reusedStates),
    edges: group(edges, packet.edges, capture.reusedEdges, true),
    journeys: group(journeys, packet.journeys, capture.reusedJourneys),
  }
  if (capture.impact) {
    const previous = Object.fromEntries(['states','edges','journeys','prefixes'].map(k =>
      [k, capture.impact[k]?.removed]))
    function records(visible, local) {
      return visible.map((item, i) => {
        const { reason, cached, dependencies, changedInputs } = local[i]
        return { ...item, reason, cached, dependencies, changedInputs }
      })
    }
    const impact = impactReport({
      states: records(packet.states, states), edges: records(packet.edges, edges),
      journeys: records(packet.journeys, journeys), exploration: packet.exploration,
    }, previous)
    if (!isDeepStrictEqual(impact, capture.impact)) invalid()
    const executions = {
      probes: packet.exploration?.probes ?? 0,
      captures: result.states.recaptured.length + result.edges.recaptured.length + result.journeys.recaptured.length,
      states: result.states.recaptured.length,
      edges: result.edges.recaptured.length,
      journeys: result.journeys.recaptured.length,
      steps: packet.journeys.reduce((n,j,i) => n + (journeys[i].cached ? 0 : j.steps.length), 0),
    }
    if (!isDeepStrictEqual(executions, capture.executions)) invalid()
    Object.assign(result, { impact, executions })
  }
  if (capture.mediaBytes) {
    const { read, written, reused } = capture.mediaBytes
    if (![read,written,reused].every(n => Number.isSafeInteger(n) && n >= 0) ||
        !isDeepStrictEqual(capture.mediaBytes, { read, written, reused })) invalid()
    result.mediaBytes = capture.mediaBytes
  }
  return result
}
