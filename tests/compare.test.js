import { test, expect } from 'bun:test'
import { rejects } from 'node:assert/strict'
import { mkdtemp, rm, symlink, mkdir, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { PNG } from 'pngjs'
import { compare } from '../src/compare.js'
import { digest } from '../src/contract.js'

async function sample(run) {
  const dir = await mkdtemp(join(tmpdir(), 'atlas-diff-'))
  try {
    const before = join(dir, 'before.json')
    const after = join(dir, 'after.json')
    const out = join(dir, 'out')
    for (const [file, color] of [['blue.png', 0x315786ff], ['green.png', 0x46755cff]]) {
      const data = Buffer.alloc(800 * 420 * 4)
      for (let i = 0; i < data.length; i += 4) data.writeUInt32BE(color, i)
      await Bun.write(join(dir, file), PNG.sync.write({ data, width: 800, height: 420 }))
    }
    const state = {
      id: 'orders', verified: true, name: '订单', group: '我的', image: 'blue.png', scrollAreas: ['#private'],
    }
    const open = {
      from: 'orders', action: 'open', to: 'retired', label: '查看', actionSource: 'browser',
      inputType: 'click', verified: true, selector: '#private',
    }
    const back = { from: 'retired', action: 'back', to: 'orders', verified: true }
    const journey = {
      id: 'inspect', entry: 'orders', verified: true, actions: ['open', 'back'], steps: [open, back],
    }
    const edit = { ...open, to: 'new', verified: false }
    const close = { from: 'new', action: 'cancel', to: 'orders', verified: true }
    await Bun.write(before, JSON.stringify({
      states: [state, { ...state, id: 'retired' }], edges: [open, back], journeys: [journey],
    }))
    await Bun.write(after, JSON.stringify({
      states: [
        { ...state, name: '全部订单', group: '团队', verified: false, image: 'green.png' },
        { ...state, id: 'new', name: '全部订单', group: '团队' },
      ],
      edges: [edit, close],
      journeys: [{ ...journey, verified: false, actions: ['open', 'cancel'], steps: [edit, close] }],
    }))
    await run({ dir, out, before, after, state })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('comparison separates identity, visual changes, rewired edges and ordered journeys', () =>
  sample(async ({ before, after, out }) => {
    const rows = await compare(before, after, out)
    expect(rows.map((r) => r.status)).toEqual(['modified', 'removed', 'added'])
    expect(rows[0]).toMatchObject({
      changed: 100, changedPixels: 800 * 420, fields: ['name', 'group', 'verified', 'image'],
    })
    expect(rows[1].after).toBeUndefined()
    expect(rows[2].before).toBeUndefined()
    const report = await Bun.file(join(out, 'changes.json')).json()
    expect(report.comparisonSha256).toBe(digest(await Bun.file(join(out, 'comparison.json')).text()))
    expect(report.summary.edges).toEqual({ added: 1, removed: 1, modified: 1 })
    expect(report.edges[0]).toMatchObject({
      from: 'orders', action: 'open', fields: ['to', 'verified'],
      before: { to: 'retired', verified: true }, after: { to: 'new', verified: false },
    })
    expect(report.journeys[0]).toMatchObject({
      id: 'inspect', status: 'modified', fields: ['actions', 'verified', 'steps'],
    })
    expect(rows[0].before.scroll).toEqual(['#private'])
    expect((await readdir(out)).sort()).toEqual(['changes.json', 'comparison.json', 'images'])
    expect((await readdir(join(out, 'images'))).sort()).toEqual([
      '1-after.png', '1-before.png', '2-before.png', '3-after.png',
    ])
    for (const name of ['comparison.json', 'changes.json'])
      expect(await Bun.file(join(out, name)).text()).not.toContain('#private')
  }))

test('comparison reruns use JSON ownership and protect unrecognized files and mismatched rows', () =>
  sample(async ({ before, after, out }) => {
    const unrelated = join(out, 'index.html')
    await Bun.write(unrelated, 'host-owned')
    await rejects(compare(before, after, out), /unrelated or incomplete/)
    expect(await readdir(out)).toEqual(['index.html'])
    await rm(unrelated)
    await compare(before, after, out)
    const changes = join(out, 'changes.json')
    const list = join(out, 'comparison.json')
    const previous = await Bun.file(changes).json()
    delete previous.comparisonSha256
    await Bun.write(changes, JSON.stringify({ ...previous, states: [] }))
    await rejects(compare(after, before, out), /Inconsistent previous comparison/)
    await Bun.write(changes, JSON.stringify(previous))
    await compare(after, before, out)
    await Bun.write(unrelated, 'host-owned')
    await rejects(compare(before, after, out), /Unrelated comparison output/)
    expect(await Bun.file(unrelated).text()).toBe('host-owned')
    await rm(unrelated)
    const rows = await Bun.file(list).json()
    rows[0].name = 'another archive'
    await Bun.write(list, JSON.stringify(rows))
    await rejects(compare(before, after, out), /do not belong/)
    expect(await Bun.file(list).json()).toEqual(rows)
  }))

test('comparison only removes known generated media and refuses redirected output', () =>
  sample(async ({ dir, before, after, out, state }) => {
    await compare(before, after, out)
    const generated = join(out, 'images/3-after.png')
    expect(await Bun.file(generated).exists()).toBe(true)
    const unrelated = join(out, 'images/99-after.png')
    await Bun.write(unrelated, 'keep')
    await Bun.write(after, JSON.stringify({ states: [state] }))
    await compare(after, after, out)
    expect(await Bun.file(generated).exists()).toBe(false)
    expect(await Bun.file(unrelated).text()).toBe('keep')
    await Bun.write(join(out, 'images/1-after.png'), 'manually changed')
    await rejects(compare(after, after, out), /Unrelated image/)
    expect(await Bun.file(join(out, 'images/1-after.png')).text()).toBe('manually changed')
    const trap = join(dir, 'trap')
    await mkdir(trap)
    await symlink(join(out, 'images'), join(trap, 'images'))
    await rejects(compare(after, after, trap), /output type/)
    await rejects(compare(after, after, dir), /separate comparison/)
    await Bun.write(before, JSON.stringify({ states: [state, state] }))
    await rejects(compare(before, after, out), /ambiguous state/)
  }))
