import { test, expect } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildAtlas } from '../src/build.js'
import { readExperience, readReuseReport } from '../src/verify.js'

const action = id => ({ action: id, label: id, safe: true, settleMs: 0,
  input: { type: 'click', selector: 'button' } })

async function site(run) {
  const dir = await mkdtemp(join(tmpdir(), 'atlas-impact-'))
  try {
    const root = join(dir,'out'), dist = join(dir,'dist'), adapter = join(dir,'adapter.js')
    const write = (file, value) => Bun.write(join(dist, file), value)
    await write('index.html', `<h1></h1><button>Open</button>
      <script>
      async function render(id) {
        document.querySelector('h1').textContent = id
        if (id === 'orders') {
          const reply = await fetch('/internal-candidate.json')
          if (!reply.ok) document.querySelector('button').remove()
        }
        if (id === 'preview') {
          const link = document.createElement('link')
          link.rel = 'stylesheet'
          link.href = '/internal-preview.css'
          document.head.append(link)
          await new Promise(resolve => link.onload = resolve)
        }
      }
      document.querySelector('button').onclick = () => window.ready = render('preview')
      window.ready = render(location.pathname.slice(1))
      </script>`)
    await write('internal-preview.css', 'body { color: red }')
    await write('internal-candidate.json', 'available')
    await Bun.write(adapter, `
      window.atlasPrepare = window.atlasWait = () => window.ready
      window.atlasIdentify = () => document.querySelector('h1').textContent
      window.atlasActions = () => window.atlasIdentify() === 'orders' && document.querySelector('button') ? ['open'] : []
    `)
    const scenarios = ['orders','preview','report'].map(id =>
      ({ id, entry: id === 'orders', width: 280, height: 180, pixelRatio: 1, route: '/' + id }))
    const config = { dist, adapter, root, scenarios, dataRevision: 'known', fontRevision: 'v1' }
    await run({ config, write, manifest: () => Bun.file(join(root,'latest','manifest.json')).json() })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('local change receipts explain affected states, parent edges and complete journeys', () =>
  site(async ({ config, write, manifest }) => {
    const ref = { from: 'orders', action: 'open', to: 'preview' }
    const options = { ...config, transitions: [{ ...action('open'), ...ref }],
      journeys: [{ id: 'flow', entry: 'orders', actions: ['open'] }] }
    const first = await buildAtlas(options)
    expect(first.impact.states.added).toEqual(config.scenarios.map(({id}) => ({id})))
    const original = await manifest()
    expect(original.states[1].dependencies.inputs.some(r => r.kind === 'file')).toBe(true)
    expect(original.states[0].dependencies.scenario).toBe(original.states[0].scenarioId)
    expect(original.capture.dependencyStamp.fonts).toMatch(/^[a-f0-9]{64}$/)
    await write('internal-preview.css', 'body { color: navy }')
    const next = await buildAtlas(options)
    expect(next.executions).toMatchObject({ states: 1, edges: 1, journeys: 1, steps: 1, probes: 0, captures: 3 })
    expect(next.impact.states.reused).toEqual([{ id: 'orders' }, { id: 'report' }])
    expect(next.impact.states.recaptured).toEqual([{ id: 'preview', reason: 'resource', inputs: ['file'] }])
    expect(next.impact.edges.recaptured).toEqual([{ ...ref, reason: 'state', causes: [{ id: 'preview', reason: 'resource' }] }])
    expect(next.impact.journeys.recaptured).toEqual([{ id: 'flow', reason: 'edge', causes: [{ ...ref, reason: 'state' }] }])
    const report = await readReuseReport(config.root)
    expect(report.impact).toEqual(next.impact)
    expect(JSON.stringify(report)).not.toMatch(/internal-|\.css|dependencies|signature/)
    const packet = await readExperience(config.root)
    expect(JSON.stringify(packet)).not.toMatch(/internal-|impact|dependencies|dependencyStamp/)
    const aged = await buildAtlas({ ...options, fontRevision: 'v2' })
    expect(aged.reusedStates).toBe(0)
    const removed = await buildAtlas({ ...options, journeys: [], scenarios: options.scenarios.slice(0,2) })
    expect(removed.impact.states.removed).toEqual([{ id: 'report' }])
    expect(removed.impact.journeys.removed).toEqual([{ id: 'flow' }])
    const full = await buildAtlas({ ...options, cache: false })
    expect(full.impact.states.fallback).toHaveLength(3)
    expect((await readExperience(config.root)).states.map(s => s.image)).toEqual(packet.states.map(s => s.image))
  }), 30000)

test('discovery always probes for new branches, preserving unrelated evidence and prefix receipts', () =>
  site(async ({ config, write, manifest }) => {
    const options = { ...config, scenarios: [config.scenarios[0], config.scenarios[2]],
      requireInteractions: false, exploration: { mode: 'discovered', actions: [action('open')] } }
    await rm(join(config.dist,'internal-candidate.json'))
    const initial = await buildAtlas(options)
    expect(initial.executions).toMatchObject({ probes: 1, captures: 2 })
    expect((await manifest()).states[0].dependencies.inputs.some(r => r.kind === 'missing')).toBe(true)
    const same = await buildAtlas(options)
    expect(same.executions).toMatchObject({ probes: 1, captures: 0 })
    await write('internal-candidate.json', 'available')
    const discovered = await buildAtlas(options)
    expect(discovered.impact.states.added).toEqual([{ id: 'preview' }])
    expect(discovered.impact.states.reused).toEqual([{ id: 'report' }])
    expect(discovered.executions).toMatchObject({ probes: 2, states: 2, edges: 1 })
    const packet = await readExperience(config.root)
    const preview = packet.exploration.arrivals.find(a => a.state === 'preview')
    expect((await manifest()).states.at(-1).dependencies.prefix.id).toBe(preview.id)
    expect(discovered.impact.prefixes.added).toContainEqual({ id: preview.id })
    await rm(join(config.dist,'internal-candidate.json'))
    const removed = await buildAtlas(options)
    expect(removed.impact.prefixes.removed).toEqual([{ id: preview.id }])
    expect(removed.impact.edges.removed).toEqual([{ from: 'orders', action: 'open', to: 'preview' }])
  }), 30000)
