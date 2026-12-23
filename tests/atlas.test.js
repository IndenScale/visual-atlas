import { test, expect } from 'bun:test'
import { traverse } from '../src/graph.js'
import { publish } from '../src/publish.js'
import { evidenceFiles } from './files.js'
import { mkdtemp, rm, readdir, readlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const driver = {
  open: (path) => ({ id: String(path.length % 2) }),
  actions: () => [{ id: 'next', safe: true }, { id: 'delete' }],
  capture: (s) => s.id,
}
test('cycle terminates, unknown actions skipped, shortest replay retained', async () => {
  const graph = await traverse(driver)
  expect(graph.states.map((s) => s.path)).toEqual([[], ['next']])
  expect(graph.edges.map((e) => e.to)).toEqual(['1', '0'])
  expect(graph.skipped.length).toBe(2)
  await expect(traverse({ ...driver, limit: 1 })).rejects.toThrow('budget')
  await expect(traverse({ ...driver, actions: () => [{ id: 'x' }, { id: 'x' }] })).rejects.toThrow(
    'ambiguous',
  )
})
test('latest survives failure, reviewer cache invalidates, obsolete generations removed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'atlas-'))
  try {
    const graph = await traverse(driver)
    let calls = 0
    const options = {
      load: async (x) => Buffer.from(x),
      reviewer: {
        version: 'a',
        inspect: () => {
          calls++
          return []
        },
      },
    }
    const current = await publish(root, graph, options)
    const before = await readlink(current)
    await expect(
      publish(root, graph, {
        load: () => {
          throw Error('broken')
        },
      }),
    ).rejects.toThrow('broken')
    expect(await readlink(current)).toBe(before)
    await publish(root, graph, options)
    expect(calls).toBe(2)
    graph.states[0].image = 'changed'
    await publish(root, graph, options)
    // The neighboring state also receives the changed destination as evidence.
    expect(calls).toBe(4)
    options.reviewer.version = 'b'
    await publish(root, graph, options)
    expect(calls).toBe(6)
    expect((await readdir(root)).length).toBe(2)
  } finally {
    await rm(root, { recursive: true })
  }
})
import { coverage } from '../src/graph.js'
test('coverage checks action and destination, not just adjacency', async () => {
  const graph = await traverse(driver)
  const wrong = { from: '0', action: 'next', to: '0' }
  const result = coverage(graph, { states: ['0', '2'], edges: [graph.edges[0], wrong] })
  expect(result.missingStates).toEqual(['2'])
  expect(result.missingEdges).toEqual([wrong])
})
test('unstable replay fails instead of silently merging', async () => {
  let count = 0
  await expect(traverse({ ...driver, open: () => ({ id: String(count++) }) })).rejects.toThrow(
    'Unstable replay',
  )
})
test('publication stores text as JSON data and never invokes a legacy rendering hook', async () => {
  const root = await mkdtemp(join(tmpdir(), 'atlas-'))
  try {
    const graph = await traverse(driver)
    graph.title = 'unused'
    graph.states[0].name = '</script><img src=x>'
    const current = await publish(root, graph, {
      load: (s) => Buffer.from(s),
      render() { throw Error('Obsolete hook invoked') },
    })
    const packet = await evidenceFiles(current)
    expect(packet.states[0].name).toBe(graph.states[0].name)
    expect(await Bun.file(join(current, 'manifest.json')).json()).not.toHaveProperty('title')
  } finally {
    await rm(root, { recursive: true })
  }
})
test('changing the reviewer invalidates cache even at the same version, cache can be disabled', async () => {
  const root = await mkdtemp(join(tmpdir(), 'atlas-'))
  try {
    const graph = await traverse(driver)
    let calls = 0
    const opts = { load: (s) => Buffer.from(s), reviewer: { version: 'same', inspect: () => ['old'] } }
    await publish(root, graph, opts)
    opts.reviewer.inspect = () => {
      calls++
      return ['new']
    }
    await publish(root, graph, opts)
    expect(calls).toBe(2)
    await publish(root, graph, { ...opts, cache: false })
    expect(calls).toBe(4)
    const adapter = { read: () => new Map(), write: (_dir, used) => expect(used.size).toBe(2) }
    await publish(root, graph, {
      ...opts,
      cache: adapter,
      pipeline: async (...args) => {
        const { review } = await import('../src/graph.js')
        return review(...args)
      },
    })
    expect(calls).toBe(6)
  } finally {
    await rm(root, { recursive: true })
  }
})

test('profiles release the page before the next mount and preserve replay links', async () => {
  const { traverseProfiles } = await import('../src/graph.js')
  const log = []
  const profiles = [{ id: 'desktop' }, { id: 'mobile' }]
  const mount = async ({ id }) => {
    log.push(id)
    return {
      driver,
      dispose: async () => {
        await Bun.sleep(1)
        log.push('closed')
      },
    }
  }
  const graph = await traverseProfiles(profiles, mount)
  expect(log).toEqual(['desktop', 'closed', 'mobile', 'closed'])
  expect(graph.states.map((s) => s.id)).toEqual(['desktop/0', 'desktop/1', 'mobile/0', 'mobile/1'])
  expect(graph.edges.at(-1).to).toBe('mobile/0')
  expect(graph.skipped.at(-1).from).toBe('mobile/1')
  log.length = 0
  await expect(
    traverseProfiles(profiles, async (p) => ({ ...(await mount(p)), driver: { ...driver, limit: 1 } })),
  ).rejects.toThrow('budget')
  expect(log).toEqual(['desktop', 'closed'])
})

test('layout evidence measures only scrollable axes and leaves hidden regions out', async () => {
  const { layoutEvidence } = await import('../src/capture.js')
  const box = {
    localName: 'div',
    id: 'results',
    scrollWidth: 150,
    clientWidth: 100,
    scrollHeight: 200,
    clientHeight: 200,
    overflowX: 'auto',
    overflowY: 'auto',
    getClientRects: () => [{}],
  }
  const doc = {
    documentElement: box,
    defaultView: { getComputedStyle: (el) => el },
    querySelectorAll: () => [box, { ...box, overflowX: 'hidden' }, { ...box, getClientRects: () => [] }],
  }
  expect(layoutEvidence(doc)).toEqual({ pageOverflow: [50, 0], scrollAreas: ['div#results'] })
})

test('ordered replay disposes even after a capture failure before opening another page', async () => {
  const { replay } = await import('../src/replay.js')
  let mounted = 0
  const log = []
  await replay([1, 2, 3], {
    open: async (id) => {
      expect(mounted++).toBe(0)
      return {
        capture() {
          if (id === 2) throw Error('lost')
          return id
        },
        async dispose() {
          await Bun.sleep(1)
          mounted--
        },
      }
    },
    save: (id, result) => log.push(result),
    fail: (id, e) => log.push(e.message),
  })
  expect(log).toEqual([1, 'lost', 3])
  expect(mounted).toBe(0)
})
test('visual comparison matches renamed states by stable ID and measures changed pixels', async () => {
  const { difference, compare } = await import('../src/compare.js')
  const { PNG } = await import('pngjs')
  const image = (value) => ({ width: 1, height: 1, data: Buffer.from([value, 20, 50, 255]) })
  expect(difference(image(0), image(20))).toBe(0)
  expect(difference(image(0), image(255))).toBe(100)
  const root = await mkdtemp(join(tmpdir(), 'atlas-compare-'))
  try {
    const state = { id: '1', name: 'one', group: 'desktop', image: 'a.png' }
    await Bun.write(join(root, 'a.png'), PNG.sync.write(image(10)))
    await Bun.write(join(root, 'a.json'), JSON.stringify({ states: [state] }))
    await Bun.write(join(root, 'b.json'), JSON.stringify({ states: [{ ...state, name: 'two' }] }))
    const rows = await compare(join(root, 'a.json'), join(root, 'b.json'), join(root, 'out'))
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: '1', status: 'modified', fields: ['name'], changed: 0,
      before: { name: 'one' }, after: { name: 'two' },
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
