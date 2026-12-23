import { test, expect } from 'bun:test'
import { rejects } from 'node:assert/strict'
import { mkdtemp, readlink, realpath, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildAtlas } from '@visual-atlas/core/build'
import { staticSite, staticSiteApplication } from '@visual-atlas/core/hosts'

function local(title, run) {
  test(title, async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'atlas-resources-')))
    const root = join(dir, 'evidence'), dist = join(dir, 'dist'), adapter = join(dir, 'atlas.js')
    const write = (path, content) => Bun.write(join(dist, path), content)
    const read = (file = 'manifest.json') => Bun.file(join(root, 'latest', file)).json()
    try {
      await Bun.write(adapter, `
        window.atlasPrepare = window.atlasWait = () => window.ready
        window.atlasIdentify = () => document.querySelector('h1').textContent
      `)
      const scenarios = ['A', 'B', 'C'].map(id => ({
        id, route: '/' + id, entry: id === 'A', width: 240, height: 160, pixelRatio: 1,
      }))
      const config = { root, dist, adapter, scenarios, requireInteractions: false, dataRevision: 'fixed' }
      await run({ config, write, read, dir })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 60000)
}

local('tracks shared, lazy, action-only and journey-only resources across real SPA sessions', async ({ config, write, read }) => {
  await write('index.html', `<!doctype html><link rel="stylesheet" href="/shared.css">
    <h1></h1><button>Next</button><p></p>
    <script>
      const heading = document.querySelector('h1')
      const render = async (id, file) => {
        heading.textContent = id
        document.querySelector('p').textContent = file ? await (await fetch(file)).text() : ''
        if (id === 'B') await import('/private-component.js?token=private-value')
      }
      window.ready = render(location.pathname.slice(1))
      let steps = 0
      document.querySelector('button').onclick = () => {
        const next = heading.textContent === 'A' ? 'B' : 'C'
        window.ready = render(next, ++steps > 1 ? '/sequence.json' : '/' + next + '.json')
      }
    </script>`)
  await write('shared.css', 'body {color: navy}')
  await write('private-component.js', 'document.body.style.background = "pink"')
  for (const file of ['B', 'C', 'sequence']) await write(file + '.json', 'first')
  const edge = { action: 'next', safe: true, label: 'Next', input: { type: 'click', selector: 'button' }, settleMs: 0 }
  const options = {
    ...config,
    transitions: [{ ...edge, from: 'A', to: 'B' }, { ...edge, from: 'B', to: 'C' }],
    journeys: [{ id: 'flow', entry: 'A', actions: ['next', 'next'] }],
  }
  async function build(states, edges, journeys) {
    expect(await buildAtlas(options)).toMatchObject({
      reusedStates: states, reusedEdges: edges, reusedJourneys: journeys,
      incremental: { mode: 'resources', wholeBuildRecords: 0 },
    })
    return read()
  }
  const first = await build(0, 0, 0)
  expect(first.states.map(s => s.reason)).toEqual(['new', 'new', 'new'])
  expect(JSON.stringify(first)).not.toMatch(/private-component|private-value|sequence.json|shared.css/)
  expect(JSON.stringify(await read('experience.json'))).not.toMatch(/resources|incremental|captureKey/)
  await write('unused.txt', 'changed')
  const reused = await build(3, 2, 1)
  expect(reused.capture.revision).not.toBe(first.capture.revision)
  await write('sequence.json', 'only in the uninterrupted journey')
  const sequence = await build(3, 2, 0)
  expect(sequence.journeys[0].steps[1].after).not.toBe(first.journeys[0].steps[1].after)
  await write('B.json', 'only after first action')
  expect((await build(3, 1, 0)).edges.map(e => e.cached)).toEqual([false, true])
  await write('private-component.js', 'document.body.style.background = "gold"')
  const changed = await build(2, 0, 0)
  expect(changed.states.map(s => s.cached)).toEqual([true, false, true])
  const cli = join(import.meta.dir, '../scripts/cli.js')
  const result = Bun.spawnSync([process.execPath, cli, 'reuse', '--root', config.root])
  expect(result.exitCode).toBe(0)
  const report = JSON.parse(result.stdout.toString())
  expect(report.states).toEqual({ reused: 2, recaptured: [{ id: 'B', reason: 'resource' }] })
  expect(report.edges.recaptured).toEqual([
    { from: 'A', action: 'next', to: 'B', reason: 'state' },
    { from: 'B', action: 'next', to: 'C', reason: 'state' },
  ])
  expect(report.journeys.recaptured).toEqual([{ id: 'flow', reason: 'edge' }])
  expect(result.stdout.toString()).not.toMatch(/private|captureKey|definitionKey|\.js|\.png|token/)
  expect(JSON.stringify(await read('experience.json'))).not.toMatch(/definitionKey|"reason":"(state|edge|resource)"/)
  expect(changed.states[1].image).not.toBe(first.states[1].image)
  await write('shared.css', 'body {color: purple}')
  await build(0, 0, 0)
  await build(3, 2, 1)
})

local('negative file lookups, optional data, state inputs and cache receipts invalidate selectively', async ({ config, write, read, dir }) => {
  const metadata = join(dir, 'B.settings')
  await Bun.write(metadata, 'v1')
  for (const id of ['A', 'B', 'C']) await write(id + '.html', '<h1>' + id + '</h1>')
  await write('B.html', `<h1>B</h1><p></p><script>window.ready = fetch('/optional.json')
    .then(async r => { document.querySelector('p').textContent = r.ok ? await r.text() : 'missing' })</script>`)
  const options = await staticSite({ ...config, stateInputs: { B: [metadata] } })
  const build = async expected => {
    await buildAtlas(options)
    const data = await read()
    expect(data.states.filter(s => !s.cached).map(s => s.id)).toEqual(expected)
    return data
  }
  const first = await build(['A', 'B', 'C'])
  await build([])
  await write('optional.json', 'present')
  expect((await build(['B'])).states[1].image).not.toBe(first.states[1].image)
  await rm(join(config.dist, 'optional.json'))
  await build(['B'])
  await Bun.write(metadata, 'v2')
  const current = await build(['B'])
  expect(current.states[1].reason).toBe('definition')
  current.states[0].resources = []
  await Bun.write(join(config.root, 'latest/manifest.json'), JSON.stringify(current))
  expect((await build(['A'])).states[0].reason).toBe('record')
  const previous = await readlink(join(config.root, 'latest'))
  await write('A', '<h1>wrong priority</h1>')
  await rejects(buildAtlas(options), /Capture A failed:.*Download/)
  expect(await readlink(join(config.root, 'latest'))).toBe(previous)
  await rm(join(config.dist, 'A'))
  await rejects(buildAtlas({ ...options, dispose: () => Bun.write(metadata, 'v3') }), /Build inputs changed/)
  await rejects(buildAtlas({ ...options, stateInputs: { Z: [metadata] } }), /Unknown state/)
  await rejects(buildAtlas({ ...options, stateInputs: { A: [] } }), /non-empty/)
})

local('custom routing falls back to the full build and respects opt-out, global inputs and cache policy', async ({ config, write, dir }) => {
  for (const id of ['A', 'B', 'C']) await write(id + '.html', '<h1>' + id + '</h1>')
  const extra = join(dir, 'data')
  await Bun.write(extra, 'initial')
  const site = await staticSite({ ...config, inputs: [extra] })
  const custom = { ...site, application: req => site.application(req) }
  for (const options of [custom, { ...site, incremental: false }]) {
    await buildAtlas(options)
    expect(await buildAtlas(options)).toMatchObject({ reusedStates: 3, incremental: { mode: 'build' } })
    await write('hidden.txt', String(options.incremental))
    expect((await buildAtlas(options)).reusedStates).toBe(0)
  }
  await buildAtlas(site)
  await Bun.write(extra, 'changed')
  const global = await buildAtlas(site)
  expect(global.reusedStates).toBe(0)
  expect(global.reuse.states.recaptured.map(s => s.reason)).toEqual(['global', 'global', 'global'])
  expect((await buildAtlas({ ...site, dataRevision: 'changed' })).reusedStates).toBe(0)
  expect(await buildAtlas({ ...site, cache: false })).toMatchObject({ reusedStates: 0, incremental: { mode: 'off' } })
  await rejects(buildAtlas({ ...site, incremental: 'maybe' }), /incremental/)
})

local('discovered states track dependencies loaded during their replay prefix', async ({ config, write }) => {
  await write('index.html', `<h1>A</h1><button>Next</button><p></p><script>
    document.querySelector('button').onclick = () => {
      window.ready = fetch('/lazy.txt').then(async r => {
        document.querySelector('h1').textContent = 'B'
        document.querySelector('p').textContent = await r.text()
      })
    }
  </script>`)
  await Bun.write(config.adapter, await Bun.file(config.adapter).text() +
    "window.atlasActions = () => window.atlasIdentify() === 'A' ? ['next'] : []")
  const options = {
    ...config, scenarios: [config.scenarios[0]],
    exploration: { mode: 'discovered', actions: [{
      action: 'next', label: 'Next', safe: true, settleMs: 0, input: { type: 'click', selector: 'button' },
    }] },
  }
  await write('lazy.txt', 'old')
  await buildAtlas(options)
  await write('unrelated.txt', 'unrelated')
  expect(await buildAtlas(options)).toMatchObject({ reusedStates: 2, reusedEdges: 1, incremental: { wholeBuildRecords: 0 } })
  await write('lazy.txt', 'new')
  expect(await buildAtlas(options)).toMatchObject({ reusedStates: 1, reusedEdges: 0 })
})

local('diagnostics distinguish media loss, refresh and invalid records without forwarding private manifest fields', async ({ config, write, read }) => {
  const { readReuseReport } = await import('../src/verify.js')
  for (const id of ['A', 'B', 'C']) await write(id + '.html', '<h1>' + id + '</h1>')
  const site = await staticSite(config)
  const { path } = await buildAtlas(site)
  const initial = await read()
  await rm(join(path, initial.states[0].image))
  const { reuse } = await buildAtlas({ ...site, refresh: ['C'] })
  expect(reuse.states.recaptured).toEqual([{ id: 'A', reason: 'media' }, { id: 'C', reason: 'refresh' }])
  expect(await readReuseReport(path)).toEqual(reuse)
  const altered = await read()
  altered.states[0].reason = 'private text'
  await Bun.write(join(path, 'manifest.json'), JSON.stringify(altered))
  await rejects(readReuseReport(path), /inconsistent local/)
  await rm(join(path, 'manifest.json'))
  await symlink(join(path, 'experience.json'), join(path, 'manifest.json'))
  await rejects(readReuseReport(path), /regular file/)
})

local('disabled evidence cannot seed the cache and direct responders keep mount policy in whole-build mode', async ({ config, write }) => {
  await write('index.html', '<h1>A</h1>')
  await write('app/index.html', '<h1>other</h1>')
  const options = {
    ...config, incremental: false,
    scenarios: [{ ...config.scenarios[0], route: '/app/' }],
    application: await staticSiteApplication(config.dist, { base: '/app/' }),
  }
  expect((await buildAtlas({ ...options, cache: false })).reuse.states.recaptured[0].reason).toBe('disabled')
  expect((await buildAtlas(options)).reusedStates).toBe(0)
  expect((await buildAtlas(options)).reusedStates).toBe(1)
  await rejects(buildAtlas({ ...options, application: await staticSiteApplication(config.dist) }),
    /Expected state A but observed other/)
})

local('untracked requests widen just their session to whole-build invalidation', async ({ config, write }) => {
  await write('index.html', `<h1></h1><script>
    const page = location.pathname.slice(1)
    document.querySelector('h1').textContent = page
    if (page === 'B') window.ready = fetch('/opaque', { method: 'POST' })
  </script>`)
  const first = await buildAtlas(config)
  expect(first.incremental.wholeBuildRecords).toBe(1)
  expect((await buildAtlas(config)).reusedStates).toBe(3)
  await write('unrelated.txt', 'changed')
  const changed = await buildAtlas(config)
  expect(changed.reuse.states).toEqual({ reused: 2, recaptured: [{ id: 'B', reason: 'build' }] })
})
