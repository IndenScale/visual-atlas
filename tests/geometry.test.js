import { expect, test } from 'bun:test'
import { mkdtemp, rm, readlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildAtlas } from '../src/build.js'
import { readExperience, inspectPacket } from '../src/verify.js'
import { queryPacket } from '../src/query.js'
import { reviewPacket } from '../src/experience.js'
import { geometryConfig } from '../src/geometry.js'

const geometry = {
  targets: [
    { id: 'item', selector: '#sensitive-identifier' },
    { id: 'overlay', selector: 'aside' },
    { id: 'scroll', selector: 'section' },
    { id: 'text', selector: 'label' },
    { id: 'missing', selector: 'header' },
    { id: 'hidden', selector: 'footer' },
    { id: 'many', selector: 'div' },
  ],
  pairs: [{ a: 'item', b: 'overlay' }, { a: 'text', b: 'missing' }],
}

test('geometry never forwards private source locations to the captured page', () => {
  const source = { file: 'internal.vue', line: 9 }
  const targets = [{ id: 'title', selector: 'h1', source }]
  expect(geometryConfig({ targets, diagnostics: true }).targets).toEqual([{ id: 'title', selector: 'h1' }])
  for (const invalid of [
    { targets }, { targets: [] }, { targets: [...geometry.targets, ...geometry.targets] },
    { targets: [{ id: '#private', selector: '#id' }] },
    { ...geometry, pairs: [{ a: 'item', b: 'other' }] },
    { ...geometry, pairs: [{ a: 'overlay', b: 'item' }, { a: 'item', b: 'overlay' }] },
    { diagnostics: true, targets: [{ ...targets[0], source: { ...source, text: 'body' } }] },
  ]) expect(() => geometryConfig(invalid)).toThrow('Invalid geometry')
})

test('CSS geometry is bound to actual state, edge and step observations without DOM or source hints', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'atlas-layout-'))
  try {
    const dist = join(dir, 'dist'), root = join(dir, 'evidence'), adapter = join(dir, 'driver.js')
    await Bun.write(join(dist,'index.html'), `<!doctype html>
      <style>
      body{margin:0}section{position:absolute;top:10px;left:10px;width:80px;height:60px;overflow:auto}
      #sensitive-identifier{width:120px;height:30px;background:teal}
      aside{position:absolute;top:20px;left:60px;width:50px;height:40px;background:gold;pointer-events:none}
      label{position:absolute;top:100px;width:30px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      button{position:absolute;left:120px;top:100px}
      </style>
      <section><div id="sensitive-identifier"></div><div></div></section><aside></aside>
      <label>Long hidden label</label><footer hidden>secret</footer>
      <button onclick="document.querySelector('aside').style.left='180px'">Move</button>`)
    await Bun.write(adapter, `
      window.atlasPrepare = s => { if(s.id==='moved') document.querySelector('aside').style.left='180px' }
      window.atlasIdentify = () => document.querySelector('aside').style.left ? 'moved' : 'start'
    `)
    const options = {
      root, adapter, dist, geometry, dataRevision: 'test',
      scenarios: ['start','moved'].map(id => ({ id, entry: id === 'start', width: 200, height: 170, route: '/', pixelRatio: 2 })),
      transitions: [{ action: 'move', label: 'Move', from: 'start', to: 'moved', safe: true, settleMs: 0,
        input: { type: 'click', selector: 'button' } }],
      journeys: [{ id: 'flow', entry: 'start', actions: ['move'] }],
    }
    const { path } = await buildAtlas(options)
    const packet = await readExperience(root)
    const { targets, pairs } = packet.states[0].geometry
    expect(targets[0]).toMatchObject({ box: { x: 10, y: 10, width: 120, height: 30 }, clips: 1, visible: { width: 80 } })
    expect(targets[2]).toMatchObject({ overflowX: 40, scrollX: true })
    expect(targets[3]).toMatchObject({ ellipsis: true })
    expect(targets.slice(4).map(t => t.status)).toEqual(['missing','hidden','ambiguous'])
    expect(pairs).toEqual([{ a: 'item', b: 'overlay', area: 1000, visibleArea: 600 }, { a: 'text', b: 'missing' }])
    for (const item of [packet.edges[0], packet.journeys[0].steps[0]]) {
      expect(item.beforeGeometry.pairs).toEqual(pairs)
      expect(item.afterGeometry.pairs[0]).toMatchObject({ area: 0, visibleArea: 0 })
      expect(item.afterGeometry.targets[1].visible.width).toBe(20)
    }
    const manifest = () => Bun.file(join(path, 'manifest.json')).json()
    expect(JSON.stringify(await manifest())).not.toContain('layoutDiagnostics')
    const privateLayout = structuredClone(geometry)
    privateLayout.diagnostics = true
    privateLayout.targets[0].source = { file: 'secret-module.tsx', line: 27 }
    await buildAtlas({ ...options, geometry: privateLayout })
    const diagnostics = (await manifest()).states[0].layoutDiagnostics
    expect(diagnostics[0]).toMatchObject({ source: { file: 'secret-module.tsx', line: 27 } })
    expect(diagnostics[1].source).toBeNull()
    const withHints = await readExperience(root)
    const inspect = queryPacket(withHints, 'inspect', ['start'])
    expect(reviewPacket(inspect)).toEqual(inspect)
    for (const item of [withHints, inspect, reviewPacket(inspect)])
      expect(JSON.stringify(item)).not.toMatch(/sensitive-identifier|layoutDiagnostics|secret-module|ancestry|selector/)
    inspect.state.geometry.targets[0].selector = 'private'
    expect(() => reviewPacket(inspect)).toThrow()
    const changed = structuredClone(packet)
    changed.states[0].geometry.targets[2].overflowX++
    expect(() => inspectPacket(changed)).toThrow(/observation/)
    const before = await readlink(path)
    await expect(buildAtlas({ ...options, geometry: { ...geometry, targets: [] } })).rejects.toThrow('Invalid geometry')
    expect(await readlink(path)).toBe(before)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 60000)
