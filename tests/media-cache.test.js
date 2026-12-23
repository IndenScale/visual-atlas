import { expect, test } from 'bun:test'
import { lstat, open, readlink, readdir, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { buildAtlas } from '../src/build.js'
import { readExperience, readReuseReport, verifyExperience } from '../src/verify.js'
import { desktop, ordersSite } from './orders.js'

const option = site => ({ ...site, requireInteractions: false, index: true,
  scenarios: [{ ...desktop, id: 'orders', width: 420, height: 310, entry: true, route: '/orders' }] })

test('a warm build revalidates media without rewriting it and isolates writable staging from old readers', () =>
  ordersSite(async site => {
    const config = option(site)
    const { root } = site
    const first = await buildAtlas(config)
    const { image } = (await readExperience(root)).states[0]
    const path = join(first.path, image)
    const handle = await open(path, 'r')
    try {
      const original = await handle.stat()
      expect(first.mediaBytes).toMatchObject({ written: original.size, reused: 0 })
      const warm = await buildAtlas(config)
      expect(warm.executions.captures).toBe(0)
      expect(warm.mediaBytes).toEqual({ written: 0, reused: original.size, read: 3 * original.size })
      expect((await readReuseReport(root)).mediaBytes).toEqual(warm.mediaBytes)
      expect((await lstat(path)).ino).not.toBe(original.ino)
      expect((await handle.readFile()).equals(Buffer.from(await Bun.file(path).arrayBuffer()))).toBe(true)
      const current = await readlink(first.path)
      const files = async () => {
        expect((await readdir(root)).sort()).toEqual(['latest', current])
        expect((await verifyExperience(root)).batchId).toBe(warm.batchId)
      }
      await files()
      // Writing through a hard link to the old generation would damage it.
      const reviewer = { version: 'mutation', async inspect({ state }, { asset }) {
        await Bun.write(asset(state.image), 'damaged')
        return []
      } }
      await expect(buildAtlas({ ...config, reviewer })).rejects.toThrow(/changed during publication/)
      await files()
      await expect(buildAtlas({ ...config, dispose() { throw Error('cleanup') } })).rejects.toThrow('cleanup')
      await files()
      const ctrl = new AbortController()
      const cancel = { version: 'stop', inspect() { ctrl.abort(Error('stop')); return [] } }
      await expect(buildAtlas({ ...config, signal: ctrl.signal, reviewer: cancel })).rejects.toThrow('stop')
      await files()
      const forced = await buildAtlas({ ...config, refresh: ['orders'] })
      expect(forced.executions.captures).toBe(1)
      expect(forced.mediaBytes).toMatchObject({ written: 0, reused: original.size })
    } finally {
      await handle.close()
    }
  }), 30000)

test('a redirect cannot lend media to a fresh publication or redirect the generation pointer', () =>
  ordersSite(async site => {
    const config = option(site)
    const { path } = await buildAtlas(config)
    const media = (await readExperience(site.root)).states[0].image
    const file = join(path, media), outside = join(site.dist, '..', 'outside.png')
    await Bun.write(outside, Bun.file(file))
    await rm(file)
    await symlink(outside, file)
    const repaired = await buildAtlas(config)
    expect(repaired.executions.captures).toBe(1)
    expect(repaired.mediaBytes.written).toBeGreaterThan(0)
    expect((await lstat(file)).isFile()).toBe(true)
    await verifyExperience(site.root)
    await rm(path)
    await symlink('..', path)
    await expect(buildAtlas(config)).rejects.toThrow(/generation/)
    expect(await readlink(path)).toBe('..')
    expect(await Bun.file(outside).exists()).toBe(true)
  }), 30000)
