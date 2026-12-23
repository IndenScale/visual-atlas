// A recorded click can have valid frames but an ambiguous destination.
// It cannot establish a path through a different arrival's continuation.
export function traversable(edge) {
  return edge?.verified === true && !edge.unresolved
}

// Graph reachability is relative to declared entries. A computed path does not
// imply that all its actions were executed in a single session.
export function replayPaths(states, edges) {
  const next = new Map(states.map((s) => [s.id, []]))
  for (const e of edges) if (traversable(e)) next.get(e.from).push(e)
  const paths = new Map()
  const queue = states.filter((s) => s.entry === true).map((s) => s.id)
  const missing = queue.length ? 'unreachable' : 'unknown'
  for (const id of queue) paths.set(id, { pathEntry: id, path: [], reachability: 'entry' })
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i],
      source = paths.get(id)
    for (const edge of next.get(id)) {
      if (paths.has(edge.to)) continue
      paths.set(edge.to, {
        pathEntry: source.pathEntry,
        path: [...source.path, edge.action],
        reachability: 'computed',
      })
      queue.push(edge.to)
    }
  }
  return states.map((s) => ({
    ...s,
    entry: s.entry === true,
    ...(paths.get(s.id) ?? { pathEntry: null, path: null, reachability: missing }),
  }))
}
