import { test, expect } from 'bun:test'
import { join } from 'node:path'
import { readlink, readdir, symlink, unlink } from 'node:fs/promises'
import { rejects } from 'node:assert/strict'
import { buildAtlas } from '../src/build.js'
import { verifyExperience, readExperience } from '../src/verify.js'
import { desktop, ordersSite } from './orders.js'

export const one = {
  scenarios: [{ ...desktop, id: 'orders', width: 350, height: 260, route: '/orders', entry: true }],
  index: true, requireInteractions: false,
}

test('index and record hashes bind generation, staged mutations and scoped file references', () =>
  ordersSite(async site => {
    const options = { ...site, ...one }
    const { path } = await buildAtlas(options)
    const batch = await readlink(path)
    const { indexHash, states } = await readExperience(path)
    expect(indexHash).toMatch(/^[a-f0-9]{64}$/)
    const records = join(path, 'records.json')
    const [row] = await Bun.file(records).json()
    expect(row.record).toEqual(states[0])
    await verifyExperience(path)
    for (const name of ['index.json','records.json']) {
      const reviewer = { version: name, async inspect({ state }, { asset }) {
        await Bun.write(join(asset(state.image), '..', name), '[]')
        return []
      } }
      await rejects(buildAtlas({ ...options, reviewer }))
      expect(await readlink(path)).toBe(batch)
      await verifyExperience(path)
    }
    expect((await readdir(site.root)).sort()).toEqual(['latest', batch])
    await Bun.write(records, '[]')
    await rejects(verifyExperience(path))
    await unlink(records)
    await symlink('manifest.json', records)
    await rejects(verifyExperience(path))
  }), 20000)
