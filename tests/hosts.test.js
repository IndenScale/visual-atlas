import { test, expect } from 'bun:test'
import { rejects } from 'node:assert/strict'
import { symlinkSync } from 'node:fs'
import { mkdtemp, readlink, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build, resolveConfig } from 'vite'
import { build as rollupBuild } from 'vite7'
import { buildAtlas } from '@visual-atlas/core/build'
import { staticSite, staticSiteApplication, viteAtlas } from '@visual-atlas/core/hosts'

async function project(run) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'atlas-site-')))
  try {
    const dist = join(dir, 'output')
    const root = join(dir, 'evidence')
    const adapter = join(dir, 'atlas.js')
    await Bun.write(adapter, `
      window.atlasPrepare = () => {}
      window.atlasIdentify = () => document.querySelector('h1').textContent
    `)
    await run({ dir, dist, root, adapter })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const view = { width: 320, height: 180, pixelRatio: 1 }
const home = { ...view, id: 'home', route: '/guide/', entry: true }
const options = { scenarios: [home], requireInteractions: false, dataRevision: 'site' }
const site = '<!doctype html><meta charset="utf-8"><h1>home</h1>'
const latest = root => join(root, 'latest')

test('SSG serves only canonical, contained files with MIME types and a strict base boundary', () =>
  project(async ({ dir, dist, root }) => {
    await Bun.write(join(dist, 'index.html'), site)
    await Bun.write(join(dist, 'topic/index.html'), 'directory')
    await Bun.write(join(dist, 'about.html'), 'flat')
    await Bun.write(join(dist, 'assets/图.svg'), '<svg/>')
    await Bun.write(join(dir, 'outside.html'), 'outside')
    await symlink(join(dir, 'outside.html'), join(dist, 'link.html'))
    const application = await staticSiteApplication(dist, { base: '/guide' })
    const get = (path, method = 'GET') => application(new Request('https://site.invalid' + path, { method }))
    expect(await (await get('/guide/')).text()).toBe(site)
    expect(await (await get('/guide/topic/?a=b')).text()).toBe('directory')
    expect(await (await get('/guide/topic/index.html')).text()).toBe('directory')
    for (const path of ['/guide/about', '/guide/about.html']) expect(await (await get(path)).text()).toBe('flat')
    const asset = await get('/guide/assets/%E5%9B%BE.svg?rev=1')
    expect(asset.headers.get('content-type')).toContain('image/svg+xml')
    expect(await asset.text()).toBe('<svg/>')
    const head = await get('/guide/about', 'HEAD')
    expect(head.headers.get('content-type')).toContain('text/html')
    expect(await head.text()).toBe('')
    expect((await get('/guide/', 'POST')).status).toBe(405)
    expect((await get('/guide/link.html')).status).toBe(403)
    for (const path of ['/', '/guide', '/guides/', '/guide/topic', '/guide/void', '/guide/about/',
      '/guide/missing.js', '/guide/about.html/index.html', '/guide/%2e%2e/outside.html'])
      expect((await get(path)).status).toBe(404)
    for (const path of ['/guide/%', '/guide/a%2fb', '/guide/%5c', '/guide//topic/', '/guide/%00'])
      expect((await get(path)).status).toBe(400)
    for (const base of ['https://site.invalid/', '//another/', '/a/../b', '/a%2fb', '/a?b', '/a#c', 'a'])
      await rejects(staticSiteApplication(dist, { base }), /base path/)
    await rejects(staticSite({ dist, root, application }), /own application/)
    await symlink(dist, join(dir, 'alias'))
    await rejects(staticSite({ dist, root: join(dir, 'alias/nested/latest') }), /separate/)
  }))

test('SSG captures real cross-document navigation, relative assets and missing resources', () =>
  project(async ({ dist, root, adapter }) => {
    await Bun.write(join(dist, 'index.html'), site + '<a href="topic/">Read</a>')
    await Bun.write(join(dist, 'topic/index.html'),
      '<h1>Loading</h1><a href="../">Back</a><script src="./page.js"></script>')
    await Bun.write(join(dist, 'topic/page.js'), 'document.querySelector("h1").textContent="topic"')
    const edge = { safe: true, input: { type: 'click', selector: 'a' }, settleMs: 0 }
    const config = await staticSite({
      dist, root, adapter, base: '/guide/', dataRevision: 'site',
      scenarios: [home, { ...view, id: 'topic', route: '/guide/topic/' }],
      transitions: [
        { ...edge, from: 'home', to: 'topic', action: 'open', label: 'Read' },
        { ...edge, from: 'topic', to: 'home', action: 'back', label: 'Back' },
      ],
      journeys: [{ id: 'read', entry: 'home', actions: ['open', 'back'] }],
      requirements: { reachable: ['topic'], journeys: ['read'] },
    })
    const { path } = await buildAtlas(config)
    const packet = await Bun.file(join(path, 'experience.json')).json()
    expect(packet.journeys[0].steps.map(s => [s.actionSource, s.observedTo]))
      .toEqual([['browser', 'topic'], ['browser', 'home']])
    const current = await readlink(path)
    await rm(join(dist, 'topic/page.js'))
    await rejects(buildAtlas(config), /Failed script resource \(404\)/)
    await rm(join(dist, 'topic/index.html'))
    await rejects(buildAtlas(config), /Failed document resource \(404\)/)
    expect(await readlink(path)).toBe(current)
  }), 60000)

test('remounting identical output invalidates evidence with unchanged routes', () =>
  project(async ({ dist, root, adapter }) => {
    await Bun.write(join(dist, 'index.html'), site)
    await Bun.write(join(dist, 'guide/index.html'), '<h1>different</h1>')
    const config = { ...options, dist, root, adapter }
    const initial = await staticSite({ ...config, base: '/guide' })
    await buildAtlas(initial)
    expect((await buildAtlas(initial)).reusedStates).toBe(1)
    await rejects(buildAtlas(await staticSite(config)), /observed different/)
  }), 30000)

test('Vite waits for all disk writes, resolves subpath assets, and propagates capture failure', () =>
  project(async ({ dir, dist, root }) => {
    await Bun.write(join(dir, 'index.html'), '<h1>Loading</h1><script type="module" src="/main.js"></script>')
    await Bun.write(join(dir, 'main.js'), 'document.querySelector("h1").textContent="home"')
    const events = []
    const finalizer = {
      name: 'write-final-input',
      async writeBundle() {
        await Bun.sleep(1)
        events.push('write')
        await Bun.write(join(dir, 'theme.txt'), 'complete')
      },
      async closeBundle() {
        await Bun.sleep(1)
        events.push('close')
      },
    }
    const plugin = viteAtlas({ root: 'evidence' }, async info => {
      expect(info).toMatchObject({ root: dir, base: '/guide/', dist })
      events.push('atlas')
      return {
        ...options, adapter: 'atlas.js', inputs: ['theme.txt'],
        scenarios: [{ ...home, route: '/guide/account' }],
        dispose: async () => { await Bun.sleep(1); events.push('disposed') },
      }
    })
    const config = {
      root: dir, base: '/guide/', configFile: false, logLevel: 'silent', plugins: [finalizer, plugin],
      build: { outDir: 'output', rollupOptions: { output: [{ format: 'es' }, { format: 'es' }] } },
    }
    await build(config)
    expect(events).toEqual(['write', 'write', 'close', 'atlas', 'disposed'])
    const path = latest(root)
    const current = await readlink(path)
    expect((await Bun.file(join(path, 'experience.json')).json()).states[0].observedId).toBe('home')
    await rejects(build({ ...config, appType: 'mpa' }), /Failed document resource \(404\)/)
    expect(await readlink(path)).toBe(current)
    await Bun.write(join(dir, 'main.js'), 'document.querySelector("h1").textContent="unexpected"')
    await rejects(build(config), /observed unexpected/)
    expect(await readlink(path)).toBe(current)
  }), 60000)

test('Vite does not publish for serve, watch, SSR, in-memory, interrupted or ambiguous builds', () =>
  project(async ({ dir, root }) => {
    await Bun.write(join(dir, 'index.html'), site)
    await Bun.write(join(dir, 'server.js'), 'export const rendered = true')
    let calls = 0
    const plugin = viteAtlas({}, () => { calls++; throw Error('Capture was called') })
    const config = { root: dir, configFile: false, logLevel: 'silent', plugins: [plugin] }
    const serve = await resolveConfig({ ...config }, 'serve')
    expect(serve.plugins.some(p => plugin.some(part => p.name === part.name))).toBe(false)
    await build({ ...config, build: { write: false } })
    await build({ ...config, build: { ssr: join(dir, 'server.js') } })
    const watch = { environment: {
      name: 'client', config: { root: dir, command: 'build', build: { outDir: 'dist', watch: {} } },
    }, meta: { watchMode: true } }
    const [guard, capture] = plugin
    await capture.buildStart.call(watch)
    await guard.renderStart.handler.call(watch, {})
    capture.writeBundle.handler.call(watch, {})
    await capture.closeBundle.handler.call(watch)
    const fail = () => { throw Error('Vite interrupted') }
    for (const hook of ['buildStart', 'generateBundle', 'writeBundle', 'closeBundle'])
      await rejects(build({ ...config, plugins: [{ name: 'stop', [hook]: fail }, plugin] }))
    const late = { name: 'late', enforce: 'post', closeBundle: { order: 'post', handler() {} } }
    await rejects(build({ ...config, plugins: [plugin, late] }), /Place viteAtlas last/)
    const prior = join(dir, 'dist/atlas/latest/experience.json')
    await Bun.write(prior, 'existing')
    expect(() => viteAtlas(() => ({}))).toThrow('static configuration')
    await rejects(build({ ...config, plugins: [viteAtlas({ root: 'dist/atlas' })] }), /separate/)
    expect(await Bun.file(prior).text()).toBe('existing')
    await rejects(build({
      ...config, build: { rollupOptions: { output: [{ dir: join(dir, 'a') }, { dir: join(dir, 'b') }] } },
    }), /single Vite output/)
    expect(calls).toBe(0)
    expect(await Bun.file(join(latest(root), 'experience.json')).exists()).toBe(false)
  }), 30000)

test('Vite prevents publicDir from copying local evidence, including nested aliases', () =>
  project(async ({ dir, root }) => {
    await Bun.write(join(dir, 'index.html'), site)
    const publish = (evidence, extra = {}) => build({
      root: dir, base: '/guide/', configFile: false, logLevel: 'silent', ...extra,
      plugins: [viteAtlas({ ...options, root: evidence, adapter: 'atlas.js' })],
    })
    await rejects(publish('public/atlas'), /publicDir/)
    await rejects(publish('static/atlas', { publicDir: 'static' }), /publicDir/)
    await Bun.write(join(root, 'local.json'), 'private')
    await symlink(root, join(dir, 'alias'))
    await rejects(publish('alias/atlas', { publicDir: root }), /publicDir/)
    await rejects(publish(root, { publicDir: 'alias' }), /publicDir/)
    await Bun.write(join(dir, 'public/nested/site.txt'), 'public')
    await symlink(join(root, 'local.json'), join(dir, 'public/nested/data.json'))
    await rejects(publish(root), /publicDir/)
    expect(await Bun.file(join(dir, 'dist/nested/data.json')).exists()).toBe(false)
    await publish(root, { build: { copyPublicDir: false } })
    await publish(root, { publicDir: false })
    expect(await Bun.file(join(dir, 'dist/nested/data.json')).exists()).toBe(false)
    await rm(join(dir, 'public/nested/data.json'))
    await publish(root)
    expect(await Bun.file(join(dir, 'dist/nested/site.txt')).text()).toBe('public')
  }), 30000)

for (const [version, bundle] of [['7', rollupBuild], ['8', build]]) {
  test('Vite ' + version + ' rechecks aliases before copying public or emptying the build directory', () =>
    project(async ({ dir, root, dist }) => {
      await Bun.write(join(dir, 'index.html'), site)
      await Bun.write(join(dir, 'public/asset.txt'), 'asset')
      const publish = (...plugins) => bundle({
        root: dir, configFile: false, logLevel: 'silent', base: '/guide/',
        build: { outDir: dist },
        plugins: [...plugins, viteAtlas({ ...options, root, adapter: 'atlas.js' })],
      })
      await publish()
      const prior = await readlink(latest(root))
      const packet = join(latest(root), 'experience.json')
      const original = await Bun.file(packet).text()
      const keep = join(dist, 'previous.txt')
      const link = join(dir, 'public/leak')
      const expose = () => symlinkSync(latest(root), link)
      await Bun.write(keep, 'untouched')
      for (const hook of [
        { async buildEnd() { await Bun.sleep(1); expose() } },
        { outputOptions() { expose() } },
        { enforce: 'pre', renderStart: { order: 'pre', async handler() { await Bun.sleep(1); expose() } } },
      ]) {
        await rejects(publish({ name: 'change-public', ...hook }), /Vite publicDir/)
        expect(await Bun.file(join(dist, 'leak/experience.json')).exists()).toBe(false)
        expect(await Bun.file(keep).text()).toBe('untouched')
        expect(await readlink(latest(root))).toBe(prior)
        await rm(link)
      }

      // Without emptyOutDir, copyFile follows an existing output symlink and
      // would overwrite a previously published packet with the public asset.
      const destination = join(dist, 'asset.txt')
      await rm(destination)
      await rejects(bundle({
        root: dir, configFile: false, logLevel: 'silent', base: '/guide/',
        build: { outDir: dist, emptyOutDir: false },
        plugins: [
          { name: 'redirect-asset', async buildEnd() { await symlink(packet, destination) } },
          viteAtlas({ ...options, root, adapter: 'atlas.js' }),
        ],
      }), /Vite output directory/)
      expect(await Bun.file(packet).text()).toBe(original)

      await rm(dist, { recursive: true })
      await rejects(publish({
        name: 'redirect-output',
        async buildEnd() { await symlink(root, dist) },
      }), /separate/)
      expect(await readlink(latest(root))).toBe(prior)
      expect(await Bun.file(packet).text()).toBe(original)
      await rm(dist)
      await publish()
      expect(await readlink(latest(root))).not.toBe(prior)
      expect(await Bun.file(join(dist, 'asset.txt')).text()).toBe('asset')
    }), 30000)
}

test('a late configuration cannot relocate evidence and releases resources even on validation error', () =>
  project(async ({ dir }) => {
    await Bun.write(join(dir, 'index.html'), site)
    const closed = []
    const plugin = viteAtlas({ root: 'atlas', dispose: () => closed.push('config') }, async () => ({
      root: 'other', dispose: () => closed.push('late'),
    }))
    await rejects(build({ root: dir, configFile: false, logLevel: 'silent', plugins: [plugin] }), /first argument/)
    expect(closed).toEqual(['late', 'config'])
  }))

test('followable application redirects are rejected before navigation, without disclosing destinations', () =>
  project(async ({ dist, root, adapter }) => {
    const input = join(dist, 'response.txt')
    await Bun.write(input, '200')
    const application = async () => {
      const status = Number(await Bun.file(input).text())
      return status === 200
        ? new Response(site, { headers: { 'content-type': 'text/html' } })
        : new Response(null, { status, headers: { lOcAtIoN: '/other?key=private' } })
    }
    const config = { ...options, dist, root, adapter, application }
    const { path } = await buildAtlas(config)
    expect((await buildAtlas(config)).reusedStates).toBe(1)
    const current = await readlink(path)
    for (const status of [301, 302, 303, 307, 308]) {
      await Bun.write(input, String(status))
      await rejects(buildAtlas(config), err => {
        expect(err.message).toContain('Application redirects are blocked')
        expect(err.message).not.toMatch(/other|private/)
        return true
      })
      expect(await readlink(path)).toBe(current)
    }
  }), 60000)
