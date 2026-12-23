import { test, expect } from 'bun:test'
import { mkdtemp, readdir, readlink, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { traverse } from '../src/graph.js'
import { publish } from '../src/publish.js'
import { evidenceFiles } from './files.js'

const graph = { states: [{ id: 'one', image: 'first', path: [] }], edges: [] }
const load = (id) => Buffer.from(id)

async function archive(run) {
  const root = await mkdtemp(join(tmpdir(), 'atlas-publication-'))
  try {
    await run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('publishing a path or a driver observation alone never certifies visual evidence', async () => {
  await archive(async (root) => {
    const path = await publish(root, graph, { load })
    const packet = () => Bun.file(join(path, 'experience.json')).json()
    expect((await packet()).states[0]).toMatchObject({
      verified: false,
      path: null,
      pathEntry: null,
      entry: false,
      reachability: 'unknown',
    })
    const plan = await traverse({
      open: (steps) => ({ id: String(steps.length % 2) }),
      actions: () => [{ id: 'toggle', safe: true }],
      capture: (s) => s.id,
    })
    const inspected = []
    await publish(root, plan, {
      load,
      reviewer: {
        version: '1',
        inspect: ({ edges }) => {
          inspected.push(...edges)
          return []
        },
      },
    })
    expect(inspected.length).toBeGreaterThan(0)
    expect(inspected.every((edge) => edge.verified === false)).toBe(true)
    for (const name of ['manifest.json', 'experience.json']) {
      const data = await Bun.file(join(path, name)).json()
      expect(data.states.every((s) => s.verified === false && s.path === null)).toBe(true)
      expect(data.edges.every((e) => e.verified === false)).toBe(true)
    }
    // The general exploration API remains usable for planning.
    expect(plan.states[1].path).toEqual(['toggle'])
  })
})

test('a reviewer cannot publish modified evidence or displace the last complete generation', async () => {
  await archive(async (root) => {
    const path = await publish(root, graph, { load })
    const old = await readlink(path)
    for (const mutate of [
      (file) => Bun.write(file, 'changed'),
      (file) => rm(file),
      (file) => Bun.write(join(file, '..', 'experience.json'), '{}'),
      (file) => Bun.write(join(file, '..', 'index.html'), 'unexpected'),
      (file) => Bun.write(join(file, '..', 'extra', 'asset.js'), 'unexpected'),
      (file) => Bun.write(join(file, '..', 'unreferenced.png'), 'unexpected'),
    ]) {
      await expect(
        publish(root, graph, {
          load,
          reviewer: {
            version: '1',
            async inspect({ state }, { asset }) {
              await mutate(asset(state.image))
              return []
            },
          },
        }),
      ).rejects.toThrow()
      expect(await readlink(path)).toBe(old)
      expect((await readdir(root)).sort()).toEqual(['latest', old])
      const data = await Bun.file(join(path, 'experience.json')).json()
      expect(await Bun.file(join(path, data.states[0].image)).text()).toBe('first')
    }
  })
})

test('extensions can only publish regular JSON cache files alongside the evidence', async () => {
  await archive(async root => {
    const latest = await publish(root, graph, { load })
    const old = await readlink(latest)
    const reviewer = { version: '1', inspect: () => [] }
    for (const write of [
      dir => Bun.write(join(dir, 'cache.json'), 'invalid'),
      dir => symlink('experience.json', join(dir, 'cache.json')),
      dir => Bun.write(join(dir, 'report.css'), 'unexpected'),
    ]) {
      await expect(publish(root, graph, {
        load, reviewer, cache: { read: () => new Map(), write },
      })).rejects.toThrow()
      expect(await readlink(latest)).toBe(old)
      await evidenceFiles(latest)
    }
  })
})

test('malformed review caches and altered findings become misses without losing the archive', async () => {
  await archive(async (root) => {
    let calls = 0
    const options = {
      load,
      reviewer: {
        version: '1',
        inspect() {
          calls++
          return ['observed']
        },
      },
    }
    const path = await publish(root, graph, options)
    await evidenceFiles(path, ['cache.json'])
    const cache = join(path, 'cache.json')
    const rows = await Bun.file(cache).json()
    rows[0][1] = ['unrelated']
    for (const invalid of ['{', '{}', '[null]', JSON.stringify(rows)]) {
      const previous = calls
      await Bun.write(cache, invalid)
      await publish(root, graph, options)
      expect(calls).toBe(previous + 1)
      expect((await Bun.file(join(path, 'manifest.json')).json()).reviews[0].findings).toEqual(['observed'])
      await publish(root, graph, options)
      expect(calls).toBe(previous + 1)
    }
  })
})
