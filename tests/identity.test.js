import { test, expect } from 'bun:test'
import { rejects } from 'node:assert/strict'
import { readlink } from 'node:fs/promises'
import { join } from 'node:path'
import { buildAtlas } from '../src/build.js'
import { readExperience, verifyExperience, inspectPacket } from '../src/verify.js'
import { queryPacket } from '../src/query.js'
import { reviewPacket } from '../src/experience.js'
import { action, desktop, narrow, ordersSite, choices, steps } from './orders.js'

function orders(site, identity) {
  const labels = { page: '选择本页', all: '选择全部', back: '返回', preview: '预览', cancel: '取消' }
  return {
    ...site,
    scenarios: [{ ...desktop, id: 'orders', entry: true, route: '/orders' }],
    exploration: {
      mode: 'discovered', identity,
      actions: Object.entries(labels).map(([id, label]) => ({ ...action(id), label })),
    },
    journeys: choices.map(id => ({ id, entry: 'orders', actions: steps(id) })),
    requirements: { journeys: choices },
  }
}

const coarse = `
  window.atlasIdentify = () => mode()
  let expected = 0
  document.addEventListener('click', event => {
    const action = event.target.dataset.action
    if (action === 'all') expected = 12480
    if (action === 'page') expected = 50
    if (action === 'back') expected = 0
    if (expected !== count() || action === 'preview' && mode() !== 'preview')
      throw Error('Incorrect selection in preview')
  })
`

function assertPreviews(packet) {
  const { states, edges, journeys, exploration } = packet
  expect(states).toHaveLength(5)
  expect(edges).toHaveLength(8)
  expect(journeys).toHaveLength(2)
  expect(exploration.complete).toBe(true)
  expect(exploration.arrivals.filter(a => a.status === 'cycle')).toHaveLength(4)
  const previews = new Set(), selected = new Set(), images = new Set()
  for (const choice of choices) {
    const { steps: trail } = queryPacket(packet, 'journey', [choice])
    const [start, preview, cancel, back] = trail
    selected.add(start.to)
    previews.add(preview.to)
    images.add(preview.after)
    expect(trail.map(step => step.action)).toEqual(steps(choice))
    expect(trail.map(step => step.to)).toEqual([start.to, preview.to, start.to, 'orders'])
    expect(back.from).toBe(start.to)
    expect(cancel.beforeSignature).toBe(preview.afterSignature)
    expect(preview.beforeSignature).toBe(start.afterSignature)
    expect(queryPacket(packet, 'path', ['orders', preview.to]).actions).toEqual([choice, 'preview'])
    const endpoint = states.find(s => s.id === preview.to)
    expect(endpoint.image).toBe(preview.after)
    expect(endpoint.signature).toBe(preview.afterSignature)
    expect(endpoint.path).toEqual([choice, 'preview'])
    for (const step of trail) {
      const isolated = edges.find(e => e.from === step.from && e.action === step.action)
      expect(isolated).toMatchObject({ verified: true, to: step.to, transitionId: step.transitionId })
      expect(isolated.observationId).not.toBe(step.observationId)
    }
    const view = queryPacket(packet, 'inspect', [start.to])
    expect(reviewPacket(view)).toEqual(view)
  }
  expect(selected.size).toBe(2)
  expect(previews.size).toBe(2)
  expect(images.size).toBe(2)
}

test('coarse order IDs split by independently hashed scope, keep both previews and terminate cycles', () =>
  ordersSite(async (site, script) => {
    await script(coarse + `
      window.atlasDiscriminators = () => ({
        privateScopeField: 'secret-raw-' + count(), ignored: performance.now()
      })
      const prepare = window.atlasPrepare
      window.atlasPrepare = s => {
        if ('signature' in s || 'variantId' in s) throw Error('Unexpected expected identity')
        prepare(s)
        history.replaceState({}, '', '/private-prefix/orders?token=private-query#private-fragment')
        const time = document.createElement('time')
        time.hidden = true
        document.body.append(time)
        setInterval(() => time.textContent = String(Date.now()), 1)
      }
    `)
    const options = orders(site, { fields: ['privateScopeField'], structure: true, route: true })
    options.exploration.replays = 2
    await buildAtlas(options)
    const first = await readExperience(site.root)
    assertPreviews(first)
    const { conflicts, arrivals, probes, comparisons } = first.exploration
    expect(queryPacket(first, 'summary', []).exploration)
      .toMatchObject({ arrivalCount: arrivals.length, splitCount: 2, unresolvedCount: 0 })
    expect(queryPacket(first, 'coverage', []).exploration.arrivals).toEqual(arrivals)
    expect(conflicts.map(c => c.reason)).toEqual(['business', 'business'])
    expect(probes).toBe(arrivals.length * 2)
    expect(comparisons).toBe(0)
    for (const id of ['selected', 'preview']) {
      const aliases = first.states.filter(s => s.businessId === id)
      expect(aliases).toHaveLength(2)
      expect(new Set(aliases.map(s => s.variantId)).size).toBe(2)
      expect(aliases.every(s => s.variantId === s.signature)).toBe(true)
    }
    for (const name of ['manifest.json', 'experience.json']) {
      const content = await Bun.file(join(site.root, 'latest', name)).text()
      for (const secret of ['privateScopeField', 'secret-raw-', 'private-query', 'private-fragment', 'private-prefix'])
        expect(content).not.toContain(secret)
    }
    await verifyExperience(site.root)
    const again = await buildAtlas(options)
    expect(again).toMatchObject({ reusedStates: 5, reusedEdges: 8, reusedJourneys: 2 })
    const reused = await readExperience(site.root)
    expect(reused.exploration).toEqual(first.exploration)
    expect(reused.observations).toEqual(first.observations)
    expect(reused.batchId).not.toBe(first.batchId)
    await buildAtlas({ ...options, cache: false })
    const fresh = await readExperience(site.root)
    assertPreviews(fresh)
    const plan = ({ exploration }) => ({
      ...exploration, arrivals: exploration.arrivals.map(({ observationId, ...a }) => a),
    })
    expect(plan(fresh)).toEqual(plan(first))
    expect(fresh.states.map(s => [s.id, s.image])).toEqual(first.states.map(s => [s.id, s.image]))
    expect(fresh.observations).not.toEqual(first.observations)
    for (const tamper of [
      p => p.exploration.arrivals.pop(),
      p => { p.exploration.arrivals[1].observationId = p.exploration.arrivals[2].observationId },
      p => p.exploration.conflicts.shift(),
      p => { p.exploration.arrivals[0].digests.route = 'a'.repeat(64) },
      p => { p.exploration.conflicts[0].reason = 'structure' },
      p => { p.exploration.arrivals[1].path = ['page'] },
      p => { p.exploration.arrivals.at(-1).status = 'new' },
      p => { p.states[1].variantId = p.states[2].variantId },
      p => { p.edges[0].afterSignature = p.edges[1].afterSignature },
      p => { p.journeys[0].steps[0].afterSignature = p.journeys[1].steps[0].afterSignature },
    ]) {
      const changed = structuredClone(first)
      tamper(changed)
      expect(() => inspectPacket(changed)).toThrow()
    }
  }), 90000)

test('equal IDs, signatures and action sets split when replayed previews reveal different outcomes', () =>
  ordersSite(async (site, script) => {
    await script(coarse + `
      window.atlasIdentify = () => mode() === 'preview' ? 'preview-' + scope() : mode()
    `)
    const options = orders(site)
    options.exploration.maxActions = 8
    await buildAtlas(options)
    const packet = await readExperience(site.root)
    assertPreviews(packet)
    const { exploration } = packet
    expect(exploration).toMatchObject({ states: 5, edges: 8, probes: 9, comparisons: 0 })
    expect(exploration.conflicts).toHaveLength(1)
    expect(exploration.conflicts[0]).toMatchObject({
      reason: 'outcome', resolution: 'split', action: 'preview', compared: ['back', 'preview'], unexpanded: [],
    })
    const selected = packet.states.filter(s => s.businessId === 'selected')
    expect(selected[0].signature).toBe(selected[1].signature)
    expect(selected[0].variantId).not.toBe(selected[1].variantId)
    for (const { id, steps } of packet.journeys) expect(steps[1].observedTo).toBe('preview-' + id)
    const [conflict] = exploration.conflicts
    const outcomes = [conflict.first, conflict.other].map(id => {
      const arrival = exploration.arrivals.find(a => a.id === id)
      const receipt = packet.observations.find(o => o.id === arrival.observationId)
      const incoming = packet.edges.find(e => e.observationId === receipt.id)
      const edge = packet.edges.find(e => e.from === arrival.state && e.action === conflict.action)
      expect(receipt.media).toContain(incoming.after)
      expect(incoming.to).toBe(edge.from)
      expect(packet.media.some(m => m.ref === edge.after)).toBe(true)
      return edge.observedTo
    })
    expect(outcomes).toEqual(['preview-all', 'preview-page'])
    for (const tamper of [
      c => { c.action = 'back' }, c => { c.compared.pop() }, c => { c.first = c.other },
    ]) {
      const changed = structuredClone(packet)
      tamper(changed.exploration.conflicts[0])
      expect(() => inspectPacket(changed)).toThrow()
    }
    await verifyExperience(site.root)
  }), 45000)

test('indistinguishable arrivals preserve both frames and block inferred continuations, requirements and journeys', () =>
  ordersSite(async (site, script) => {
    await script(coarse)
    const { journeys, requirements, ...options } = orders(site)
    await buildAtlas(options)
    const packet = await readExperience(site.root)
    const pending = packet.edges.find(e => e.action === 'page')
    const first = packet.edges.find(e => e.action === 'all')
    expect(pending).toMatchObject({ unresolved: true, verified: false, from: 'orders', to: 'selected' })
    expect(pending.after).not.toBe(first.after)
    expect(pending.observationId).not.toBe(first.observationId)
    expect(packet.exploration).toMatchObject({ complete: false, comparisons: 2, states: 3, edges: 5, probes: 8 })
    const [conflict] = packet.exploration.conflicts
    const arrival = id => packet.exploration.arrivals.find(a => a.id === id)
    expect(arrival(conflict.other).observationId).toBe(pending.observationId)
    expect(arrival(conflict.first).observationId).toBe(first.observationId)
    expect(packet.exploration.arrivals.filter(a => a.status === 'comparison')
      .every(a => a.observationId === undefined)).toBe(true)
    expect(conflict).toMatchObject({ resolution: 'unresolved', reason: 'indistinguishable',
      compared: ['back', 'preview'], unexpanded: [] })
    expect(packet.skipped).toContainEqual({
      reason: 'identity-conflict', from: 'orders', action: 'page', arrival: conflict.other,
    })
    expect(packet.limitations).toContain('unresolved-identities')
    expect(packet.coverage.unverifiedEdges).toEqual([{ from: 'orders', action: 'page', to: 'selected' }])
    expect(queryPacket(packet, 'path', ['orders', 'preview']).actions).toEqual(['all', 'preview'])
    const view = queryPacket(packet, 'inspect', ['orders'])
    expect(reviewPacket(view)).toEqual(view)
    const unsafe = structuredClone(view)
    unsafe.state.signature = 'private-text'
    expect(() => reviewPacket(unsafe)).toThrow(/signature/)
    expect(queryPacket(packet, 'summary', []).exploration.unresolvedCount).toBe(1)
    const sample = view.observations.find(o => o.id === pending.observationId)
    expect(sample.media).toEqual([pending.before, pending.after])
    expect(sample.media).not.toContain(first.after)
    await verifyExperience(site.root)
    for (const tamper of [
      p => { p.skipped.length = 0 }, p => { p.exploration.conflicts[0].compared.pop() },
      p => { p.exploration.comparisons = 0 }, p => { p.edges[1].verified = true },
      p => { p.exploration.arrivals.find(a => a.status === 'comparison').state = 'orders' },
      p => { p.exploration.arrivals.find(a => a.status === 'comparison').observationId = first.observationId },
      p => { delete p.edges[1].unresolved }, p => { p.edges[1].after = first.after },
      p => { p.exploration.conflicts[0].resolution = 'split' },
    ]) {
      const changed = structuredClone(packet)
      tamper(changed)
      expect(() => inspectPacket(changed)).toThrow()
    }
    const latest = join(site.root,'latest'), original = await readlink(latest)
    await rejects(buildAtlas({ ...options, journeys }), /Unresolved journey target/)
    await rejects(buildAtlas({ ...options, requirements: { edges: packet.coverage.unverifiedEdges } }), /missingEdges/)
    expect(await readlink(latest)).toBe(original)
  }), 45000)

test('normalized structure and route can independently detect a different destination', () =>
  ordersSite(async (site, script) => {
    for (const key of ['structure', 'route']) {
      await script(coarse + `
        window.atlasActions = () => mode() === 'orders' ? ['page', 'all'] : []
        document.addEventListener('click', () => {
          const item = document.createElement('section')
          item.textContent = 'clock-' + performance.now()
          item.id = 'unstable-' + Math.random()
          item.setAttribute('class','private-class-' + count())
          if ('${key}' === 'structure' && scope() === 'page') item.setAttribute('role','alert')
          document.body.append(item)
          const path = '${key}' === 'route' ? '/private-route-' + count() : '/orders'
          history.replaceState({}, '', path + '?time=' + Date.now() + '#private-value')
        })
      `)
      const { journeys, requirements, ...options } = orders(site, { structure: true, route: true })
      await buildAtlas(options)
      const packet = await readExperience(site.root)
      expect(packet.exploration.conflicts).toHaveLength(1)
      expect(packet.exploration.conflicts[0]).toMatchObject({ reason: key, resolution: 'split', compared: [] })
      const [, a, b] = packet.exploration.arrivals
      const other = key === 'route' ? 'structure' : 'route'
      expect(a.digests[other]).toBe(b.digests[other])
      expect(JSON.stringify(packet)).not.toMatch(/private-|clock-|unstable-/)
    }
  }), 30000)

test('a discovered application theme belongs to the business point even when all other signals match', () =>
  ordersSite(async (site, script) => {
    await script(`window.atlasActions = () => ['switch']`)
    await buildAtlas({ ...site, scenarios: [desktop],
      states: [{ id: 'start', businessId: 'orders', scenario: desktop.id, appTheme: 'paper', entry: true, route: '/orders' }],
      exploration: { mode: 'discovered', actions: [action('switch')] },
      journeys: [{ id: 'roundtrip', entry: 'start', actions: ['switch','switch'] }],
    })
    const packet = await readExperience(site.root)
    expect(packet.scenarios).toHaveLength(1)
    expect(packet.states.map(s => [s.observedId, s.observedAppTheme, s.theme])).toEqual([
      ['orders', 'paper', 'light'], ['orders', 'ink', 'light'],
    ])
    expect(packet.exploration.arrivals.map(a => a.appTheme)).toEqual(['paper', 'ink', 'paper'])
    expect(packet.exploration.conflicts).toEqual([])
    expect(packet.journeys[0].steps.at(-1).to).toBe('start')
  }), 20000)

test('missing, unsafe and changing identity values fail privately before publication', () =>
  ordersSite(async (site, script) => {
    const { journeys, requirements, ...options } = orders(site, { fields: ['field'] })
    for (const body of [
      '', 'window.atlasDiscriminators = () => ({ other: 1 })',
      'window.atlasDiscriminators = () => ({ field: { secret: "private-value" } })',
      'window.atlasDiscriminators = () => { throw Error("private-value") }',
    ]) {
      await script(body)
      await rejects(buildAtlas(options), error =>
        error.message.includes('Missing or invalid exploration identity signals') &&
        !error.message.includes('private-value'))
    }
    await script(`let n = 0
      window.atlasDiscriminators = () => ({ field: ++n })`)
    await rejects(buildAtlas(options), /Exploration identity changed/)
    for (const field of ['variantId', 'signature', 'arrivals', 'unresolved']) {
      const scenarios = [{ ...options.scenarios[0], [field]: 'invented' }]
      await rejects(buildAtlas({ ...options, scenarios }), /assigned by the runner/)
    }
  }), 20000)

test('budget exhaustion records the exact unexpanded suffix without executing an extra preview', () =>
  ordersSite(async (site, script) => {
    await script(coarse + `
      document.addEventListener('click', () => {
        if (mode() === 'preview' && count() === 50) throw Error('Over-budget comparison')
      })
      window.atlasIdentify = () => mode() === 'preview' ? 'preview-' + scope() : mode()
    `)
    const { journeys, requirements, ...options } = orders(site)
    options.exploration.maxActions = 5
    await buildAtlas(options)
    const packet = await readExperience(site.root)
    const [conflict] = packet.exploration.conflicts
    expect(conflict).toMatchObject({ resolution: 'unresolved', reason: 'action-limit',
      compared: ['back'], unexpanded: ['preview'] })
    expect(packet.exploration.arrivals.find(a => a.id === conflict.other).path).toEqual(['page'])
    expect(packet.skipped).toContainEqual({ from: 'selected', action: 'preview',
      arrival: conflict.other, reason: 'action-limit' })
    expect(packet.states.some(s => s.businessId === 'preview-page')).toBe(false)
    expect(packet.exploration).toMatchObject({ states: 3, edges: 4, comparisons: 1, probes: 6 })
    const tampered = structuredClone(packet)
    tampered.exploration.conflicts[0].unexpanded.length = 0
    expect(() => inspectPacket(tampered)).toThrow()
    await verifyExperience(site.root)
  }), 30000)

test('the same coarse IDs split independently inside each named order scenario in one batch', () =>
  ordersSite(async (site, script) => {
    await script(coarse + `
      window.atlasDiscriminators = () => ({ selection: count() })
    `)
    const base = orders(site, { fields: ['selection'] })
    const scenarios = [desktop, narrow]
    const states = scenarios.map(s => ({
      id: s.id + '/start', scenario: s.id, businessId: 'orders', entry: true, route: '/orders',
    }))
    const journeys = states.flatMap(({ id, scenario }) => choices.map(choice => ({
      id: scenario + '/' + choice, entry: id, actions: steps(choice),
    })))
    await buildAtlas({ ...base, scenarios, states, journeys, requirements: { journeys: journeys.map(j => j.id) } })
    const packet = await readExperience(site.root)
    expect(packet.states).toHaveLength(10)
    expect(packet.exploration.conflicts).toHaveLength(4)
    expect(new Set(packet.observations.map(o => o.batchId))).toEqual(new Set([packet.batchId]))
    const previews = new Set()
    for (const { id, locale } of scenarios) {
      const entry = id + '/start'
      const scenario = packet.scenarios.find(s => s.observed.locale === locale)
      const other = states.find(s => s.id !== entry)
      for (const choice of choices) {
        const journey = queryPacket(packet, 'journey', [id + '/' + choice])
        const preview = journey.steps[1]
        previews.add(preview.to)
        expect(journey.scenarioId).toBe(scenario.id)
        expect(journey.steps.every(s => s.scenarioId === scenario.id && s.fidelity.locale === locale)).toBe(true)
        expect(journey.steps[2].to).toBe(preview.from)
        expect(journey.steps.at(-1).to).toBe(entry)
        expect(queryPacket(packet, 'path', [entry, preview.to]).actions).toEqual([choice, 'preview'])
        expect(queryPacket(packet, 'path', [other.id, preview.to]).reachable).toBe(false)
      }
    }
    expect(previews.size).toBe(4)
    await verifyExperience(site.root)
  }), 60000)
