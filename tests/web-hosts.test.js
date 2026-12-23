import { expect, test } from 'bun:test'
import { rejects } from 'node:assert/strict'
import { mkdtemp, readlink, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildAtlas } from '@visual-atlas/core/build'
import { serverApp, singlePage, viteAtlas, voidApp } from '@visual-atlas/core/hosts'
import { build } from 'vite'

async function project(run) {
  const dir = await mkdtemp(join(tmpdir(), 'atlas-web-'))
  const dist = join(dir, 'browser'), root = join(dir, 'evidence'), adapter = join(dir, 'atlas.js')
  const write = (name, data) => Bun.write(join(dir, name), data)
  const read = () => Bun.file(join(root, 'latest/manifest.json')).json()
  const html = `<!doctype html><h1></h1><p></p><script>
    const page = location.pathname.split('/').pop()
    document.querySelector('h1').textContent = page
    window.ready = fetch('/api/' + page + '?token=not-for-export').then(async r => {
      const text = (await r.json()).value
      document.querySelector('p').textContent = r.status + ': ' + text
    })
  </script>`
  try {
    await write('browser/index.html', html)
    await write('atlas.js', `
      window.atlasPrepare = () => window.ready
      window.atlasIdentify = () => document.querySelector('h1').textContent
    `)
    for (const page of ['summary', 'orders']) await write(page + '.json', '{"value":"initial"}')
    const config = {
      dist, root, adapter, base: '/app/', dataRevision: 'stable', requireInteractions: false,
      scenarios: ['summary', 'orders'].map(id => ({
        id, entry: true, route: '/app/' + id, width: 220, height: 120, pixelRatio: 1,
      })),
      endpoints: {
        '/api/summary': join(dir, 'summary.json'),
        '/api/orders': { file: join(dir, 'orders.json'), status: 409 },
      },
    }
    await run({ config, dir, write, read, html })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('history fallback and file-backed endpoints track actual GETs, response status and private data', () =>
  project(async ({ config, write, read }) => {
    const site = await singlePage(config)
    const response = path => site.application(new Request('http://127.0.0.1' + path, { headers: { accept: 'text/html' } }))
    expect((await response('/app/orders')).status).toBe(200)
    expect((await response('/app/missing.js')).status).toBe(404)
    expect((await response('/outside')).status).toBe(404)
    const { path } = await buildAtlas(site)
    const first = await read()
    expect(first.capture.incremental).toMatchObject({ mode: 'resources', wholeBuildRecords: 0 })
    await write('orders.json', '{"value":"updated"}')
    expect((await buildAtlas(site)).reusedStates).toBe(1)
    const updated = await read()
    expect(updated.states.map(s => s.cached)).toEqual([true, false])
    expect(updated.states[1].image).not.toBe(first.states[1].image)
    site.endpoints['/api/orders'].status = 200
    expect((await buildAtlas(site)).reusedStates).toBe(1)
    expect((await read()).states[1].image).not.toBe(updated.states[1].image)
    for (const file of ['manifest.json', 'experience.json'])
      expect(await Bun.file(join(path, file)).text()).not.toMatch(/not-for-export|orders\.json|\/api\/orders/)
    const prior = await readlink(path)
    await rejects(buildAtlas({ ...site, dispose: () => write('orders.json', '{}') }), /Build inputs changed/)
    expect(await readlink(path)).toBe(prior)
    await rejects(singlePage({ ...config, application() {} }), /own application/)
  }), 30000)

test('Vite resolves endpoint files relative to the project root', () =>
  project(async ({ config, dir, write, read, html }) => {
    const root = await realpath(dir)
    await write('index.html', html)
    const publish = () => build({
      root, configFile: false, base: '/app/', logLevel: 'silent', build: { outDir: 'browser' },
      plugins: [viteAtlas({ ...config, dist: 'browser', root: 'evidence', endpoints: {
        '/api/summary': 'summary.json', '/api/orders': 'orders.json',
      } })],
    })
    await publish()
    await write('summary.json', '{"value":"changed"}')
    await publish()
    expect((await read()).states.map(s => s.cached)).toEqual([false, true])
  }), 30000)

test('invalid endpoint paths, redirected files and unsafe response settings fail before publication', () =>
  project(async ({ config, dir }) => {
    const site = await singlePage(config)
    for (const endpoints of [[], { 'https://other/': 'path' }, { '/a?b': 'path' }, { '/a/../b': 'path' },
      { '/a': { file: 'path', status: 301 } }, { '/a': { file: 'path', contentType: 'a\nx' } }])
      await rejects(buildAtlas({ ...site, endpoints }), /endpoint/)
    const link = join(dir, 'alias')
    await symlink(join(dir, 'summary.json'), link)
    await rejects(buildAtlas({ ...site, endpoints: { '/a': link } }), /regular endpoint/)
  }))

test('in-process SSR handles actual requests, serves strict public assets, and invalidates server code', () =>
  project(async ({ config, dir, write }) => {
    await write('browser/theme.css', 'body {color: teal}')
    await write('server/app.js', 'first')
    const handle = request => {
      const page = new URL(request.url).pathname.split('/').pop()
      if (page === 'theme.css') return null
      return new Response('<link rel="stylesheet" href="/app/theme.css"><h1>' + page + '</h1>',
        { headers: { 'content-type': 'text/html' } })
    }
    const serverDir = join(dir, 'server')
    const site = await serverApp({ ...config, handle, inputs: [serverDir] })
    expect((await buildAtlas(site)).incremental.mode).toBe('build')
    expect((await buildAtlas(site)).reusedStates).toBe(2)
    await write('server/app.js', 'second')
    expect((await buildAtlas(site)).reusedStates).toBe(0)
    const app = {
      fetch(request, env) { return handle(request) ?? env.ASSETS.fetch(request) },
    }
    const options = await voidApp({ ...config, mode: 'server', serverDir, app })
    await buildAtlas(options)
    expect((await buildAtlas(options)).reusedStates).toBe(2)
    await write('server/app.js', 'third')
    expect((await buildAtlas(options)).reusedStates).toBe(0)
    await rejects(serverApp(config), /handle/)
    await rejects(voidApp({ ...config, mode: 'server' }), /app.fetch/)
    await rejects(voidApp({ ...config, mode: 'bad' }), /Void mode/)
    await rejects(voidApp({ ...config, app }), /server mode/)
    await rejects(voidApp({ ...config, serverDir: config.dist, mode: 'server', app }), /separate/)
  }), 30000)
