import { test, expect } from 'bun:test'
import { rejects } from 'node:assert/strict'
import { mkdtemp, readdir, readlink, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildAtlas } from '../src/build.js'
import { coverage } from '../src/graph.js'
import { verifyExperience } from '../src/verify.js'

// Every case exercises the public build entry point with its own temporary site and archive.
function site(name, run) {
  test(name, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'atlas-journey-'))
    const dist = join(dir, 'dist')
    const adapter = join(dir, 'adapter.js')
    const root = join(dir, 'atlas')
    const read = (file = 'experience.json') => Bun.file(join(root, 'latest', file)).json()
    const prepare = async (ids, html, script) => {
      await Bun.write(join(dist, 'index.html'), '<!doctype html><meta charset=utf-8>' + html)
      await Bun.write(adapter, script)
      return {
        dist, adapter, root, dataRevision: 'fixed', pixelRatio: 1,
        scenarios: ids.map((id) => ({
          id, entry: id === ids[0], route: '/?private=fixture', width: 240, height: 120,
        })),
      }
    }
    try {
      await run(prepare, read)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 60000)
}
const next = (from, to, extra) => ({
  from, to, action: 'next', label: 'Next', safe: true, settleMs: 0, ...extra,
})
const journeys = [{ id: 'finish', entry: 'A', actions: ['next', 'next'] }]

site('standalone screenshots require a nonempty, independently observed and consistent identity', async (prepare, read) => {
  const init = 'window.atlasPrepare = () => {};'
  const identify = 'window.atlasIdentify = () => document.querySelector("output").textContent;'
  const options = {
    ...await prepare(['A'], '<output>A</output>', init + identify),
    requireInteractions: false,
  }
  const { path } = await buildAtlas(options)
  const before = await readlink(path)
  expect((await read()).states[0]).toMatchObject({ id: 'A', observedId: 'A', verified: true })
  for (const invalid of [
    '',
    'window.atlasStateId = () => null',
    'window.atlasIdentify = () => ""',
    'window.atlasIdentify = () => "B"',
    identify + 'window.atlasStateId = () => "B"',
  ]) {
    await Bun.write(options.adapter, init + invalid)
    await rejects(buildAtlas(options))
    expect(await readlink(path)).toBe(before)
  }
  // Preparing C leaves the actual screen at A. Its PNG is valid but its identity is not.
  await Bun.write(options.adapter, init + identify)
  const scenarios = [...options.scenarios, { ...options.scenarios[0], id: 'C', entry: false }]
  await rejects(buildAtlas({ ...options, scenarios }), /Expected state C but observed A/)
  expect(await readlink(path)).toBe(before)
})

site('disconnected cycles and nodes without incoming edges never become implicit entries', async (prepare, read) => {
  const options = {
    ...await prepare(['home', 'X', 'Y', 'alone'],
      '<button onclick="this.textContent=this.textContent===\'X\'?\'Y\':\'X\'">home</button>',
      `const button = () => document.querySelector('button')
       window.atlasPrepare = s => { button().textContent = s.id }
       window.atlasStateId = () => button().textContent
       window.atlasAct = () => button().click()`),
    transitions: [next('X', 'Y'), next('Y', 'X')],
  }
  await buildAtlas(options)
  const [home, ...isolated] = (await read()).states
  expect(home).toMatchObject({ entry: true, pathEntry: 'home', path: [], reachability: 'entry' })
  for (const state of isolated)
    expect(state).toMatchObject({ entry: false, pathEntry: null, path: null, reachability: 'unreachable' })
  const scenarios = options.scenarios.map(({ entry, ...s }) => s)
  await buildAtlas({ ...options, scenarios })
  for (const state of (await read()).states)
    expect(state).toMatchObject({ entry: false, pathEntry: null, path: null, reachability: 'unknown' })
})

// A standalone B is always ready. A B reached by clicking A is ready only in the second variant.
// The visible trail also distinguishes the very last journey frame from a fresh B → C transition.
async function sequence(prepare, { blocked = false, motion = false } = {}) {
  const html = `<style>
    body { background: #eff; } body.finished { background: #fee; }
    body.finished output { display: inline-block; animation: move 120ms linear forwards }
    @keyframes move { to { transform: translateX(48px) } }
    </style>
    <button id="private-click">Next</button> <output>A</output> <span></span>
    <script>
    const state = document.querySelector('output')
    document.querySelector('button').onclick = event => {
      const old = state.textContent
      if (old === 'A' && event.isTrusted) state.textContent = 'B'
      if (old === 'B' && !event.isTrusted && (sessionStorage.ready || ${!blocked})) {
        state.textContent = 'C'
        document.body.classList.add('finished')
      }
      document.querySelector('span').textContent += old
    }
    </script>`
  const script = `window.atlasPrepare = s => {
      if (sessionStorage.prepared) throw Error('Prepared twice in one context')
      sessionStorage.prepared = '1'
      if (s.id === 'B') sessionStorage.ready = '1'
      document.querySelector('output').textContent = s.id
    }
    window.atlasIdentify = () => document.querySelector('output').textContent
    window.atlasAct = () => document.querySelector('button').click()`
  return {
    ...await prepare(['A', 'B', 'C'], html, script),
    transitions: [
      next('A', 'B', { input: { type: 'click', selector: '#private-click' } }),
      next('B', 'C', { motion, settleMs: motion ? 200 : 0 }),
    ],
  }
}

site('two verified edges may compose a computed path that fails continuous replay', async (prepare, read) => {
  const options = await sequence(prepare, { blocked: true })
  const { path } = await buildAtlas(options)
  const before = await readlink(path)
  const evidence = await read()
  expect(evidence.edges.map((edge) => edge.verified)).toEqual([true, true])
  expect(evidence.states[2]).toMatchObject({
    entry: false, reachability: 'computed', pathEntry: 'A', path: ['next', 'next'],
  })
  expect(evidence.journeys).toEqual([])
  expect(coverage(evidence, { journeys }).missingJourneys).toEqual(journeys)
  await rejects(buildAtlas({ ...options, journeys }), /Expected state C but observed B/)
  expect(await readlink(path)).toBe(before)
  expect((await readdir(options.root)).sort()).toEqual(['latest', before])
})

site('journeys reject undeclared entries, unknown or unsafe steps, duplicate IDs and invented input sources', async (prepare) => {
  const options = await sequence(prepare)
  const [first, last] = options.transitions
  for (const invalid of [
    { journeys: [{ ...journeys[0], entry: 'B', actions: ['next'] }] },
    { journeys: [{ ...journeys[0], actions: ['unknown'] }] },
    { journeys: [{ ...journeys[0], actions: [] }] },
    { journeys: [...journeys, ...journeys] },
    { journeys, transitions: [first, { ...last, safe: false }] },
    { transitions: [first, { ...last, actionSource: 'browser' }] },
    { transitions: [first, { ...last, inputType: 'click' }] },
  ]) await rejects(buildAtlas({ ...options, ...invalid }))
})

site('continuous evidence preserves the actual frames, input methods and review context', async (prepare, read) => {
  const options = await sequence(prepare, { motion: true })
  const inspected = []
  const reviewer = {
    version: 'journey',
    async inspect(packet, { asset }) {
      inspected.push(packet)
      for (const { steps } of packet.journeys)
        for (const step of steps)
          for (const file of [step.before, step.after, step.clip].filter(Boolean))
            expect(await Bun.file(asset(file)).exists()).toBe(true)
      return []
    },
  }
  const { path } = await buildAtlas({ ...options, journeys, reviewer })
  expect(await verifyExperience(path)).toMatchObject({ valid: true, journeys: 1 })
  const evidence = await read()
  expect(JSON.stringify([evidence, inspected])).not.toMatch(/private-click|private=fixture|selector|captureKey/)
  expect(inspected.map((packet) => packet.journeys)).toEqual(evidence.states.map(() => evidence.journeys))
  expect(evidence.journeys).toHaveLength(1)
  const [journey] = evidence.journeys
  expect(journey).toMatchObject({ ...journeys[0], verified: true })
  const differentRoute = { ...journeys[0], actions: ['next'] }
  expect(coverage(evidence, { journeys: ['finish', ...journeys, differentRoute] }).missingJourneys)
    .toEqual([differentRoute])
  expect(journey.steps).toHaveLength(2)
  for (const [first, last] of [evidence.edges, journey.steps]) {
    expect(first).toMatchObject({
      from: 'A', to: 'B', observedFrom: 'A', observedTo: 'B', action: 'next', verified: true,
      actionSource: 'browser', inputType: 'click',
    })
    expect(last).toMatchObject({
      from: 'B', to: 'C', observedFrom: 'B', observedTo: 'C', action: 'next', verified: true,
      actionSource: 'adapter', motion: true,
    })
    expect(last.inputType).toBeUndefined()
    for (const image of [first.before, first.after, last.before, last.after])
      expect(image).toMatch(/^[0-9a-f]{64}\.png$/)
    expect(last.durationMs).toBeGreaterThan(0)
    expect(last.frameCount).toBeGreaterThan(1)
    expect(last.clip).toMatch(/^[0-9a-f]{64}\.mp4$/)
    expect(last.actionAtMs).toBeGreaterThan(0)
    expect(last.actionAtMs).toBeLessThan(last.durationMs)
    expect(last.previewFrames).toHaveLength(last.frameCount)
    expect(last.previewFrames[0].atMs).toBe(0)
    expect(last.previewFrames.at(-1).atMs).toBeGreaterThanOrEqual(last.actionAtMs)
    for (const frame of last.previewFrames) {
      expect(Object.keys(frame).sort()).toEqual(['atMs', 'src'])
      expect(frame.src).toMatch(/^[0-9a-f]{64}\.png$/)
      expect(await Bun.file(join(path, frame.src)).exists()).toBe(true)
    }
  }
  expect(journey.steps[1].before).not.toBe(evidence.edges[1].before)
  expect(journey.steps[1].after).not.toBe(evidence.edges[1].after)
  await buildAtlas({ ...options, journeys, reviewer })
  expect(inspected).toHaveLength(3)
  // The same states and edges with a removed journey must not reuse review decisions.
  await buildAtlas({ ...options, reviewer })
  expect(inspected.slice(3).map((packet) => packet.journeys)).toEqual([[], [], []])
})

site('cache revalidates observed identities, input provenance, unique journey media and refresh dependencies', async (prepare, read) => {
  const options = { ...await sequence(prepare), journeys }
  const { path } = await buildAtlas(options)
  const reused = { reusedStates: 3, reusedEdges: 2, reusedJourneys: 1 }
  expect(await buildAtlas(options)).toMatchObject(reused)
  async function alter(mutate) {
    const manifest = await read('manifest.json')
    mutate(manifest)
    await Bun.write(join(path, 'manifest.json'), JSON.stringify(manifest))
  }
  await alter(({ journeys }) => { journeys[0].steps[0].actionSource = 'adapter' })
  expect(await buildAtlas(options)).toMatchObject({ ...reused, reusedJourneys: 0 })
  expect((await read()).journeys[0].steps[0].actionSource).toBe('browser')
  await alter(({ states }) => { states[1].observedId = 'A' })
  const invalidateB = { reusedStates: 2, reusedEdges: 0, reusedJourneys: 0 }
  expect(await buildAtlas(options)).toMatchObject(invalidateB)
  expect((await read()).states[1].observedId).toBe('B')
  const last = (await read()).journeys[0].steps[1]
  await Bun.write(join(path, last.after), 'corrupt')
  expect(await buildAtlas(options)).toMatchObject({ ...reused, reusedJourneys: 0 })
  expect(await buildAtlas(options)).toMatchObject(reused)
  expect(await buildAtlas({ ...options, refresh: ['B'] })).toMatchObject(invalidateB)
  const [first, second] = options.transitions
  const transitions = [{ ...first, input: { type: 'click', selector: 'button' } }, second]
  expect(await buildAtlas({ ...options, transitions })).toMatchObject({
    reusedStates: 3, reusedEdges: 1, reusedJourneys: 0,
  })
})

site('touch, typed input and keyboard use browser events, respect readiness and keep input details private', async (prepare, read) => {
  const options = await prepare(['start', 'editing', 'ready', 'done'],
    `<button>Open</button><input value="prefix"><output>start</output>
      <script>
      const state = document.querySelector('output')
      const field = document.querySelector('input')
      field.onfocus = () => { field.setSelectionRange(field.value.length, field.value.length) }
      document.querySelector('button').onpointerdown = e => {
        if (e.isTrusted && e.pointerType === 'touch') state.textContent = 'editing'
      }
      field.oninput = e => {
        if (e.isTrusted && field.value === 'prefixhidden-text') state.textContent = 'ready'
      }
      field.onkeydown = e => {
        if (e.isTrusted && e.key === 'Enter' && field.value === 'prefixhidden-text') state.textContent = 'done'
      }
      </script>`,
    `window.atlasPrepare = s => {
        document.querySelector('output').textContent = s.id
        if (['ready', 'done'].includes(s.id)) document.querySelector('input').value += 'hidden-text'
        sessionStorage.settled = s.id
      }
      window.atlasWait = async () => {
        await new Promise(resolve => setTimeout(resolve, 20))
        sessionStorage.settled = document.querySelector('output').textContent
      }
      window.atlasIdentify = () => {
        const text = document.querySelector('output').textContent
        return sessionStorage.settled === text ? text : 'loading'
      }`)
  const scenarios = options.scenarios.map((s) => ({ ...s, touch: true }))
  const transitions = [
    next('start', 'editing', { input: { type: 'tap', selector: 'button' } }),
    next('editing', 'ready', { input: { type: 'type', selector: 'input', text: 'hidden-text' } }),
    next('ready', 'done', { input: { type: 'press', selector: 'input', key: 'Enter' } }),
  ]
  await buildAtlas({
    ...options, scenarios, transitions,
    journeys: [{ id: 'form', entry: 'start', actions: ['next', 'next', 'next'] }],
  })
  const evidence = await read()
  expect(JSON.stringify(evidence)).not.toMatch(/hidden-text|selector|Enter|private=fixture/)
  for (const steps of [evidence.edges, evidence.journeys[0].steps]) {
    expect(steps.map((s) => s.inputType)).toEqual(['tap', 'type', 'press'])
    expect(steps.every((s) => s.actionSource === 'browser')).toBe(true)
  }
})

site('a continuous round-trip may navigate documents without preparing intermediate pages', async (prepare, read) => {
  const options = await prepare(['home', 'details'],
    '<a href="/next">Details</a><a href="/">Return</a>',
    `window.atlasPrepare = () => {
        if (sessionStorage.prepared) throw Error('Intermediate pages must not be prepared')
        sessionStorage.prepared = '1'
      }
      window.atlasIdentify = () => location.pathname === '/' ? 'home' : 'details'
      window.atlasAct = () => document.querySelector('a').click()`)
  options.scenarios[1].route = '/next'
  const transitions = [
    next('home', 'details'),
    next('details', 'home', { input: { type: 'click', selector: 'a[href="/"]' } }),
  ]
  const journeys = [{ id: 'back', entry: 'home', actions: ['next', 'next'] }]
  await buildAtlas({ ...options, transitions, journeys })
  const evidence = await read()
  expect(evidence.journeys[0].steps.map((s) => [s.observedTo, s.actionSource]))
    .toEqual([['details', 'adapter'], ['home', 'browser']])
})
