import { packets } from './experience.js'
import { traversable } from './paths.js'
import { checkedFindings, reviewAssets } from './findings.js'
import { reviewerIdentity, reviewSnapshot } from './reviewers-cache.js'
// A driver replays an action path from a deterministic seed, then observes the UI.
export async function traverse({
  open,
  actions,
  capture,
  record,
  allow = (a) => a.safe === true,
  limit = 100,
  signal,
}) {
  const queue = [{ path: [] }],
    queued = new Set(),
    seen = new Set(),
    states = [],
    edges = [],
    skipped = []
  while (queue.length) {
    signal?.throwIfAborted()
    const { path, expected } = queue.shift()
    const state = await open(path)
    if (expected !== undefined && state.id !== expected) throw Error('Unstable replay')
    if (!state.id || typeof state.id !== 'string') throw Error('Missing state id')
    if (seen.has(state.id)) continue
    if (seen.size >= limit) throw Error('State budget exceeded')
    seen.add(state.id)
    states.push({ ...state, path, image: await capture(state) })
    const ids = new Set()
    for (const action of await actions(state)) {
      if (!action.id || ids.has(action.id)) throw Error('Missing or ambiguous action id')
      ids.add(action.id)
      if (!(await allow(action, state))) {
        skipped.push({ from: state.id, action: action.id })
        continue
      }
      signal?.throwIfAborted()
      const next = [...path, action.id]
      const clip = action.motion && record ? await record(path, action) : undefined
      const target = await open(next)
      if (action.motion && !clip) throw Error('Missing interaction recording: ' + action.id)
      edges.push({
        from: state.id,
        to: target.id,
        action: action.id,
        label: action.label ?? action.id,
        verified: true,
        motion: !!action.motion,
        clip,
      })
      if (!seen.has(target.id) && !queued.has(target.id)) {
        if (seen.size + queue.length >= limit) throw Error('State budget exceeded')
        queued.add(target.id)
        queue.push({ path: next, expected: target.id })
      }
    }
  }
  if (edges.some((e) => !seen.has(e.to))) throw Error('Unstable replay')
  return { states, edges, skipped }
}

export async function review(graph, reviewer, cache = new Map(), options = {}) {
  const { [reviewSnapshot]: snapshot, ...context } = options
  const { signal } = context
  const identity = snapshot ?? await reviewerIdentity(reviewer, signal)
  const used = new Map()
  const results = []
  for (const evidence of packets(graph)) {
    signal?.throwIfAborted()
    const { state } = evidence
    // A newly issued reuse receipt does not change what the reviewer saw.
    // Original observation identities and sampling times remain in the key.
    const { batchId, revalidations, ...content } = evidence
    const serialized = JSON.stringify([identity, context.fingerprint, content])
    const key = context.cacheKey ? context.cacheKey(serialized) : serialized
    let findings
    if (cache.has(key)) {
      try {
        findings = checkedFindings(cache.get(key), evidence)
      } catch {
        // An invalid cache entry is a miss. Invalid live results still fail.
      }
    }
    const cached = findings !== undefined
    if (!cached) {
      const assets = reviewAssets(evidence)
      const scoped = context.asset ? { ...context, asset(name) {
        if (!assets.has(name)) throw Error('Asset outside the current review packet')
        return context.asset(name)
      } } : context
      const observed = await reviewer.inspect(structuredClone(evidence), scoped)
      signal?.throwIfAborted()
      findings = checkedFindings(observed, evidence)
    }
    used.set(key, findings)
    results.push({ id: state.id, findings, cached })
  }
  if (!snapshot && identity !== await reviewerIdentity(reviewer, signal))
    throw Error('Reviewer changed during review')
  for (const [key, findings] of used) cache.set(key, findings)
  return { results, used }
}

// Coverage is relative to an explicit contract, independent of visual findings.
export function coverage(graph, { states = [], edges = [], journeys = [], reachable = [] }) {
  const reached = new Set(graph.states.filter((s) => s.verified !== false).map((s) => s.id))
  const routes = new Set(
    graph.states.filter((s) => s.reachability === 'entry' || s.reachability === 'computed').map((s) => s.id),
  )
  const sessions = new Map((graph.journeys ?? []).map((journey) => [journey.id, journey]))
  return {
    missingStates: states.filter((id) => !reached.has(id)),
    missingReachable: reachable.filter((id) => !reached.has(id) || !routes.has(id)),
    missingEdges: edges.filter(
      ({ from, action, to }) =>
        !graph.edges.some(
          (e) => traversable(e) && e.from === from && e.action === action && e.to === to,
        ),
    ),
    missingJourneys: journeys.filter((required) => {
      const { id, entry, actions } = typeof required === 'string' ? { id: required } : required
      const observed = sessions.get(id)
      return (
        observed?.verified !== true ||
        (entry !== undefined && observed.entry !== entry) ||
        (actions !== undefined && JSON.stringify(actions) !== JSON.stringify(observed.actions))
      )
    }),
    skipped: graph.skipped ?? [],
  }
}

// One mounted application at a time, including asynchronous teardown on errors.
export async function traverseProfiles(profiles, mount, { signal } = {}) {
  const runs = [...profiles]
  const ids = new Set()
  for (const { id } of runs) {
    if (typeof id !== 'string' || !id.trim() || ids.has(id)) throw Error('Invalid profile id')
    ids.add(id)
  }
  const graph = { states: [], edges: [], skipped: [] }
  for (const profile of runs) {
    signal?.throwIfAborted()
    const prefix = encodeURIComponent(profile.id) + '/'
    const { driver, dispose } = await mount(profile)
    try {
      const result = await traverse({ ...driver, signal: signal ?? driver.signal })
      for (const s of result.states)
        graph.states.push({
          ...s,
          id: prefix + s.id,
          profile: profile.id,
          group: [profile.id, s.group].filter(Boolean).join(' · '),
        })
      for (const e of result.edges) graph.edges.push({ ...e, from: prefix + e.from, to: prefix + e.to })
      for (const a of result.skipped) graph.skipped.push({ ...a, from: prefix + a.from })
    } finally {
      await dispose()
    }
  }
  return graph
}
