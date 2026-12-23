import { test, expect } from 'bun:test'
import { rejects } from 'node:assert/strict'
import { mkdtemp, readlink, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildAtlas } from '../src/build.js'

const action = (id) => ({
  action: id, label: id, safe: true, settleMs: 0,
  input: { type: 'click', selector: 'button' },
})
const finish = { id: 'finish', entry: 'A', actions: ['open', 'accept'] }
const fixedTime = '2026-12-20T07:30:00.000Z'

// Both the planning pass and the final evidence pass must use the host's reset hook.
// C has no route. Its screen can only be obtained by replaying real button presses.
function discovery(name, run) {
  test(name, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'atlas-discovery-'))
    try {
      const dist = join(dir, 'dist')
      const adapter = join(dir, 'adapter.js')
      const root = join(dir, 'out')
      const html = join(dist, 'index.html')
      await Bun.write(html, `<!doctype html>
        <button onclick="if (event.isTrusted) this.textContent = {A:'B', B:'C', C:'A'}[this.textContent]">A</button>
        <script>window.sample = [Date.now(), Math.random()]</script>`)
      await Bun.write(adapter, `
        const button = () => document.querySelector('button')
        window.atlasPrepare = async s => {
          if (s.id === 'C' || sessionStorage.prepared) throw Error('Unexpected preparation')
          sessionStorage.prepared = '1'
          const res = await fetch('/session', {method: 'POST', body: JSON.stringify(window.sample)})
          window.ordinal = await res.json()
          if (s.id === 'B') button().textContent = 'B'
        }
        window.atlasIdentify = () => button().textContent
        window.atlasActions = () => ({
          A: ['open', 'unknown-page-text'],
          B: ['accept', 'disabled-page-text'],
          C: ['return'],
        }[button().textContent])
        window.atlasAct = () => { throw Error('Unexpected action') }
      `)
      const runs = []
      let current
      const options = {
        root, dist, adapter, fixedTime, randomSeed: 42, dataRevision: 'fixed',
        scenarios: [{ id: 'A', route: '/', width: 220, height: 120, entry: true }],
        exploration: {
          mode: 'discovered',
          actions: [action('open'), action('accept'), action('return'), { action: 'disabled-page-text', safe: false }],
        },
        async reset({ scenario, signal }) {
          signal.throwIfAborted()
          current = { entry: scenario.id }
          runs.push(current)
          // The reset hook receives a copy and cannot accidentally rewrite the capture plan.
          scenario.id = 'edited'
        },
        async application(request) {
          if (new URL(request.url).pathname !== '/session') return new Response(Bun.file(html))
          if (!current || current.sample) throw Error('Session not reset')
          current.sample = await request.json()
          return Response.json(runs.length)
        },
      }
      const latest = join(root, 'latest')
      await run(options, runs, latest, () => Bun.file(join(latest, 'experience.json')).json())
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 60000)
}

discovery('discovery replays inaccessible states from entry, respects privacy, resets each run and rechecks cached plans', async (options, runs, latest, read) => {
  options.journeys = [finish]
  options.requirements = {
    states: ['C'], edges: [{ from: 'B', action: 'accept', to: 'C' }], journeys: ['finish'], reachable: ['C'],
  }
  options.exploration.replays = 2
  const result = await buildAtlas(options)
  const packet = await read()
  expect(packet.schemaVersion).toBe(2)
  expect(packet.environment).toMatchObject({ fixedTime, randomSeed: 42 })
  expect(packet.entries).toEqual(['A'])
  expect(packet.exploration).toMatchObject({ mode: 'discovered', probes: 8, states: 3, edges: 3, complete: false })
  expect(packet.coverage).toMatchObject({
    requirementsMet: true, computed: ['B', 'C'], verifiedJourneyIds: ['finish'],
  })
  expect(packet.states[2]).toMatchObject({ id: 'C', verified: true, discovered: true, path: finish.actions })
  expect(packet.edges.map((e) => [e.from, e.to, e.discovered, e.actionSource])).toEqual([
    ['A', 'B', true, 'browser'], ['B', 'C', true, 'browser'], ['C', 'A', true, 'browser'],
  ])
  expect(packet.journeys[0].steps.map((s) => s.observedTo)).toEqual(['B', 'C'])
  expect(packet.skipped).toEqual([{ from: 'A', reason: 'not-allowed' }, { from: 'B', reason: 'not-allowed' }])
  for (const name of ['experience.json', 'manifest.json']) {
    const content = await Bun.file(join(latest, name)).text()
    expect(content).not.toMatch(/unknown-page-text|disabled-page-text/)
  }
  expect(runs).toHaveLength(packet.exploration.probes + result.states + result.edges + result.journeys)
  expect(runs.every((r) => r.entry === 'A' && r.sample[0] === Date.parse(fixedTime))).toBe(true)
  expect(new Set(runs.map((r) => r.sample[1])).size).toBe(1)
  const before = runs.length
  expect(await buildAtlas(options)).toMatchObject({ reusedStates: 3, reusedEdges: 3, reusedJourneys: 1 })
  expect(runs.length - before).toBe(packet.exploration.probes)
  const previous = await readlink(latest)
  await rejects(buildAtlas({ ...options, requirements: { reachable: ['absent'] } }), /missingReachable/)
  expect(await readlink(latest)).toBe(previous)
})

discovery('hybrid follows declared steps even when omitted by the page and explains a bounded frontier', async (options, runs, latest, read) => {
  options.scenarios.push({ ...options.scenarios[0], id: 'B', entry: false })
  options.transitions = [{ from: 'A', to: 'B', ...action('open') }]
  options.exploration.mode = 'hybrid'
  options.exploration.maxDepth = 2
  options.journeys = [finish]
  const source = await Bun.file(options.adapter).text()
  await Bun.write(options.adapter, source.replace("A: ['open', 'unknown-page-text']", 'A: []'))
  await buildAtlas(options)
  const packet = await read()
  expect(packet.exploration).toMatchObject({ mode: 'hybrid', complete: false, states: 3, edges: 2 })
  expect(packet.edges.map((e) => !!e.discovered)).toEqual([false, true])
  expect(packet.skipped).toContainEqual({ from: 'C', action: 'return', reason: 'depth-limit' })
  expect(packet.limitations).toContain('exploration-incomplete')
  expect(packet.journeys[0]).toMatchObject({ ...finish, verified: true })
  expect(runs.some((r) => r.entry === 'C')).toBe(false)
  const previous = await readlink(latest)
  options.exploration.maxDepth = 1
  await rejects(buildAtlas(options), /Unknown or unsafe journey action/)
  expect(await readlink(latest)).toBe(previous)
})

discovery('repeatability detects changing candidates, rejects invented observations and invalidates clock or seed changes', async (options, runs) => {
  const source = await Bun.file(options.adapter).text()
  await Bun.write(options.adapter, source + '\nwindow.atlasActions = () => ordinal % 2 ? ["open"] : []')
  options.exploration.replays = 2
  await rejects(buildAtlas(options), /Unstable exploration replay/)
  await rejects(buildAtlas({ ...options, skipped: [] }), /assigned by the runner/)
  await rejects(buildAtlas({ ...options, randomSeed: -1 }), /randomSeed/)
  await rejects(buildAtlas({ ...options, fixedTime: '2026-02-30T12:00:00Z' }), /fixedTime/)
  await Bun.write(options.adapter, source)
  delete options.exploration
  options.requireInteractions = false
  await buildAtlas(options)
  const original = runs.at(-1).sample
  expect(await buildAtlas(options)).toMatchObject({ reusedStates: 1 })
  expect(await buildAtlas({ ...options, randomSeed: 0 })).toMatchObject({ reusedStates: 0 })
  expect(runs.at(-1).sample[1]).not.toBe(original[1])
  const changed = '2026-12-21T07:30:00.000Z'
  expect(await buildAtlas({ ...options, randomSeed: 0, fixedTime: changed })).toMatchObject({ reusedStates: 0 })
  expect(runs.at(-1).sample[0]).toBe(Date.parse(changed))
})

discovery('a changed formal signature invalidates the plan before any evidence is published', async options => {
  const source = await Bun.file(options.adapter).text()
  await Bun.write(options.adapter, source + '\nwindow.atlasDiscriminators = () => ({batch: ordinal})')
  options.exploration.identity = { fields: ['batch'] }
  options.exploration.maxActions = 0
  options.requireInteractions = false
  await rejects(buildAtlas(options), /Exploration identity changed during replay/)
  expect(await Bun.file(join(options.root,'latest','experience.json')).exists()).toBe(false)
})
