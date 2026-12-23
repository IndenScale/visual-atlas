import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { chmod, lstat, mkdtemp, readFile, readlink, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import { packets } from '../src/experience.js'
import { review } from '../src/graph.js'
import { publish } from '../src/publish.js'
import { qoderReviewer } from '../src/qoder.js'
import { combineReviewers, commandReviewer } from '../src/reviewers.js'

function local(name, task) {
  test(name, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'atlas-reviewer-test-'))
    try {
      await task(dir)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
}

const secret = 'unrelated-host-metadata'
const hash = (bytes) => createHash('sha256').update(bytes).digest()
const load = (id) => PNG.sync.write({ width: 2, height: 1, data: hash(id).subarray(0, 8) })
const state = (id) => ({ id, image: id, verified: true, observedId: id, entry: id === 'A', route: secret })
const step = (from, to, scope) => ({
  from, to, verified: true, observedFrom: from, observedTo: to, actionSource: 'adapter',
  action: 'next', label: 'Next', before: scope + from, after: scope + to, input: { selector: secret },
})
const graph = { states: [state('A')], edges: [] }
const connected = {
  states: ['A', 'B', 'C', 'D'].map(state),
  edges: [step('A', 'B', 'one'), step('B', 'C', 'two')],
  journeys: [{
    id: 'flow', entry: 'A', verified: true, actions: ['next', 'next'],
    steps: [step('A', 'B', 'path'), step('B', 'C', 'path')],
  }],
  skipped: [{ from: 'A', reason: 'not-allowed', action: secret }],
  capture: { environment: { locale: 'zh-CN', other: secret } },
}
const config = { command: process.execPath, version: 'rules-v1' }
const inline = (code, extra) => commandReviewer({ ...config, args: ['-e', code], ...extra })
const manifest = (dir) => Bun.file(join(dir, 'latest', 'manifest.json')).json()
const run = async (dir, reviewer, data = graph, options) => {
  await publish(dir, data, { load, reviewer, ...options })
  return (await manifest(dir)).reviews
}

test('the public graph entry still bundles for the browser without server dependencies', async () => {
  const bundle = await Bun.build({ entrypoints: [join(import.meta.dir, '../src/graph.js')], target: 'browser' })
  expect(bundle.success).toBe(true)
  expect(await bundle.outputs[0].text()).not.toMatch(/Bun\.spawn|node:(?:fs|crypto|child_process)/)
})

test('command configuration must be explicit and cannot override the environment, cwd or shell', () => {
  for (const invalid of [
    undefined, {}, { ...config, version: '' }, { ...config, command: 'bun' }, { ...config, shell: true },
    { ...config, cwd: '/' }, { ...config, env: {} }, { ...config, args: 'review.js' }, { ...config, args: [1] },
    { ...config, inputs: ['relative'] }, { ...config, timeoutMs: 0 }, { ...config, maxOutputBytes: Infinity },
  ]) expect(() => commandReviewer(invalid)).toThrow(/reviewer/i)
  for (const invalid of [[], [{}], null, [{ version: '1' }]]) expect(() => combineReviewers(invalid)).toThrow()
})

local('one private directory per packet has only linked media and a minimal environment', async (dir) => {
  const log = join(dir, 'locations')
  const script = join(dir, 'review command.js')
  const literal = '$HOME *; echo literal'
  await Bun.write(script, `
    import { appendFile, readdir, realpath } from 'node:fs/promises'
    const raw = await Bun.stdin.text()
    const p = JSON.parse(raw)
    const files = new Set([p.state.image, ...p.neighbors.map(s => s.image)])
    for (const edge of [...p.edges, ...p.journeys.flatMap(j => j.steps)]) {
      files.add(edge.before)
      files.add(edge.after)
    }
    const here = process.cwd()
    if (JSON.stringify((await readdir(here)).sort()) !== JSON.stringify([...files].sort()) ||
        process.argv.at(-1) !== ${JSON.stringify(literal)} || raw.includes(${JSON.stringify(secret)}) ||
        raw.includes(${JSON.stringify(dir)}) || process.env.ATLAS_PARENT_PROBE ||
        await realpath(process.env.HOME) !== here || await realpath(process.env.TMPDIR) !== here ||
        p.schemaVersion !== 1 || p.environment.locale !== 'zh-CN') throw Error()
    for (const file of files) if (!Bun.file(file).size) throw Error()
    await appendFile(${JSON.stringify(log)}, here + '\\n')
    const issue = { title: 'Inspection', severity: 'info', status: 'verified' }
    const findings = [{ ...issue, evidence: [p.state.image] }]
    if (p.state.id === 'A') {
      if (p.neighbors.map(s => s.id).join() !== 'B' || p.journeys[0].steps.length !== 2) throw Error()
      findings.push({ ...issue, edge: { from: 'A', action: 'next', to: 'B' }, evidence: [p.edges[0].after] })
      findings.push({ ...issue, journey: { id: 'flow', step: 2 }, evidence: [p.journeys[0].steps[1].after] })
    }
    console.log(JSON.stringify(findings))
  `)
  const previous = process.env.ATLAS_PARENT_PROBE
  process.env.ATLAS_PARENT_PROBE = secret
  try {
    const reviewer = commandReviewer({ ...config, args: [script, literal] })
    const results = await run(dir, reviewer, connected)
    expect(results.map((item) => item.findings.length)).toEqual([3, 1, 1, 1])
    expect((await manifest(dir)).reviewer).not.toContain(script)
    const locations = (await readFile(log, 'utf8')).trim().split('\n')
    expect(new Set(locations).size).toBe(4)
    for (const path of locations) await expect(lstat(path)).rejects.toThrow(/ENOENT/)
    const [packet] = packets(await Bun.file(join(dir, 'latest', 'experience.json')).json())
    packet.extra = packet.environment.extra = packet.state.route = packet.edges[0].input = secret
    packet.journeys[0].steps[0].fidelity = { extra: secret }
    const asset = (file) => join(dir, 'latest', file)
    expect(await reviewer.inspect(packet, { asset })).toHaveLength(3)
    await expect(reviewer.inspect({ ...packet, neighbors: [...packet.neighbors, state('D')] }, { asset }))
      .rejects.toThrow(/reviewer/i)
  } finally {
    if (previous === undefined) delete process.env.ATLAS_PARENT_PROBE
    else process.env.ATLAS_PARENT_PROBE = previous
  }
})

local('the documented Bun reviewer reads a real PNG and reports evidence limits without claiming a defect', async (dir) => {
  const doc = await Bun.file(join(import.meta.dir, '../docs/reviewers.md')).text()
  const code = doc.split('```js\n')[1].split('\n```')[0]
  const script = join(dir, 'reviewer.js')
  await Bun.write(script, code)
  const results = await run(dir, commandReviewer({ ...config, args: ['--no-install', script] }), connected)
  expect(results[0].findings[0]).toMatchObject({ state: 'A', status: 'unverified', detail: '本轮独立截图为 2 × 1 像素。' })
  expect(results[1].findings).toEqual([])
  expect(results[3].findings[0].title).toContain('无法到达')
})

local('direct invocation rejects traversal, links, digest mismatches and invalid verified references', async (dir) => {
  const bytes = load('A')
  const image = hash(bytes).toString('hex') + '.png'
  const [packet] = packets({ states: [{ ...state('A'), image }], edges: [] })
  const asset = (file) => join(dir, file)
  const reviewer = inline('console.log("[]")')
  await Bun.write(asset('original'), bytes)
  await symlink('original', asset(image))
  await expect(reviewer.inspect(packet, { asset })).rejects.toThrow(/media file/)
  await rm(asset(image))
  await Bun.write(asset(image), load('other'))
  await expect(reviewer.inspect(packet, { asset })).rejects.toThrow(/digest/)
  packet.state.image = '../' + image
  await expect(reviewer.inspect(packet, { asset })).rejects.toThrow(/media reference/)
  packet.state.image = image
  await Bun.write(asset(image), bytes)
  packet.state.observedId = 'mismatch'
  const verified = inline(`
    const p = JSON.parse(await Bun.stdin.text())
    console.log(JSON.stringify([{ title:'X', severity:'low', status:'verified', evidence:[p.state.image] }]))
  `)
  await expect(verified.inspect(packet, { asset })).rejects.toThrow(/finding evidence/)
})

local('malformed, excessive or misattributed results fail privately and leave latest intact', async (dir) => {
  await run(dir, undefined)
  const latest = join(dir, 'latest')
  const old = await readlink(latest)
  const wrongStep = `
    const p = JSON.parse(await Bun.stdin.text())
    const item = { title: 'X', severity: 'high', status: 'verified', journey: { id: 'flow', step: 1 } }
    console.log(JSON.stringify([{ ...item, evidence: [p.edges[0].after] }]))
  `
  for (const [code, reason] of [
    ['console.log("unrelated-host-metadata")', /JSON/],
    ['console.log("{}")', /JSON/],
    ['process.stdout.write(Buffer.from([91, 34, 255, 34, 93]))', /encoding/],
    ['console.log("[]"); console.log("extra")', /JSON/],
    ['console.log("x".repeat(4096))', /limit/],
    ['console.error("x".repeat(4096)); console.log("[]")', /limit/],
    ['console.error("unrelated-host-metadata"); process.exit(4)', /exited/],
    [wrongStep, /evidence/],
  ]) {
    const result = await run(dir, inline(code, { maxOutputBytes: 512 }), connected).catch((error) => error)
    expect(result).toBeInstanceOf(Error)
    expect(result.message).toMatch(reason)
    expect(result.message).not.toContain(secret)
    expect(result.message).not.toContain(dir)
    expect(await readlink(latest)).toBe(old)
  }
})

local('timeout and build cancellation terminate active work, remove copies and release the publish lock', async (dir) => {
  for (const cancel of [false, true]) {
    const marker = join(dir, 'location-' + cancel)
    const controller = new AbortController()
    const reviewer = inline(`
      await Bun.write(${JSON.stringify(marker)}, process.cwd())
      await Bun.sleep(10000)
    `, { timeoutMs: cancel ? 5000 : 400 })
    const pending = run(dir, reviewer, graph, { signal: controller.signal }).catch((error) => error)
    if (cancel) {
      for (let i = 0; i < 200 && !Bun.file(marker).size; i++) await Bun.sleep(10)
      controller.abort()
    }
    const error = await pending
    expect(error.message).toMatch(cancel ? /cancel/i : /timed out/)
    const location = await Bun.file(marker).text()
    expect(error.message).not.toContain(location)
    await expect(lstat(location)).rejects.toThrow(/ENOENT/)
  }
  expect(await run(dir, inline('console.log("[]")'))).toHaveLength(1)
})

local('review cache follows files, arguments, member order, implementation, hidden version and evidence', async (dir) => {
  const file = join(dir, 'review.js')
  const rules = join(dir, 'rules.txt')
  await Bun.write(file, 'console.log(JSON.stringify(["first"]))')
  await Bun.write(rules, 'rule-a')
  const opts = { ...config, args: [file], inputs: [rules] }
  const local = commandReviewer(opts)
  const custom = { version: 'x', inspect: () => ['custom'] }
  const all = combineReviewers([local, custom])
  const first = async (reviewer = all, data) => (await run(dir, reviewer, data))[0]
  expect(await first()).toMatchObject({ cached: false, findings: ['first', 'custom'] })
  expect((await first()).cached).toBe(true)
  await Bun.write(file, 'console.log(JSON.stringify(["other"]))')
  expect(await first()).toMatchObject({ cached: false, findings: ['other', 'custom'] })
  await Bun.write(rules, 'rule-b')
  expect((await first()).cached).toBe(false)
  custom.inspect = () => ['updated']
  expect(await first()).toMatchObject({ cached: false, findings: ['other', 'updated'] })
  custom.version = 'y'
  expect((await first()).cached).toBe(false)
  expect((await first(all, { ...graph, states: [{ ...state('A'), image: 'changed' }] })).cached).toBe(false)
  expect((await first()).cached).toBe(false)
  expect((await first()).cached).toBe(true)
  expect(await first(combineReviewers([custom, local]))).toMatchObject({ cached: false, findings: ['updated', 'other'] })
  const changed = commandReviewer({ ...opts, args: [file, '--new-flag'] })
  expect((await first(combineReviewers([custom, changed]))).cached).toBe(false)
  const mutate = { version: 'z', async inspect() { await Bun.write(rules, 'rule-c'); return [] } }
  await expect(first(combineReviewers([local, mutate]))).rejects.toThrow(/changed during review/)
  await rm(rules)
  await expect(first()).rejects.toThrow(/Reviewer #1.*input/)
})

local('ordered composition isolates mutations and supports a local Qoder executable without sending data', async (dir) => {
  const cli = join(dir, 'local-review')
  await Bun.write(cli, '#!' + process.execPath + '\n' + `
    const file = process.argv[process.argv.indexOf('--attachment') + 1]
    if (!Bun.file(file).size) process.exit(1)
    console.log('local comment')
  `)
  await chmod(cli, 0o700)
  const member = { version: '1', inspect(packet) {
    packet.state.image = 'changed.png'
    return ['comment']
  } }
  const after = { version: '2', inspect({ state }) {
    return [{ title: 'Observed', severity: 'info', status: 'verified', evidence: [state.image] }]
  } }
  const all = combineReviewers([member, qoderReviewer({ cli }), after])
  const [result] = await run(dir, all)
  expect(result.findings.slice(0, 2)).toEqual(['comment', 'local comment'])
  expect(result.findings[2].evidence[0]).toBe(hash(load('A')).toString('hex') + '.png')
  let reached = false
  for (const bad of [
    () => { throw Error(secret + dir) },
    () => [{ title: secret, severity: 'low', status: 'verified', evidence: [] }],
    () => ({}),
  ]) {
    const broken = combineReviewers([member, { version: 'v1', inspect: bad }, {
      version: 'unused', inspect() { reached = true; return [] },
    }])
    await expect(review(graph, broken)).rejects.toThrow(/^Reviewer #2 failed$/)
  }
  expect(reached).toBe(false)
  const unrelated = combineReviewers([{
    version: 'asset', inspect(_packet, { asset }) { asset('unrelated.png'); return [] },
  }])
  const [packet] = packets(graph)
  await expect(unrelated.inspect(packet, { asset: () => { reached = true } })).rejects.toThrow(/#1.*unrelated/)
  expect(reached).toBe(false)
  expect(() => combineReviewers([member, { get version() { throw Error(secret) } }])).toThrow(/^Reviewer #2 failed$/)
})

local('the explicit Qoder adapter redacts failures and cancels active local work in a group', async (dir) => {
  const cli = join(dir, 'private-local-cli')
  const marker = join(dir, 'active')
  await Bun.write(cli, '#!' + process.execPath + '\n' + `
    const arg = (flag) => process.argv[process.argv.indexOf(flag) + 1]
    const attachment = arg('--attachment')
    if (!process.argv.includes('--strict-mcp-config') || !process.argv.includes('--no-session-persistence') ||
        arg('--tools') !== '' || !Bun.file(attachment).size || !arg('-p').includes(${JSON.stringify(secret)}))
      process.exit(2)
    if (arg('-m') === 'failure') {
      console.error(arg('-p'), attachment, process.cwd())
      process.exit(1)
    }
    if (arg('-m') === 'missing') {
      console.log('NO_IMAGE', arg('-p'))
      process.exit(0)
    }
    if (arg('-m') === 'cancel')
      await Bun.write(${JSON.stringify(marker)}, JSON.stringify({ cwd: process.cwd(), pid: process.pid }))
    await Bun.sleep(10000)
  `)
  await chmod(cli, 0o700)
  const evidence = { ...graph, states: [{ ...state('A'), name: secret }] }
  await run(dir, undefined, evidence)
  const latest = join(dir, 'latest')
  const old = await readlink(latest)
  for (const [model, reason] of [
    ['failure', /exited unsuccessfully/], ['missing', /no visual evidence/], ['timeout', /timed out/],
  ]) {
    const reviewer = qoderReviewer({ cli, model, timeout: model === 'timeout' ? 250 : 3000 })
    const error = await run(dir, reviewer, evidence).catch((error) => error)
    expect(error.message).toMatch(reason)
    expect(error.message).not.toContain(secret)
    expect(error.message).not.toContain(dir)
    expect(error.message).not.toContain('state.png')
    expect(error.cause).toBeUndefined()
  }
  const controller = new AbortController()
  let reached = false
  const combined = combineReviewers([
    inline('console.log("[]")'),
    qoderReviewer({ cli, model: 'cancel', timeout: 5000 }),
    { version: 'last', inspect() { reached = true; return [] } },
  ])
  const pending = run(dir, combined, evidence, { signal: controller.signal }).catch((error) => error)
  for (let i = 0; i < 200 && !Bun.file(marker).size; i++) await Bun.sleep(10)
  controller.abort(Error(secret))
  expect((await pending).message).toBe('Reviewer #2 cancelled')
  const { cwd, pid } = await Bun.file(marker).json()
  expect(() => process.kill(pid, 0)).toThrow()
  await expect(lstat(cwd)).rejects.toThrow(/ENOENT/)
  expect(reached).toBe(false)
  expect(await readlink(latest)).toBe(old)
})
