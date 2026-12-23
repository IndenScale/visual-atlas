import { expect, test } from 'bun:test'
import { rejects } from 'node:assert/strict'
import { readlink } from 'node:fs/promises'
import { join } from 'node:path'
import { buildAtlas } from '../src/build.js'
import { endpointSnapshot, resolveEndpoints } from '../src/endpoints.js'
import { readExperience } from '../src/verify.js'
import { ordersWithRetry } from './services.js'

test('each isolated session resets its service sequence, preserving retry and cancellation in journeys', () =>
  ordersWithRetry(async ({ config, error, write }) => {
    let resets = 0
    config.reset = () => { resets++ }
    const { path } = await buildAtlas(config)
    expect(resets).toBe(7)
    const first = await readExperience(path)
    const stamp = async () => (await Bun.file(join(path, 'manifest.json')).json()).capture.dependencyStamp
    const previousStamp = await stamp()
    expect(previousStamp.data).toMatch(/^[a-f0-9]{64}$/)
    expect(first.journeys[0].steps.map(s => s.observedTo)).toEqual(['error', 'preview', 'orders'])
    expect((await buildAtlas(config)).reusedJourneys).toBe(1)
    expect(resets).toBe(7)
    error.delayMs++
    const update = await buildAtlas(config)
    expect((await stamp()).injection).not.toBe(previousStamp.injection)
    expect(update.reusedStates).toBe(1)
    expect(update.reusedJourneys).toBe(0)
    expect(resets).toBe(13)
    expect(JSON.stringify(await readExperience(path))).not.toMatch(/private-revision|api\/preview|hidden-secret/)
    const previous = await readlink(path)
    const html = await Bun.file(join(config.dist, 'index.html')).text()
    await write('dist/index.html', html.replace("hidden-secret')", "hidden-secret', {method:'POST'})"))
    await rejects(buildAtlas(config), /endpoint allowance/)
    expect(await readlink(path)).toBe(previous)
  }), 30000)

test('local endpoint alternatives are explicit, bounded, and never selected by query strings', () =>
  ordersWithRetry(async ({ config, dir, error }) => {
    const snapshot = await endpointSnapshot(config.endpoints)
    const req = method => new Request('http://127.0.0.1/api/preview?service=retry', { method })
    const normal = snapshot.session({})
    const retry = snapshot.session({ serviceCondition: 'retry' })
    expect((await normal(req('GET'), 'fetch').response()).status).toBe(200)
    expect((await retry(req('HEAD'), 'fetch').response()).status).toBe(503)
    const first = retry(req('GET'), 'fetch')
    const next = retry(req('GET'), 'xhr')
    expect((await first.response()).status).toBe(503)
    expect((await next.response()).status).toBe(200)
    expect(retry(req('GET'), 'fetch').position).toBe(2)
    expect(() => normal(req('GET'), 'script')).toThrow('allowance')
    const only = await endpointSnapshot({ '/api/preview': { byService: { retry: error } } })
    expect(() => only.session({})(req('GET'), 'fetch')).toThrow('authorized')
    for (const value of [{ sequence: [] }, { file: 'path', sequence: [error] }, { byService: { a: {} } },
      { sequence: [{ ...error, status: 307 }] }, { ...error, delayMs: -1 }, { ...error, delayMs: 60001 },
      { ...error, delayMs: 0.5 }, { ...error, background: 'yes' }])
      expect(() => resolveEndpoints({ '/a': value })).toThrow('endpoint')
    const twice = resolveEndpoints(resolveEndpoints({
      '/a': { byService: { retry: { sequence: ['error.txt', 'ok.txt'] } } },
    }, dir))
    expect(twice['/a'].byService.retry.sequence[1].file).toBe(join(dir, 'ok.txt'))
  }))
