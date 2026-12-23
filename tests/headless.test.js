import { test, expect } from 'bun:test'
import { rejects } from 'node:assert/strict'
import { mkdtemp, readdir, readlink, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import { assertSilent } from '../src/runner.js'
import { buildAtlas } from '../src/build.js'
import { evidenceFiles } from './files.js'

test('rejects foreground, remote, profile and debug overrides before launch', () => {
  for (const key of ['headless', 'userDataDir', 'channel', 'executablePath', 'connect', 'cdpEndpoint',
    'args', 'open', 'capture', 'launchOptions'])
    expect(() => assertSilent({ [key]: false })).toThrow('browser overrides')
  expect(() => assertSilent({ method: 'desktop' })).toThrow('Headless Shell')
  for (const name of ['PWDEBUG', 'SELENIUM_REMOTE_URL', 'PW_TEST_CONNECT_WS_ENDPOINT']) {
    const saved = process.env[name]
    try {
      process.env[name] = '1'
      expect(() => assertSilent({})).toThrow('silent capture')
    } finally {
      if (saved == null) delete process.env[name]
      else process.env[name] = saved
    }
  }
})

test('isolates each context, preserves physical pixels and publishes only complete evidence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'atlas-test-'))
  try {
    const root = join(dir, 'out')
    const dist = join(dir, 'dist')
    const adapter = join(dir, 'fixture.js')
    await Bun.write(join(dist, 'index.html'), `<!doctype html><meta charset=utf-8>
<style>body{background:#123456;height:300vh}body.active{background:#663322}</style>
<button onclick="document.body.classList.toggle('active')">X</button>
<div id="internal-scroll-selector" style="overflow:auto;height:20px"><div style="height:50px"></div></div>`)
    await Bun.write(adapter, `
      window.atlasPrepare = s => {
        if (localStorage.visited || scrollY !== 0) throw Error('Shared page state')
        localStorage.visited = '1'
        if (s.id === 'b') document.querySelector('button').click()
      }
      window.atlasIdentify = window.atlasStateId = () => document.body.className ? 'b' : 'a'
      window.atlasAct = action => { if (action === 'change') document.querySelector('button').click() }
    `)
    const options = {
      root, adapter, dist, dataRevision: 'fixed', pixelRatio: 2,
      scenarios: ['a', 'b'].map(id => ({
        id, entry: id === 'a', width: 240, height: 120, route: '/internal-route?token=private', theme: 'dark',
      })),
      transitions: [{ from: 'a', to: 'b', action: 'change', label: 'X', safe: true }],
    }
    const { path } = await buildAtlas(options)
    const packet = await evidenceFiles(path)
    const { states, edges: [edge] } = packet
    expect(JSON.stringify(packet)).not.toMatch(/private|captureKey|scrollAreas|pageOverflow|route|fixture/)
    expect(JSON.stringify(packet)).not.toMatch(/internal-route|internal-scroll-selector|evidenceHash/)
    const manifest = await Bun.file(join(path, 'manifest.json')).json()
    expect(manifest.states[0].scrollAreas).toContain('div#internal-scroll-selector')
    expect(manifest.states[0].route).toBe('/internal-route')
    expect(states[1].path).toEqual(['change'])
    expect(edge.verified).toBe(true)
    expect(states[0].fidelity).toMatchObject({
      method: 'chrome-headless-shell', theme: 'dark', devicePixelRatio: 2, pixelWidth: 480, pixelHeight: 240,
    })
    for (const [file, rgb] of [[edge.before, [18, 52, 86]], [edge.after, [102, 51, 34]]]) {
      const image = PNG.sync.read(Buffer.from(await Bun.file(join(path, file)).arrayBuffer()))
      expect([image.width, image.height]).toEqual([480, 240])
      const center = 4 * ((image.height / 2) * image.width + image.width / 2)
      expect([...image.data.subarray(center, center + 3)]).toEqual(rgb)
    }
    expect(await buildAtlas(options)).toMatchObject({ reusedStates: 2, reusedEdges: 1 })
    await Bun.write(join(path, states[0].image), 'corrupt')
    expect(await buildAtlas(options)).toMatchObject({ reusedStates: 1, reusedEdges: 0 })
    const previous = await readlink(path)
    const bad = { ...options.transitions[0], action: 'noop' }
    await rejects(buildAtlas({ ...options, transitions: [bad] }), /Expected state b/)
    await rejects(buildAtlas({ ...options, signal: AbortSignal.abort() }))
    await rejects(buildAtlas({ ...options, timeoutMs: 15, cache: false }))
    expect(await readlink(path)).toBe(previous)
    expect((await readdir(root)).sort()).toEqual(['latest', previous])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 60000)

test('missing shell never falls back to a desktop browser', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'atlas-no-engine-'))
  try {
    const result = Bun.spawnSync([process.execPath, '-e',
      'const {resolveShell} = await import("./src/engine.js"); await resolveShell()'], {
      cwd: join(import.meta.dir, '..'),
      env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: dir },
    })
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr.toString()).toContain('requires Google Chrome Headless Shell')
    expect(await readdir(dir)).toEqual([])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
