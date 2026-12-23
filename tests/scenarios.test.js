import { test, expect } from 'bun:test'
import { rejects } from 'node:assert/strict'
import { readlink } from 'node:fs/promises'
import { join } from 'node:path'
import { buildAtlas } from '../src/build.js'
import { readExperience, verifyExperience, readPerformance } from '../src/verify.js'
import { queryPacket } from '../src/query.js'
import { reviewPacket } from '../src/experience.js'
import { action, desktop, narrow, orderPlan, ordersSite } from './orders.js'

const reverse = obj => Object.fromEntries(Object.entries(obj).reverse())
const handles = packet => packet.states.map(s => [s.id, s.businessId, s.scenarioId, s.observationId])
const standalone = scenario => ({
  scenarios: [scenario], requireInteractions: false,
  states: [{ id: 'list', route: '/orders', entry: true, businessId: 'orders', scenario: scenario.id }],
})

test('one order task captures two independently measured contexts, with stable IDs and scoped timing', () =>
  ordersSite(async (site, script) => {
    const plan = orderPlan([desktop, narrow])
    const performance = { repeats: 1, targets: [
      { id: 'de-list', state: 'narrow/orders', readyDefinition: 'orders-visible' },
      { id: 'zh-page', journey: 'desktop/page', readyDefinition: 'orders-visible' },
    ] }
    const options = { ...site, ...plan, performance,
      requirements: { reachable: ['narrow/preview-all','desktop/preview-page'], journeys: plan.journeys.map(j => j.id) } }
    await script(`
      const prepare = window.atlasPrepare
      window.atlasPrepare = s => {
        const de = innerWidth === 390
        if (s.role !== 'operator' || s.dataCondition !== 'many-orders' || s.serviceCondition !== 'local' ||
            navigator.language !== (de ? 'de-DE' : 'zh-CN') ||
            new Intl.DateTimeFormat().resolvedOptions().timeZone !== (de ? 'Europe/Berlin' : 'Asia/Shanghai') ||
            matchMedia('(prefers-reduced-motion: reduce)').matches !== de ||
            matchMedia('(prefers-color-scheme: dark)').matches !== de ||
            (navigator.maxTouchPoints > 0) !== de || devicePixelRatio !== (de ? 2 : 1))
          throw Error('Application observed different browser settings')
        prepare(s)
      }
    `)
    const result = await buildAtlas(options)
    const graph = await readExperience(site.root)
    expect(graph.scenarios).toHaveLength(2)
    for (const { id, role, dataCondition, serviceCondition, ...browser } of [desktop, narrow]) {
      const view = queryPacket(graph, 'inspect', [id + '/orders'])
      expect(reviewPacket(view)).toEqual(view)
      expect(view.scenarios).toEqual([{
        id: view.state.scenarioId, declared: { ...browser, role, dataCondition, serviceCondition },
        observed: browser, injected: browser,
      }])
      expect(view.state).toMatchObject({ businessId: 'orders', observedId: 'orders', verified: true,
        fidelity: { ...browser, pixelWidth: browser.width * browser.pixelRatio } })
      expect(view.observations.every(o => o.scenarioId === view.state.scenarioId)).toBe(true)
      expect(view.journeys).toHaveLength(2)
      for (const journey of view.journeys) {
        const choice = journey.actions[0]
        expect(journey.steps.map(s => s.observedTo)).toEqual([
          'selected-' + choice, 'preview-' + choice, 'selected-' + choice, 'orders',
        ])
        expect(journey.steps[1].to).toBe(id + '/preview-' + choice)
      }
    }
    expect(result.coverage.requirementsMet).toBe(true)
    expect((await readPerformance(site.root)).results.map(r => r.viewport.locale)).toEqual(['de-DE', 'zh-CN'])
    await verifyExperience(site.root)
    const reordered = await buildAtlas({ ...options, performance: undefined,
      scenarios: options.scenarios.map(reverse), states: options.states.map(reverse) })
    expect(reordered.reusedStates).toBe(plan.states.length)
    expect(reordered.reusedJourneys).toBe(plan.journeys.length)
    expect(handles(await readExperience(site.root))).toEqual(handles(graph))
  }), 90000)

test('in-app theme switches are verified independently of the browser color scheme', () =>
  ordersSite(async (site, script) => {
    const states = ['paper','ink'].map(appTheme => ({
      id: appTheme, appTheme, entry: appTheme === 'paper', businessId: 'orders', scenario: desktop.id, route: '/orders',
    }))
    const options = { ...site, scenarios: [desktop], states, transitions: [
      { from: 'paper', ...action('switch'), to: 'ink' }, { from: 'ink', ...action('switch'), to: 'paper' },
    ], journeys: [{ id: 'theme', entry: 'paper', actions: ['switch','switch'] }] }
    const { path } = await buildAtlas(options)
    const graph = await readExperience(path)
    expect(graph.scenarios).toHaveLength(1)
    expect(graph.states.map(s => [s.fidelity.theme, s.appTheme, s.observedAppTheme])).toEqual([
      ['light', 'paper', 'paper'], ['light', 'ink', 'ink'],
    ])
    for (const edges of [graph.edges, graph.journeys[0].steps])
      expect(edges.map(e => [e.beforeAppTheme, e.afterAppTheme])).toEqual([['paper','ink'],['ink','paper']])
    const previous = await readlink(path)
    await script('window.atlasAppTheme = () => "paper"')
    await rejects(buildAtlas(options), /Application theme mismatch/)
    await script('delete window.atlasAppTheme')
    await rejects(buildAtlas(options), /Missing atlasAppTheme/)
    expect(await readlink(path)).toBe(previous)
  }), 30000)

test('legacy scenarios retain their scope and map to the same coordinates as separate declarations', () =>
  ordersSite(async site => {
    const { id, ...settings } = narrow
    const legacy = { ...site, requireInteractions: false, scenarios: [
      { ...settings, id: 'orders', route: '/orders', entry: true, local: { token: 'private-token' } },
    ] }
    await buildAtlas(legacy)
    const first = await readExperience(site.root)
    expect(first.states).toHaveLength(1)
    expect(JSON.stringify(first)).not.toContain('private-token')
    expect(first.scenarios[0].observed.locale).toBe('de-DE')
    await buildAtlas({ ...site, ...standalone({ ...settings, id: 'renamed' }) })
    const second = await readExperience(site.root)
    expect(first.scenarios).toEqual(second.scenarios)
    expect(first.states[0].businessId).toBe(second.states[0].businessId)
    await buildAtlas({ ...site, ...standalone({ ...narrow, serviceCondition: 'alternative' }) })
    expect((await readExperience(site.root)).states[0].scenarioId).not.toBe(second.states[0].scenarioId)
  }), 20000)

test('invalid and ineffective conditions cannot inherit defaults or replace the last good batch', () =>
  ordersSite(async (site, script) => {
    const config = { ...site, ...standalone(narrow) }
    const { path } = await buildAtlas(config)
    const previous = await readlink(path)
    for (const change of [
      { locale: '' }, { locale: null }, { locale: 'zz-XY' }, { timezoneId: 'Bogus/Zone' },
      { reducedMotion: 'false' }, { touch: 1 }, { pixelRatio: null }, { theme: 'automatic' },
      { width: 0 }, { dataCondition: {} }, { serviceCondition: ['private'] }, { timeZone: 'UTC' },
    ]) await rejects(buildAtlas({ ...config, scenarios: [{ ...narrow, ...change }] }))
    for (const patch of [
      { scenarios: [narrow, narrow] },
      { states: [{ ...config.states[0], scenario: 'missing' }] },
      { states: [{ ...config.states[0], locale: 'zh-CN' }] },
      { states: [{ ...config.states[0], observedId: 'orders' }] },
      { states: [config.states[0], { ...config.states[0], id: 'again' }] },
    ]) await rejects(buildAtlas({ ...config, ...patch }))
    for (const change of [
      { theme: 'light' }, { locale: 'zh-CN' }, { timezoneId: 'UTC' }, { reducedMotion: false },
      { role: 'other' }, { serviceCondition: 'other' }, { pixelRatio: 1 }, { touch: false },
    ]) {
      const other = { ...narrow, id: 'other', ...change }
      await rejects(buildAtlas({ ...config, scenarios: [narrow, other],
        states: [...config.states, { id: 'target', route: '/orders', scenario: 'other' }],
        transitions: [{ from: 'list', ...action('page'), to: 'target' }],
      }), /Transition changes/)
    }
    for (const [key, override] of [
      ['locale', "Object.defineProperty(navigator, 'language', {value:'zh-CN'})"],
      ['touch', "Object.defineProperty(navigator, 'maxTouchPoints', {value:0})"],
      ['reducedMotion', `const original = matchMedia
        window.matchMedia = query => query.includes('reduced-motion') ? {matches:false} : original.call(window, query)`],
    ]) {
      await script(override)
      await rejects(buildAtlas(config), new RegExp('environment mismatch: ' + key))
    }
    expect(await readlink(path)).toBe(previous)
    const file = join(path, 'experience.json'), graph = await readExperience(path)
    for (const field of ['observed','declared','injected']) {
      const tampered = structuredClone(graph)
      tampered.scenarios[0][field].locale = 'zh-CN'
      await Bun.write(file, JSON.stringify(tampered))
      await rejects(readExperience(path))
    }
  }), 30000)

test('discovery replays a shared business identity only in its own entry context', () =>
  ordersSite(async (site, script) => {
    await script(`
      window.atlasActions = () => available().filter(id => ['all', 'preview'].includes(id))
    `)
    const scenarios = [desktop, narrow]
    const config = {
      ...site, scenarios,
      states: scenarios.map(({ id }) => ({
        id: id + '/start', scenario: id, businessId: 'orders', route: '/orders', entry: true,
      })),
      exploration: { mode: 'discovered', actions: [action('all'), action('preview')] },
      journeys: scenarios.map(({ id }) => ({ id, entry: id + '/start', actions: ['all', 'preview'] })),
    }
    await buildAtlas(config)
    const graph = await readExperience(site.root)
    const previews = graph.states.filter(s => s.businessId === 'preview-all')
    expect(previews).toHaveLength(2)
    expect(new Set(previews.map(s => s.id)).size).toBe(2)
    for (const state of previews) {
      const entry = graph.states.find(s => s.id === state.discoveryEntry)
      const journey = graph.journeys.find(j => j.entry === entry.id)
      expect(journey.steps.at(-1).to).toBe(state.id)
      expect(state.scenarioId).toBe(entry.scenarioId)
      expect(state.fidelity).toEqual(entry.fidelity)
      expect(state.role).toBeUndefined()
      expect(queryPacket(graph, 'path', [entry.id, previews.find(s => s !== state).id]).reachable).toBe(false)
    }
    await verifyExperience(site.root)
  }), 30000)
