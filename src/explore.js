import { identityPolicy, identityDigests, difference } from './identity.js'
import { validateInput } from './input.js'
import { browserConditions, fingerprint, idOK as validId } from './contract.js'

const actionKey = (from, action) => JSON.stringify([from, action])

function budget(value, min, name) {
  if (!Number.isSafeInteger(value) || value < min) throw Error('Invalid exploration budget: ' + name)
  return value
}

export function explorationMode(config = {}) {
  if (!config || typeof config !== 'object' || Array.isArray(config))
    throw Error('Invalid exploration settings')
  const { mode = 'declared' } = config
  if (!['declared', 'hybrid', 'discovered'].includes(mode)) throw Error('Invalid exploration mode')
  return mode
}

// Documents advertise IDs only. The host, never the page, defines the input, label,
// safety and recording policy. A state-specific rule takes precedence over a global one.
function allowList(actions) {
  if (!Array.isArray(actions)) throw Error('Expected an array of exploration actions')
  const rules = new Map()
  for (const rule of actions) {
    if (!validId(rule?.action) || (rule.from !== undefined && !validId(rule.from)))
      throw Error('Invalid exploration action ID')
    const key = actionKey(rule.from, rule.action)
    if (rules.has(key)) throw Error('Ambiguous exploration action')
    if (rule.safe === true) {
      if (
        !validId(rule.label) ||
        (rule.motion !== undefined && typeof rule.motion !== 'boolean') ||
        (rule.settleMs !== undefined && (!Number.isFinite(rule.settleMs) || rule.settleMs < 0)) ||
        ['actionSource', 'inputType', 'to', 'discovered'].some((field) => field in rule)
      )
        throw Error('Invalid exploration action configuration')
      if (rule.input !== undefined) validateInput(rule.input)
    }
    rules.set(key, rule)
  }
  return (from, action, original) => {
    const local = rules.get(actionKey(from, action))
    const base = original === undefined ? undefined : rules.get(actionKey(original, action))
    // A split cannot bypass an explicit denial or extend a point-specific
    // grant to a different point. A global grant still covers both.
    if (base && base.safe !== true) return base
    return local ?? rules.get(actionKey(undefined, action))
  }
}

function scope(s, pixelRatio) {
  if (s.scenarioId) return s.scenarioId
  return JSON.stringify([
    s.width,
    s.height,
    s.pixelRatio ?? pixelRatio,
    s.theme ?? 'light',
    s.touch ?? false,
    s.role,
    s.profile,
    s.locale, s.timezoneId, s.reducedMotion, s.dataCondition, s.serviceCondition,
  ])
}

// Retain only the observed state's browser environment. An entry's title, route,
// role, grouping and application-specific preparation parameters belong to the entry.
function discoveredState(id, entry, { businessId, appTheme }) {
  const state = {
    id, discovered: true, discoveryEntry: entry.id, entry: false, width: entry.width, height: entry.height,
  }
  for (const key of ['pixelRatio', 'theme', 'touch']) if (entry[key] !== undefined) state[key] = entry[key]
  if (entry.scenarioId)
    Object.assign(state, browserConditions(entry), { scenarioId: entry.scenarioId, businessId })
  if (appTheme !== undefined) state.appTheme = appTheme
  return state
}

export function advertisedActions(value) {
  if (!Array.isArray(value) || !value.every(validId))
    throw Error('atlasActions must return an array of action IDs')
  const actions = [...value].sort()
  if (new Set(actions).size !== actions.length) throw Error('Duplicate atlasActions candidate')
  return actions
}

function observation(result, policy) {
  if (!validId(result?.id) || (result.appTheme !== undefined && !validId(result.appTheme)))
    throw Error('Invalid observed exploration state ID or theme')
  const actions = advertisedActions(result.actions)
  const digests = identityDigests(actions, result.signals, policy)
  return { businessId: result.id, appTheme: result.appTheme, actions, digests, signature: fingerprint(digests) }
}

// Each probe describes one actual entry + action prefix. Keep alternative
// arrivals separate until their own evidence can justify a continuation.
export async function explore({
  scenarios, transitions = [], exploration = {}, pixelRatio = 2, probe, signal,
}) {
  const mode = explorationMode(exploration)
  const prefixes = new Map(), skipped = []
  if (mode === 'declared') return { scenarios, transitions, prefixes, skipped }
  const policy = identityPolicy(exploration.identity)
  const { maxDepth = 5, maxStates = 100, maxActions = 200, replays = 1, actions = [] } = exploration
  budget(maxDepth, 0, 'maxDepth')
  budget(maxStates, 1, 'maxStates')
  budget(maxActions, 0, 'maxActions')
  budget(replays, 1, 'replays')
  const allowed = allowList(actions)
  const roots = scenarios.filter(state => state.entry === true)
  if (!roots.length) throw Error('Exploration requires a declared entry')
  if (roots.length > maxStates) throw Error('Exploration state budget cannot fit all entries')
  const states = new Map(scenarios.map(s => [s.id, { ...s }]))
  const outgoing = new Map(), edges = [...transitions]
  for (const edge of transitions) {
    if (edge.safe !== true) throw Error('Unapproved exploration step')
    if (!outgoing.has(edge.from)) outgoing.set(edge.from, new Map())
    outgoing.get(edge.from).set(edge.action, edge)
  }
  const queue = [], nodes = new Map(), groups = new Map()
  const arrivals = [], conflicts = []
  let probes = 0, attempts = 0

  async function inspect(scenario, steps) {
    let first
    for (let i = 0; i < replays; i++) {
      signal?.throwIfAborted()
      const result = observation(await probe({ scenario, steps, states }), policy)
      signal?.throwIfAborted()
      probes++
      if (first && difference(first, result))
        throw Error('Unstable exploration replay from ' + scenario.id)
      first = result
    }
    if (steps.length) attempts++
    const path = steps.map(e => e.action)
    const arrival = {
      id: fingerprint([scenario.id, path]), entry: scenario.id, path, businessId: first.businessId,
      ...(first.appTheme !== undefined && { appTheme: first.appTheme }),
      signature: first.signature, digests: first.digests,
    }
    arrivals.push(arrival)
    return { observed: first, arrival }
  }

  function group(scenario, businessId, appTheme) {
    const key = JSON.stringify([scope(scenario, pixelRatio), businessId, appTheme])
    if (!groups.has(key)) groups.set(key, [])
    return groups.get(key)
  }

  function enqueue(id, scenario, steps, sample, variants, status, original) {
    const { observed, arrival } = sample
    const state = states.get(id)
    if (nodes.has(id)) throw Error('Conflicting exploration identity')
    state.signature = observed.signature
    Object.assign(arrival, { state: id, status })
    const node = { id, scenario, steps, observed, arrival, variants, original, outcomes: new Map() }
    variants.push(node)
    nodes.set(id, node)
    prefixes.set(id, { scenario, steps })
    queue.push(node)
    return node
  }

  function permitted(from, action, original) {
    const rule = allowed(from, action, original)
    if (rule?.safe !== true) return
    const { label, input, motion, settleMs } = rule
    return { from, action, label, input, motion, settleMs, safe: true, discovered: true }
  }

  function candidates(node) {
    const { id: from, observed, original } = node
    const declared = outgoing.get(from)
    const result = new Map(mode === 'hybrid' ? declared : [])
    for (const action of observed.actions) {
      if (result.has(action)) continue
      const candidate = permitted(from, action, original)
      if (!candidate) {
        // No unapproved candidate string may appear in any trace or report.
        skipped.push({ from, reason: 'not-allowed' })
        continue
      }
      result.set(action, declared?.get(action) ?? candidate)
    }
    return result
  }

  function limit(steps, edge, comparing = false) {
    if (steps.length >= maxDepth) return 'depth-limit'
    if (attempts >= maxActions) return 'action-limit'
    // A comparison may expose both a distinct source and a new destination.
    const need = comparing ? 2 : nodes.has(edge.to) ? 0 : 1
    if (nodes.size + need > maxStates) return 'state-limit'
  }

  function splitPoint({ scenario, sample: { observed, arrival }, first }, reason) {
    // Equal visible signatures can still differ by what the next input does.
    // In that case replaying the original prefix is part of the identity.
    const variant = reason === 'outcome'
      ? fingerprint([observed.signature, arrival.id]) : observed.signature
    const id = 'variant-' + fingerprint([scope(scenario, pixelRatio), observed.businessId, observed.appTheme, variant])
    return { id, variant, original: first.original ?? first.id }
  }

  function split(task, reason, checked = [], action) {
    const { scenario, steps, sample, first } = task
    const incoming = steps.at(-1)
    if (!incoming.discovered) throw Error('Declared transition has conflicting target identities: ' +
      incoming.from + ' / ' + incoming.action + ' (' + reason + ')')
    const { observed, arrival } = sample
    const base = states.get(first.id)
    const { id, variant, original } = splitPoint(task, reason)
    base.variantId ??= reason === 'outcome'
      ? fingerprint([first.observed.signature, first.arrival.id]) : first.observed.signature
    if (states.has(id) || nodes.size >= maxStates) throw Error('Conflicting exploration variant')
    const state = discoveredState(id, scenario, observed)
    states.set(id, { ...state, businessId: observed.businessId, variantId: variant })
    incoming.to = id
    const node = enqueue(id, scenario, steps, sample, first.variants, 'split', original)
    conflicts.push({
      first: first.arrival.id, other: arrival.id, reason, resolution: 'split',
      ...(action !== undefined && { action }), compared: checked.map(item => item.edge.action),
      unexpanded: [],
    })
    return node
  }

  // Only proven variants get a new point and independent onward edges.
  // A coarse unresolved target keeps its own before/after evidence but
  // cannot make the first prefix's continuation reachable.
  function unresolved(task, reason, checked, pending) {
    const { first, steps, sample: { arrival } } = task
    const incoming = steps.at(-1)
    if (!incoming.discovered) throw Error('Declared transition target identity is unresolved: ' +
      incoming.from + ' / ' + incoming.action + ' (' + reason + ')')
    incoming.to = first.id
    arrival.state = first.id
    incoming.unresolved = true
    arrival.status = 'unresolved'
    // A comparison observed a business identity but did not establish a
    // graph point. Its counterpart may itself split later in the queue.
    for (const { sample } of checked) sample.arrival.status = 'comparison'
    conflicts.push({
      first: first.arrival.id, other: arrival.id, reason, resolution: 'unresolved',
      compared: checked.map(item => item.edge.action), unexpanded: pending.map(e => e.action),
    })
    skipped.push({ from: incoming.from, action: incoming.action, reason: 'identity-conflict', arrival: arrival.id })
    if (reason.endsWith('-limit'))
      for (const edge of pending)
        skipped.push({ from: first.id, action: edge.action, reason, arrival: arrival.id })
  }

  function connect(source, edge, sample) {
    const { observed, arrival } = sample
    const scenario = source.scenario
    const { businessId } = observed
    const declared = edge.to === undefined ? undefined : states.get(edge.to)
    if (edge.to !== undefined && (businessId !== (declared?.businessId ?? edge.to) ||
        observed.appTheme !== declared?.appTheme))
      throw Error('Exploration target mismatch: ' + source.id + ' / ' + edge.action)
    const variants = group(scenario, businessId, observed.appTheme)
    const matching = variants.filter(item => item.observed.signature === observed.signature)
    const ancestors = [scenario.id, ...source.steps.map(step => step.to)].reverse()
    const cycle = ancestors.map(id => nodes.get(id)).find(node => matching.includes(node))
    const first = cycle ?? matching[0] ?? variants[0]
    let id = declared?.id ?? first?.id
    if (!id) {
      const matches = scenarios.filter(s =>
        (s.businessId ?? s.id) === businessId && observed.appTheme === s.appTheme &&
        scope(s, pixelRatio) === scope(scenario, pixelRatio))
      if (matches.length > 1) throw Error('Ambiguous discovered business identity')
      id = matches[0]?.id ?? (scenario.scenario !== undefined || observed.appTheme !== undefined
        ? 'discovered-' + fingerprint([scenario.scenarioId, businessId, observed.appTheme]) : businessId)
      if (states.has(id) && !matches.length)
        throw Error('Exploration state conflicts with an existing role, profile or browser environment')
      if (!states.has(id)) states.set(id, discoveredState(id, scenario, observed))
    }
    const measured = edge.discovered ? { ...edge, to: id, discoveryEntry: scenario.id } : edge
    if (edge.discovered) edges.push(measured)
    const steps = [...source.steps, measured]
    source.outcomes.set(edge.action, observed)
    if (!first) {
      enqueue(id, scenario, steps, sample, variants, 'new')
      return
    }
    if (id !== first.id) throw Error('Conflicting declared exploration identity')
    arrival.state = id
    if (cycle && (cycle !== source || !edge.discovered)) {
      arrival.status = 'cycle'
      return
    }
    const task = { first, scenario, steps, sample }
    if (!matching.length) split(task, difference(first.observed, observed))
    else queue.push({ alternative: task })
  }

  async function compare(task) {
    const { first, scenario, steps } = task
    const checked = []
    // More than two prefixes may collide. A new point must differ from
    // every remaining candidate, including splits made earlier in this queue.
    let possible = first.variants.filter(node => node.observed.signature === first.observed.signature)
    // Never authorize a new branch with a declared edge that only applies
    // to its original point. Compare only advertised, explicitly safe inputs.
    const point = splitPoint(task, 'outcome')
    const pending = [...first.candidates.values()].filter(e => {
      if (!e.discovered) return false
      const candidate = permitted(point.id, e.action, point.original)
      if (!candidate || fingerprint({ ...candidate, from: first.id }) !== fingerprint(e)) return false
      return possible.every(node => {
        const own = node.candidates?.get(e.action)
        return own?.discovered && fingerprint({ ...own, from: first.id }) === fingerprint(e)
      })
    })
    while (pending.length) {
      signal?.throwIfAborted()
      const edge = pending[0]
      const reason = limit(steps, edge, true)
      if (reason) return unresolved(task, reason, checked, pending)
      if (possible.some(node => !node.outcomes.has(edge.action)))
        return unresolved(task, 'indistinguishable', checked, pending)
      if (edge.input !== undefined) validateInput(edge.input, scenario)
      const sample = await inspect(scenario, [...steps, edge])
      checked.push({ edge, sample })
      pending.shift()
      possible = possible.filter(node => !difference(node.outcomes.get(edge.action), sample.observed))
      if (!possible.length) {
        const node = split(task, 'outcome', checked, edge.action)
        // Promote these probes into the plan without spending the same
        // action twice. Formal capture will still replay and verify them.
        node.candidates = candidates(node)
        for (const item of checked) {
          const own = node.candidates.get(item.edge.action)
          if (!own?.discovered || fingerprint({ ...own, from: first.id }) !== fingerprint(item.edge))
            throw Error('Conflicting permissions for split exploration point')
          connect(node, own, item.sample)
        }
        return
      }
      task.first = possible[0]
    }
    const reason = !checked.length && first.observed.actions.length ? 'not-allowed' : 'indistinguishable'
    unresolved(task, reason, checked, pending)
  }

  for (const entry of roots) {
    const sample = await inspect(entry, [])
    if (sample.observed.businessId !== (entry.businessId ?? entry.id) || sample.observed.appTheme !== entry.appTheme)
      throw Error('Exploration entry mismatch: ' + entry.id)
    enqueue(entry.id, entry, [], sample, group(entry, sample.observed.businessId, entry.appTheme), 'entry')
  }

  for (let i = 0; i < queue.length; i++) {
    signal?.throwIfAborted()
    const node = queue[i]
    if (node.alternative) {
      await compare(node.alternative)
      continue
    }
    node.candidates ??= candidates(node)
    for (const edge of node.candidates.values()) {
      signal?.throwIfAborted()
      if (node.outcomes.has(edge.action)) continue
      const reason = limit(node.steps, edge)
      if (reason) {
        skipped.push({ from: node.id, action: edge.action, reason })
        continue
      }
      if (edge.input !== undefined) validateInput(edge.input, node.scenario)
      const sample = await inspect(node.scenario, [...node.steps, edge])
      connect(node, edge, sample)
    }
  }
  const comparisons = arrivals.filter(a => a.status === 'comparison').length
  return {
    scenarios: [...states.values()], transitions: edges, prefixes, skipped,
    explorationSummary: {
      mode, limits: { maxDepth, maxStates, maxActions, replays },
      complete: skipped.length === 0, states: nodes.size, edges: attempts - comparisons, probes,
      comparisons, arrivals, conflicts,
    },
  }
}
