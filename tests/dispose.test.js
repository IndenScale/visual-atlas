import { expect, test } from 'bun:test'
import { rejects } from 'node:assert/strict'
import { mkdtemp, readdir, readlink, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildAtlas } from '../src/build.js'

test('setup failure or cancellation releases the host once and preserves both failures', async () => {
  const cancelled = Error('cancelled before setup')
  const cleanup = Error('cannot release host')
  let calls = 0
  const dispose = () => { calls++ }
  await rejects(buildAtlas({ dispose, signal: AbortSignal.abort(cancelled) }), (e) => e === cancelled)
  expect(calls).toBe(1)
  await rejects(buildAtlas({ dispose, get dist() { throw Error('unavailable output') } }), /unavailable output/)
  expect(calls).toBe(2)
  await rejects(buildAtlas({ dispose, application: () => {}, scenarios: [] }), /No required states/)
  expect(calls).toBe(3)
  await rejects(buildAtlas({
    signal: AbortSignal.abort(cancelled),
    async dispose() { calls++; throw cleanup },
  }), (error) => {
    expect(error).toBeInstanceOf(AggregateError)
    expect(error.cause).toBe(cancelled)
    expect(error.errors).toEqual([cancelled, cleanup])
    return true
  })
  expect(calls).toBe(4)
})

test('the host can finish cleanup even when interrupted during an early failure', async () => {
  const child = Bun.spawn([process.execPath, '-e', `
    import { buildAtlas } from './src/build.js'
    const before = process.listenerCount('SIGTERM')
    let disposed = 0
    try {
      await buildAtlas({
        application: () => {}, scenarios: [],
        async dispose() {
          process.kill(process.pid, 'SIGTERM')
          await Bun.sleep(50)
          disposed++
        },
      })
    } catch (error) {
      if (!error.message.includes('No required states')) throw error
    }
    if (disposed !== 1 || process.listenerCount('SIGTERM') !== before) process.exit(1)
  `], { cwd: join(import.meta.dir, '..'), stdout: 'ignore', stderr: 'ignore' })
  expect(await child.exited).toBe(0)
})

test('release precedes final validation and review, including cache hits and failures', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'atlas-dispose-'))
  try {
    const dist = join(dir, 'dist')
    const root = join(dir, 'evidence')
    const adapter = join(dir, 'adapter.js')
    const page = join(dist, 'index.html')
    await Bun.write(page, '<!doctype html><h1>Workspace</h1>')
    await Bun.write(adapter, `
      window.atlasPrepare = () => {}
      window.atlasIdentify = () => document.querySelector('h1')?.textContent
    `)
    const state = { id: 'Workspace', entry: true, route: '/', width: 320, height: 120 }
    const options = {
      dist, root, adapter, scenarios: [state], requireInteractions: false,
      dataRevision: 'stable', reviewCache: false,
    }
    const order = []
    const reviewer = { version: '1', inspect() { order.push('review'); return [] } }
    const { path } = await buildAtlas({
      ...options,
      async dispose() {
        await Bun.sleep(5)
        order.push('release')
      },
      reviewer,
    })
    expect(order).toEqual(['release', 'review'])
    const first = await readlink(path)
    const reused = await buildAtlas({
      ...options,
      async dispose() {
        expect(await readlink(path)).toBe(first)
        order.push('release reused')
      },
      reviewer,
    })
    expect(reused.reusedStates).toBe(1)
    expect(order).toEqual(['release', 'review', 'release reused', 'review'])
    const previous = await readlink(path)
    const packet = await Bun.file(join(path, 'experience.json')).text()
    async function failure(overrides, expected) {
      let calls = 0
      const { dispose, ...rest } = overrides
      await rejects(buildAtlas({
        ...options,
        ...rest,
        async dispose() {
          calls++
          expect(await readlink(path)).toBe(previous)
          await dispose?.()
        },
      }), expected)
      expect(calls).toBe(1)
      expect(await readlink(path)).toBe(previous)
      expect(await Bun.file(join(path, 'experience.json')).text()).toBe(packet)
      expect((await readdir(root)).sort()).toEqual(['latest', previous])
    }
    const cleanup = Error('release failed')
    await failure({ reviewer, dispose() { throw cleanup } }, (error) => error === cleanup)
    expect(order).toHaveLength(4)
    await failure({
      reviewer: { version: 'rejected', inspect() { throw Error('review failed') } },
    }, /review failed/)
    const cancelled = Error('cancelled during release')
    for (const fail of [false, true]) {
      const controller = new AbortController()
      await failure({
        signal: controller.signal,
        dispose() {
          controller.abort(cancelled)
          if (fail) throw cleanup
        },
      }, (error) => {
        if (!fail) return error === cancelled
        expect(error).toBeInstanceOf(AggregateError)
        expect(error.errors).toEqual([cancelled, cleanup])
        return true
      })
    }
    await failure({ scenarios: [{ ...state, id: 'Absent' }] }, /Expected state Absent/)
    await failure({ dispose: () => Bun.write(page, '<h1>Changed during release</h1>') }, /Build inputs changed/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 60000)
