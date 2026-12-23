import { test, expect } from 'bun:test'
import { rejects } from 'node:assert/strict'
import { mkdtemp, readlink, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildAtlas } from '@visual-atlas/core/build'
import { staticSite, staticSiteApplication } from '@visual-atlas/core/hosts'
import { verifyExperience } from '@visual-atlas/core/verify'

const base = '/library/'
const home = '<h1>home</h1><a href="/library/manual">Open</a><script src="/library/theme.js"></script>'
const manual = '<h1>manual</h1><a href="/library">Back</a>'

async function project(run) {
  const dir = await mkdtemp(join(tmpdir(), 'atlas-base-'))
  try {
    const dist = join(dir, 'out')
    const adapter = join(dir, 'atlas.js')
    await Bun.write(join(dist, 'index.html'), home)
    await Bun.write(join(dist, 'manual.html'), manual)
    await Bun.write(join(dist, 'topic/index.html'), '<h1>topic</h1>')
    await Bun.write(join(dist, 'theme.js'), 'document.body.style.color = "navy"')
    await Bun.write(adapter, `
      window.atlasPrepare = () => {}
      window.atlasIdentify = () => document.querySelector('h1').textContent
    `)
    await run({ dir, dist, root: join(dir, 'evidence'), adapter })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('a bare base alias is opt-in and limited to the exact mount for HEAD and GET', () =>
  project(async ({ dir, dist }) => {
    const strict = await staticSiteApplication(dist, { base })
    const alias = await staticSiteApplication(dist, { base, allowBareBase: true })
    await rejects(staticSiteApplication(dist, { base, allowBareBase: 'yes' }), /allowBareBase/)
    for (const method of ['HEAD', 'GET']) {
      const request = path => new Request('https://site.invalid' + path, { method })
      expect((await strict(request('/library'))).status).toBe(404)
      for (const path of ['/library', '/library?query=1', '/library/', '/library/index.html']) {
        const response = await alias(request(path))
        expect(response.status).toBe(200)
        expect(response.headers.get('location')).toBeNull()
        expect(response.headers.get('content-type')).toContain('text/html')
        expect(await response.text()).toBe(method === 'HEAD' ? '' : home)
      }
      for (const path of ['/', '/libraries', '/library.txt', '/library/topic', '/library/missing', '/theme.js'])
        expect((await alias(request(path))).status).toBe(404)
      expect((await alias(request('/library/topic/'))).status).toBe(200)
    }
    await rm(join(dist, 'index.html'))
    const index = new Request('https://site.invalid/library')
    expect((await alias(index)).status).toBe(404)
    await Bun.write(join(dir, 'outside.html'), home)
    await symlink(join(dir, 'outside.html'), join(dist, 'index.html'))
    expect((await alias(index)).status).toBe(403)
  }))

test('returning to the bare base uses real links, keeps relative URLs and invalidates reuse when disabled', () =>
  project(async ({ dist, root, adapter }) => {
    const viewport = { width: 360, height: 200, pixelRatio: 1 }
    const input = { type: 'click', selector: 'a' }
    const config = {
      dist, root, adapter, base, dataRevision: 'library',
      scenarios: [
        { ...viewport, id: 'home', route: '/library/', entry: true },
        { ...viewport, id: 'manual', route: '/library/manual' },
      ],
      transitions: [
        { from: 'home', to: 'manual', action: 'open', label: 'Open', safe: true, input },
        { from: 'manual', to: 'home', action: 'back', label: 'Back', safe: true, input },
      ],
      journeys: [{ id: 'visit', entry: 'home', actions: ['open', 'back'] }],
    }
    const allowed = await staticSite({ ...config, allowBareBase: true })
    const { path } = await buildAtlas(allowed)
    expect((await verifyExperience(root)).valid).toBe(true)
    const packet = await Bun.file(join(path, 'experience.json')).json()
    expect(packet.journeys[0].steps.map(step => [step.actionSource, step.observedTo]))
      .toEqual([['browser', 'manual'], ['browser', 'home']])
    expect((await buildAtlas(allowed)).reusedJourneys).toBe(1)
    const current = await readlink(path)
    await rejects(buildAtlas(await staticSite(config)), /Failed document resource \(404\)/)
    await Bun.write(join(dist, 'index.html'), home.replace('/library/theme.js', './theme.js'))
    await rejects(buildAtlas(allowed), /Failed script resource \(404\)/)
    expect(await readlink(path)).toBe(current)
  }), 60000)
