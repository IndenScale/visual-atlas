import { fingerprint } from './contract.js'
import { difference } from './identity.js'

const primary = arrival => ['entry', 'new', 'split'].includes(arrival?.status)
const key = (from, action) => JSON.stringify([from, action])

// Link only the formal observation for the final step. A probe used solely
// for comparison has no archived image and cannot borrow another shot.
export function linkArrivals(summary, states, edges) {
  if (!summary || summary.mode === 'declared') return summary
  const byId = new Map(summary.arrivals.map(a => [a.id, a]))
  const actions = new Map(edges.map(e => [key(e.from, e.action), e]))
  const arrivals = summary.arrivals.map(a => {
    if (a.status === 'comparison') return a
    const parent = byId.get(fingerprint([a.entry, a.path.slice(0, -1)]))
    const record = a.path.length ? actions.get(key(parent?.state, a.path.at(-1))) : states.get(a.entry)
    if (!record?.observationId) throw Error('Missing exploration observation')
    return { ...a, observationId: record.observationId }
  })
  return { ...summary, arrivals }
}

// An arrival describes a probe. It is not a continuous visual execution.
// Reconstruct the prefix tree independently of the graph's computed paths.
export function validateExploration({ exploration, states, edges, entries, skipped }) {
  const { arrivals, conflicts, comparisons, limits } = exploration
  if (exploration.mode === 'declared') {
    if (Object.keys(exploration).length !== 1 || states.some(s => s.signature || s.variantId) ||
        edges.some(e => e.unresolved) || skipped.some(s => s.arrival))
      throw Error('Unexpected discovery evidence')
    return
  }
  if (!arrivals || !conflicts || comparisons === undefined ||
      arrivals.length !== entries.length + exploration.edges + comparisons)
    throw Error('Incomplete exploration arrivals')

  const byId = new Map(arrivals.map(a => [a.id, a]))
  const points = new Map(states.map(s => [s.id, s]))
  const actions = new Map(edges.map(e => [key(e.from, e.action), e]))
  const sources = new Map(), incoming = new Map(), used = new Set()
  const probes = new Set(), disputed = new Set()
  const parent = a => byId.get(fingerprint([a.entry, a.path.slice(0, -1)]))
  const next = (a, action) => byId.get(fingerprint([a.entry, [...a.path, action]]))
  const fields = Object.keys(arrivals[0].digests).sort().join()
  if (byId.size !== arrivals.length) throw Error('Duplicate exploration arrival')
  for (const a of arrivals) {
    const state = points.get(a.state), entry = points.get(a.entry)
    if (a.id !== fingerprint([a.entry, a.path]) || !entry?.entry || a.path.length > limits.maxDepth ||
        fields !== Object.keys(a.digests).sort().join() || a.signature !== fingerprint(a.digests))
      throw Error('Invalid exploration arrival')
    if (a.status === 'comparison') {
      if (parent(a)?.status !== 'unresolved' || a.state !== undefined || a.observationId !== undefined)
        throw Error('Invalid comparison prefix')
      probes.add(a.id)
      continue
    }
    if (state?.scenarioId !== entry.scenarioId || a.businessId !== state.businessId ||
        a.appTheme !== state.appTheme || a.signature !== state.signature)
      throw Error('Invalid arrival target')
    if (primary(a)) {
      if (sources.has(a.state) || state.entry !== (a.status === 'entry') ||
          (state.discovered && state.discoveryEntry !== a.entry))
        throw Error('Invalid exploration source')
      sources.set(a.state, a)
    }
    if (!a.path.length || a.status === 'entry') {
      if (a.path.length || a.state !== a.entry || a.status !== 'entry' || a.observationId !== entry.observationId)
        throw Error('Invalid exploration entry')
      continue
    }
    if (a.status === 'split' || a.status === 'unresolved') disputed.add(a.id)
    const before = parent(a)
    const edge = actions.get(key(before?.state, a.path.at(-1)))
    if (!primary(before) || !edge || used.has(edge) || edge.to !== state.id || edge.observationId !== a.observationId ||
        !!edge.unresolved !== (a.status === 'unresolved') ||
        (edge.discovered && edge.discoveryEntry !== a.entry))
      throw Error('Invalid exploration prefix')
    incoming.set(a.id, edge)
    used.add(edge)
  }
  if (used.size !== exploration.edges || probes.size !== comparisons || sources.size !== exploration.states ||
      edges.some(e => e.discovered && !used.has(e)) ||
      states.some(s => sources.has(s.id) !== !!s.signature || ((s.entry || s.discovered) && !sources.has(s.id))))
    throw Error('Inconsistent exploration counts')
  for (const a of arrivals) {
    if (a.status !== 'cycle') continue
    const ancestor = sources.get(a.state)
    if (ancestor.entry !== a.entry || ancestor.path.length >= a.path.length ||
        !ancestor.path.every((action, i) => a.path[i] === action))
      throw Error('Invalid exploration cycle')
  }

  const variants = new Map()
  const gaps = new Set(skipped.filter(item => item.arrival))
  function gap(other, from, action, reason) {
    const item = [...gaps].find(g => g.arrival === other.id && g.from === from &&
      g.action === action && g.reason === reason)
    if (!gaps.delete(item)) throw Error('Missing exploration conflict boundary')
  }
  for (const c of conflicts) {
    const first = byId.get(c.first), other = byId.get(c.other)
    const attempted = [...c.compared, ...c.unexpanded]
    if (!primary(first) || !disputed.delete(c.other) || first === other ||
        c.resolution !== other.status || first.businessId !== other.businessId ||
        points.get(first.state).scenarioId !== points.get(other.state).scenarioId ||
        points.get(first.state).appTheme !== points.get(other.state).appTheme ||
        new Set(attempted).size !== attempted.length)
      throw Error('Invalid exploration conflict')
    let decisive
    for (const action of c.compared) {
      const a = next(first, action), b = next(other, action)
      if (!a || !b || decisive || !incoming.get(a.id)?.discovered)
        throw Error('Invalid exploration comparison')
      if (c.resolution === 'unresolved' && !probes.delete(b.id))
        throw Error('Missing comparison probe')
      if (difference(a, b)) decisive = action
    }
    const reason = difference(first, other)
    if (c.resolution === 'split') {
      if (first.state === other.state || c.unexpanded.length ||
          (reason ? c.reason !== reason || c.compared.length || c.action !== undefined
                  : c.reason !== 'outcome' || !decisive || c.action !== decisive))
        throw Error('Unsubstantiated identity split')
      for (const a of [first, other])
        if (!variants.has(a.state))
          variants.set(a.state, reason ? a.signature : fingerprint([a.signature, a.id]))
      if (other.state !== 'variant-' + fingerprint([
        points.get(other.state).scenarioId, other.businessId, other.appTheme, variants.get(other.state),
      ])) throw Error('Invalid split point')
    } else {
      if (first.state !== other.state || reason || decisive || c.action !== undefined ||
          !['indistinguishable', 'not-allowed', 'action-limit', 'state-limit', 'depth-limit'].includes(c.reason) ||
          (c.reason === 'not-allowed' && attempted.length) ||
          (c.reason.endsWith('-limit') && !c.unexpanded.length))
        throw Error('Invalid unresolved identity')
      const edge = incoming.get(other.id)
      gap(other, edge.from, edge.action, 'identity-conflict')
      if (c.reason.endsWith('-limit'))
        for (const action of c.unexpanded) gap(other, first.state, action, c.reason)
    }
  }
  if (disputed.size || probes.size || gaps.size || states.some(s => variants.get(s.id) !== s.variantId))
    throw Error('Unreferenced conflict, variant or probe')
}
