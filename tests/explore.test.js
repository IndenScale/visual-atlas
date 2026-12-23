import { test, expect } from 'bun:test'
import { rejects } from 'node:assert/strict'
import { explore } from '../src/explore.js'

const entry = {
  id: 'A', entry: true, route: '/start?private', theme: 'dark', width: 400, height: 300, touch: true,
  role: 'member', profile: 'desktop', name: 'Home', group: 'Personal', data: 'private',
}
const rule = (action, extra) => ({ action, label: action, safe: true, ...extra })
const edge = (from, action, to) => ({ ...rule(action), from, to })
const discovered = (actions, settings) => ({
  scenarios: [entry],
  exploration: { mode: 'discovered', actions: actions.map((a) => rule(a)), ...settings },
})

test('hybrid expands declared prefixes, retains cycles and keeps unapproved candidate IDs private', async () => {
  const calls = []
  const plan = await explore({
    scenarios: [entry, { ...entry, id: 'B', entry: false }],
    transitions: [edge('A', 'open', 'B')],
    exploration: {
      mode: 'hybrid',
      actions: [
        rule('next', { from: 'B', input: { type: 'tap', selector: 'button' } }),
        rule('return'), rule('blocked'), rule('blocked', { safe: false, from: 'B' }),
      ],
    },
    async probe({ scenario, steps }) {
      expect(scenario).toBe(entry)
      const path = steps.map((step) => step.action).join('/')
      calls.push(path)
      const id = { '': 'A', open: 'B', 'open/next': 'C', 'open/next/return': 'A' }[path]
      return { id, actions: { A: ['not-authorized?token=secret'], B: ['blocked', 'next'], C: ['return'] }[id] }
    },
  })
  expect(calls).toEqual(['', 'open', 'open/next', 'open/next/return'])
  expect(plan.scenarios[2]).toEqual({
    id: 'C', discovered: true, discoveryEntry: 'A', entry: false, width: 400, height: 300, theme: 'dark', touch: true,
    signature: expect.stringMatching(/^[a-f0-9]{64}$/),
  })
  expect(plan.transitions.map((e) => e.to)).toEqual(['B', 'C', 'A'])
  expect(plan.prefixes.get('C').steps).toEqual(plan.transitions.slice(0, 2))
  expect(plan.skipped).toEqual([{ from: 'A', reason: 'not-allowed' }, { from: 'B', reason: 'not-allowed' }])
  expect(JSON.stringify(plan)).not.toContain('not-authorized')
  expect(plan.explorationSummary).toMatchObject({ states: 3, edges: 3, complete: false, probes: 4 })
})

test('multi-source BFS retains the shortest deterministic prefix and checks replay stability', async () => {
  const calls = []
  const plan = await explore({
    ...discovered(['b', 'a', 'c'], { replays: 2 }),
    scenarios: [entry, { ...entry, id: 'E' }],
    async probe({ scenario, steps }) {
      const path = [scenario.id, ...steps.map((e) => e.action)].join('/')
      calls.push(path)
      const id = { A: 'A', E: 'E', 'A/a': 'B', 'A/b': 'C', 'E/c': 'C', 'A/a/c': 'C' }[path]
      const actions = { A: ['b', 'a'], E: ['c'], B: ['c'], C: [] }[id]
      return { id, actions: calls.length % 2 ? actions : actions.reverse() }
    },
  })
  expect(calls.filter((_, i) => i % 2 === 0)).toEqual(['A', 'E', 'A/a', 'A/b', 'E/c', 'A/a/c'])
  expect(plan.prefixes.get('C').steps.map((step) => step.action)).toEqual(['b'])
  expect(plan.explorationSummary).toMatchObject({ complete: false, probes: 12 })
  const { arrivals, conflicts } = plan.explorationSummary
  expect(arrivals.filter(a => a.state === 'C').map(a => [a.entry, a.path, a.status])).toEqual([
    ['A', ['b'], 'new'], ['E', ['c'], 'unresolved'], ['A', ['a','c'], 'unresolved'],
  ])
  expect(conflicts.map(c => c.reason)).toEqual(['indistinguishable', 'indistinguishable'])
  for (const changed of [{ id: 'X', actions: [] }, { id: 'A', actions: ['different'] }]) {
    let count = 0
    await rejects(explore({
      ...discovered([], { replays: 2 }),
      probe: () => count++ ? changed : { id: 'A', actions: [] },
    }), /Unstable exploration replay/)
  }
})

test('exploration budgets prevent action dispatch and record why the frontier stopped', async () => {
  for (const [budget, reason] of [
    [{ maxDepth: 0 }, 'depth-limit'],
    [{ maxStates: 1 }, 'state-limit'],
    [{ maxActions: 0 }, 'action-limit'],
  ]) {
    const plan = await explore({
      ...discovered(['open'], budget),
      probe({ steps }) {
        expect(steps).toHaveLength(0)
        return { id: 'A', actions: ['open'] }
      },
    })
    expect(plan.skipped).toEqual([{ from: 'A', action: 'open', reason }])
    expect(plan.explorationSummary.complete).toBe(false)
    expect(plan.transitions).toHaveLength(0)
  }
})

test('discovery fails closed on invalid policies, inconsistent observations and cross-scope aliases', async () => {
  const probe = ({ steps }) => steps.length ? { id: 'B', actions: [] } : { id: 'A', actions: ['go'] }
  const config = { ...discovered(['go']), probe }
  for (const different of [
    { width: 500 }, { height: 400 }, { role: 'admin' }, { profile: 'mobile' },
    { touch: false }, { theme: 'light' }, { pixelRatio: 1 },
  ])
    await rejects(explore({
      ...config, scenarios: [entry, { ...entry, id: 'B', entry: false, ...different }],
    }), /conflicts/)
  await rejects(explore({ ...config, scenarios: [{ ...entry, entry: false }] }), /declared entry/)
  await rejects(explore({ ...config, transitions: [edge('A', 'go', 'A')] }), /target mismatch/)
  await rejects(explore({ ...config, probe: () => ({ id: 'A', actions: ['go', 'go'] }) }), /Duplicate/)
  await rejects(explore({ ...config, signal: AbortSignal.abort() }), /aborted/i)
  for (const invalid of [
    { maxActions: -1 }, { maxDepth: 0.5 }, { replays: 0 }, { maxStates: 0 }, { mode: 'unsafe' },
    { actions: [rule('go'), rule('go')] }, { actions: [rule('go', { inputType: 'type' })] },
  ])
    await rejects(explore({ ...config, exploration: { ...config.exploration, ...invalid } }))
})

function branches(settings, calls, outcome) {
  return explore({
    ...discovered(['left', 'right', 'peek', 'erase'], {
      actions: [rule('left'), rule('right'), rule('peek'), rule('erase'), rule('erase', { from: 'B', safe: false })],
      ...settings,
    }),
    probe({ steps }) {
      const path = steps.map(s => s.action)
      calls.push(path.join('/'))
      if (!path.length) return { id: 'A', actions: ['right', 'left'] }
      if (path.length === 1) return { id: 'B', actions: ['peek', 'erase', 'denied?private'] }
      if (path.length !== 2 || path[1] !== 'peek') throw Error('Unapproved comparison')
      return { id: outcome ? outcome(path[0]) : path[0] + '-result', actions: [] }
    },
  })
}

test('a comparison spends the same depth, action, state and replay budget as a discovered step', async () => {
  for (const [settings, reason] of [
    [{ maxActions: 3 }, 'action-limit'], [{ maxStates: 4 }, 'state-limit'], [{ maxDepth: 1 }, 'depth-limit'],
  ]) {
    const calls = []
    const plan = await branches({ ...settings, replays: 2 }, calls)
    expect(calls).not.toContain('right/peek')
    const { conflicts, probes, complete, arrivals } = plan.explorationSummary
    expect(probes).toBe(calls.length)
    expect(probes).toBe(arrivals.length * 2)
    expect(complete).toBe(false)
    expect(conflicts[0]).toMatchObject({ reason, resolution: 'unresolved', compared: [], unexpanded: ['peek'] })
    expect(plan.skipped).toContainEqual({ from: 'B', action: 'peek', reason, arrival: conflicts[0].other })
    expect(plan.transitions.find(e => e.action === 'right').unresolved).toBe(true)
    expect(JSON.stringify(plan)).not.toContain('denied?private')
  }
  const calls = []
  const plan = await branches({ maxActions: 4, maxStates: 5, replays: 2 }, calls)
  expect(calls.filter((_, i) => i % 2)).toEqual(['', 'left', 'right', 'left/peek', 'right/peek'])
  expect(plan.explorationSummary).toMatchObject({ states: 5, edges: 4, comparisons: 0, probes: 10 })
  expect(plan.explorationSummary.conflicts[0]).toMatchObject({ reason: 'outcome', resolution: 'split' })
  expect(JSON.stringify(plan)).not.toMatch(/denied\?private|erase/)
})

test('no replay is authorized by a different graph point, an explicit denial, or a declared edge alone', async () => {
  const actions = [rule('left'), rule('right'), rule('peek', { from: 'B' })]
  const calls = []
  const plan = await branches({ actions }, calls)
  expect(calls).toEqual(['', 'left', 'right', 'left/peek'])
  expect(plan.explorationSummary.conflicts[0]).toMatchObject({
    reason: 'not-allowed', resolution: 'unresolved', compared: [], unexpanded: [],
  })
  const allowedPlan = await branches({}, [])
  const variant = allowedPlan.transitions.find(e => e.action === 'right').to
  for (const ruleOverride of [rule('peek', { from: variant, safe: false }),
    rule('peek', { from: variant, input: { type: 'click', selector: 'button' } })]) {
    const log = []
    const denied = await branches({ actions: [...actions, rule('peek'), ruleOverride] }, log)
    expect(log).toEqual(['', 'left', 'right', 'left/peek'])
    expect(denied.explorationSummary.conflicts[0].reason).toBe('not-allowed')
  }
  const log = []
  const hybrid = await explore({
    scenarios: [entry, ...['B','C'].map(id => ({ ...entry, entry: false, id }))],
    transitions: [edge('B','peek','C')],
    exploration: { mode: 'hybrid', actions },
    probe({ steps }) {
      log.push(steps.map(e => e.action).join('/'))
      return [{ id: 'A', actions: ['left','right'] }, { id: 'B', actions: ['peek'] }, { id: 'C', actions: [] }][steps.length]
    },
  })
  expect(log).toEqual(['','left','right','left/peek'])
  expect(hybrid.explorationSummary.conflicts[0].reason).toBe('not-allowed')
})

test('different candidate sets split without disclosing blocked IDs or expanding a self-loop forever', async () => {
  const plan = await explore({
    ...discovered(['left','right']),
    probe({ steps }) {
      if (!steps.length) return { id: 'A', actions: ['left','right'] }
      return { id: 'B', actions: [steps[0].action === 'left' ? 'blocked-one' : 'blocked-two'] }
    },
  })
  expect(plan.scenarios).toHaveLength(3)
  expect(plan.explorationSummary.conflicts[0]).toMatchObject({ reason: 'actions', resolution: 'split' })
  expect(JSON.stringify(plan)).not.toContain('blocked-')
  const loop = await explore({
    ...discovered(['repeat'], { maxDepth: 1000, maxActions: 1000 }),
    probe: () => ({ id: 'A', actions: ['repeat'] }),
  })
  expect(loop.explorationSummary).toMatchObject({ states: 1, probes: 3, comparisons: 1, complete: false })
  expect(loop.explorationSummary.conflicts[0].reason).toBe('indistinguishable')
})

test('identity options and digests fail closed and the same prefix must have stable signals', async () => {
  for (const identity of [
    null, [], { fields: ['x','x'] }, { fields: [''] }, { fields: 'x' },
    { structure: 'true' }, { route: 1 }, { selector: 'body' },
  ]) await rejects(explore({ ...discovered([], { identity }), probe: () => { throw Error('probed') } }), /identity/)
  const settings = { identity: { fields: ['x'] }, replays: 2 }
  for (const signals of [{}, { business: 'private' }, { business: 'a'.repeat(64), extra: 'raw' }]) {
    await rejects(explore({
      ...discovered([], settings), probe: () => ({ id: 'A', actions: [], signals }),
    }), /Invalid exploration identity digest/)
  }
  let n = 0
  await rejects(explore({
    ...discovered([], settings),
    probe: () => ({ id: 'A', actions: [], signals: { business: (++n).toString().repeat(64) } }),
  }), /Unstable exploration replay/)
})

test('a third arrival must also differ from variants already separated by their consequences', async () => {
  const plan = await explore({
    ...discovered(['all', 'page', 'pageAgain', 'preview']),
    probe({ steps }) {
      if (!steps.length) return { id: 'A', actions: ['pageAgain','page','all'] }
      if (steps.length === 1) return { id: 'selection', actions: ['preview'] }
      return { id: steps[0].action === 'all' ? 'allOrders' : 'pageOrders', actions: [] }
    },
  })
  const { conflicts, arrivals } = plan.explorationSummary
  expect(plan.scenarios).toHaveLength(5)
  expect(conflicts.map(c => c.resolution)).toEqual(['split', 'unresolved'])
  expect(conflicts[1].first).toBe(conflicts[0].other)
  expect(arrivals.find(a => a.id === conflicts[1].other).path).toEqual(['pageAgain'])
  const pending = plan.transitions.find(e => e.action === 'pageAgain')
  expect(pending.to).toBe(plan.transitions.find(e => e.action === 'page').to)
  expect(pending.unresolved).toBe(true)
})

test('a comparison never claims the graph point of a reference target split later in the queue', async () => {
  const plan = await explore({
    ...discovered(['a','b','go']),
    probe({ steps }) {
      if (!steps.length) return { id: 'A', actions: ['a','b'] }
      if (steps.length === 3) return { id: 'X', actions: [] }
      return { id: 'B', actions: ['go'] }
    },
  })
  const { arrivals, conflicts } = plan.explorationSummary
  expect(conflicts.map(c => c.resolution)).toEqual(['unresolved','split'])
  const comparison = arrivals.find(a => a.status === 'comparison')
  expect(comparison).toMatchObject({ path: ['b','go'], businessId: 'B' })
  expect(comparison).not.toHaveProperty('state')
  expect(comparison).not.toHaveProperty('observationId')
})

test('an unresolved arrival cannot give a different entry a path through the main branch', async () => {
  const { replayPaths } = await import('../src/paths.js')
  const { queryPacket } = await import('../src/query.js')
  const { coverage } = await import('../src/graph.js')
  const states = ['first', 'other', 'same', 'preview'].map(id => ({ id, entry: id === 'first', verified: true }))
  const edges = [
    { from: 'first', action: 'choose', to: 'same', unresolved: true, verified: true },
    { from: 'other', action: 'choose', to: 'same', verified: true },
    { from: 'same', action: 'peek', to: 'preview', verified: true },
  ]
  const packet = { schemaVersion: 2, states: replayPaths(states, edges), edges, journeys: [] }
  expect(packet.states.at(-1).reachability).toBe('unreachable')
  expect(queryPacket(packet, 'path', ['first','preview']).reachable).toBe(false)
  expect(queryPacket(packet, 'path', ['other','preview']).actions).toEqual(['choose','peek'])
  expect(coverage(packet, { edges }).missingEdges).toEqual([edges[0]])
})
