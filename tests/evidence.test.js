import { test, expect } from 'bun:test'
import { rejects } from 'node:assert/strict'
import { mkdtemp, readlink, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import { captureArchive } from '../src/archive.js'
import { readExperience, verifyExperience } from '../src/verify.js'
import { digest, fingerprint } from '../src/contract.js'
import { review } from '../src/graph.js'
import { qoderDescription } from '../src/qoder.js'
import { queryPacket } from '../src/query.js'
import { reviewPacket } from '../src/experience.js'
import { compare } from '../src/compare.js'

function png(value) {
  const data = Buffer.alloc(16 * 16 * 4)
  for (let i = 0; i < 256; i++) data.set([i, value, 255 - i, 255], i * 4)
  return PNG.sync.write({ width: 16, height: 16, data })
}
const samples = [61, 62, 63].map(png)
const conditions = {
  width: 16, height: 16, pixelRatio: 1, theme: 'light', touch: false,
  locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: false,
}
function clip() {
  const result = Bun.spawnSync([
    'ffmpeg', '-nostdin', '-v', 'error', '-f', 'image2pipe', '-framerate', '10',
    '-vcodec', 'png', '-i', 'pipe:0', '-an', '-c:v', 'libx264rgb', '-crf', '0',
    '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1',
  ], { stdin: Buffer.concat(samples) })
  if (result.exitCode) throw Error(result.stderr.toString())
  return result.stdout
}

const requirements = {
  states: ['C', 'alone'],
  edges: [{ from: 'B', action: 'save', to: 'C' }],
  journeys: ['finish'],
  reachable: ['C'],
}

async function build(root, overrides = {}, video = false) {
  const arrivals = [[], ['next'], ['next', 'save']].map((path, i) => {
    const state = ['A', 'B', 'C'][i]
    const digests = { actions: fingerprint([['next'], ['save'], ['back']][i]) }
    return { id: fingerprint(['A', path]), entry: 'A', state, businessId: state,
      path, status: i ? 'new' : 'entry', digests, signature: fingerprint(digests) }
  })
  const signature = id => arrivals.find(a => a.state === id)?.signature
  const archive = await captureArchive({
    root,
    scenarios: ['A', 'B', 'C', 'alone'].map((id) => ({
      id, width: 16, height: 16, entry: id === 'A', signature: signature(id),
      ...(id === 'C' ? { discovered: true, discoveryEntry: 'A' } : { route: '/?private' }),
    })),
    transitions: [
      { from: 'A', action: 'next', label: 'Next', to: 'B', safe: true, motion: video },
      { from: 'B', action: 'save', label: 'Save', to: 'C', safe: true, discovered: true, discoveryEntry: 'A',
        input: { type: 'click', selector: '#private' } },
    ],
    journeys: [{ id: 'finish', entry: 'A', actions: ['next', 'save'] }],
    requirements,
    explorationSummary: {
      mode: 'hybrid', limits: { maxDepth: 2, maxStates: 10, maxActions: 4, replays: 2 },
      complete: false, states: 3, edges: 2, probes: 6, arrivals, conflicts: [], comparisons: 0,
    },
    skipped: [
      { from: 'B', action: 'private', reason: 'not-allowed' },
      { from: 'C', action: 'back', reason: 'depth-limit' },
    ],
    environment: { browser: 'test', private: 'private', locale: 'zh-CN', devicePixelRatio: 1 },
    revision: 'local',
    method: 'chrome-headless-shell',
    ...overrides,
  })
  let serial = 0
  const frame = (observed, extra = {}) => archive.frame({
    injected: conditions, measured: conditions,
    observedSignature: signature(observed),
    observed, bytes: png(++serial), meta: { width: 16, height: 16, devicePixelRatio: 1, theme: 'light' },
    ...extra,
  })
  try {
    for (const job of archive.jobs) {
      if (!job.steps && !job.edge) await frame(job.scenario.id)
      else for (const e of job.steps ?? [job.edge]) {
        await frame(e.from)
        await frame(e.to, {
          ...(e.input ? { actionSource: 'browser', inputType: 'click' } : { actionSource: 'adapter' }),
          ...(e.motion ? {
            clip: clip(), durationMs: 300, actionAtMs: 50, frameCount: 3,
            previewFrames: samples.map((bytes, i) => ({ bytes, atMs: i * 100 })),
          } : {}),
        })
      }
    }
    return await archive.finish()
  } finally {
    await archive.dispose()
  }
}

function archiveTest(name, run) {
  test(name, async () => {
    const root = await mkdtemp(join(tmpdir(), 'atlas-evidence-'))
    try {
      await run(root, join(root, 'latest'))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30000)
}

archiveTest('coverage distinguishes graph reachability, verified journeys and skipped actions', async (root, path) => {
  const result = await build(root)
  expect(result.coverage).toMatchObject({
    requirements, requirementsMet: true, computed: ['B', 'C'], unreachable: ['alone'], verifiedJourneyIds: ['finish'],
  })
  const packet = await readExperience(root)
  expect(packet.schemaVersion).toBe(2)
  expect(packet.entries).toEqual(['A'])
  expect(packet.exploration.complete).toBe(false)
  expect(packet.skipped).toEqual([
    { from: 'B', reason: 'not-allowed' },
    { from: 'C', action: 'back', reason: 'depth-limit' },
  ])
  expect(JSON.stringify(packet)).not.toMatch(/private|selector|captureKey|reusedEdges|evidenceHash/)
  expect(packet.states[2]).toMatchObject({ discovered: true, discoveryEntry: 'A' })
  const before = await readlink(path)
  for (const [key, requirement] of [
    ['missingStates', { states: ['absent'] }],
    ['missingEdges', { edges: [{ from: 'A', action: 'next', to: 'C' }] }],
    ['missingJourneys', { journeys: ['absent'] }],
    ['missingReachable', { reachable: ['alone'] }],
  ]) {
    await rejects(build(root, { requirements: requirement }), new RegExp(key))
    expect(await readlink(path)).toBe(before)
  }
  await rejects(build(root, { journeys: [] }), /missingJourneys/)
  for (const invalid of [{ edges: [{}] }, { reachable: 'C' }, { states: [null] }, { bogus: [] }])
    await rejects(build(root, { requirements: invalid }))
})

archiveTest('queries use the public packet only and never load application code or launch a browser', async (root, path) => {
  await build(root)
  await rm(join(path, 'manifest.json'))
  const cli = (...args) => {
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, '../scripts/cli.js'), ...args], {
      cwd: root,
      env: { ...process.env, PWDEBUG: '1', PLAYWRIGHT_BROWSERS_PATH: join(root, 'no-engine') },
    })
    return {
      code: result.exitCode,
      json: JSON.parse((result.exitCode ? result.stderr : result.stdout).toString()),
    }
  }
  expect(cli('summary', '--root', root).json).toMatchObject({ states: 4, edges: 2, journeys: 1 })
  expect(cli('states', '--root=' + path).json).toHaveLength(4)
  expect(cli('--root', join(path, 'experience.json'), 'inspect', 'B').json.journeys).toHaveLength(1)
  expect(cli('neighbors', 'B', '--root', path).json.outgoing[0].to).toBe('C')
  expect(cli('journey', 'finish', '--root', root).json.steps).toHaveLength(2)
  expect(cli('path', 'A', 'C', '--root', root).json).toMatchObject({
    kind: 'computed', reachable: true, actions: ['next', 'save'], matchingJourneyIds: ['finish'],
  })
  expect(cli('path', 'B', 'C', '--root', root).json).toMatchObject({ fromIsEntry: false, matchingJourneyIds: [] })
  expect(cli('path', 'A', 'alone', '--root', root).json.reachable).toBe(false)
  expect(cli('coverage', '--json', '--root', root).json.unreachable).toEqual(['alone'])
  expect(cli('verify', '--root', root).json.valid).toBe(true)
  expect(cli('inspect', 'absent', '--root', root).code).toBe(1)
  expect(cli('path', 'A', '--root', root).code).toBe(2)
  expect(cli('coverage', '--unknown').code).toBe(2)
})

archiveTest('packet checks reject altered observations, paths, coverage and unsafe file references', async (root, path) => {
  await build(root)
  const file = join(path, 'experience.json')
  const original = await readExperience(file)
  for (const tamper of [
    (p) => { p.schemaVersion = 3 },
    (p) => { p.states[1].observedId = 'A' },
    (p) => { p.states[2].path = [] },
    (p) => { p.states[1].fidelity.pixelWidth = 8 },
    (p) => { p.edges[0].selector = 'private' },
    (p) => { p.edges.push(p.edges[0]) },
    (p) => { p.journeys[0].steps[1].actionSource = 'adapter' },
    (p) => { p.journeys[0].steps[1].after = '../outside.png' },
    (p) => { p.coverage.unreachable = [] },
    (p) => { p.skipped[0].action = 'private' },
    (p) => { p.exploration.complete = true },
    (p) => { p.entries.push('alone') },
  ]) {
    const copy = structuredClone(original)
    tamper(copy)
    await Bun.write(file, JSON.stringify(copy))
    await rejects(verifyExperience(root))
  }
  await Bun.write(file, JSON.stringify(original))
  expect((await verifyExperience(root)).assets).toBe(12)
  const image = join(path, original.states[0].image)
  await Bun.write(image, 'corrupt')
  await rejects(verifyExperience(root), /digest/)
  const invalid = Buffer.from('not a png')
  const name = digest(invalid) + '.png'
  await Bun.write(join(path, name), invalid)
  original.states[0].image = name
  await Bun.write(file, JSON.stringify(original))
  await rejects(verifyExperience(root), /PNG/)
})

archiveTest('packet and media symlinks cannot redirect the local evidence reader', async (root, path) => {
  await build(root)
  const packet = await readExperience(root)
  const file = join(path, 'experience.json')
  const image = join(path, packet.states[0].image)
  const other = join(root, 'elsewhere')
  await Bun.write(other, Bun.file(image))
  await rm(image)
  await symlink(other, image)
  await rejects(verifyExperience(root), /regular file/)
  await Bun.write(other, Bun.file(file))
  await rm(file)
  await symlink(other, file)
  await rejects(readExperience(root), /regular file/)
  await rm(path)
  await symlink('..', path)
  await rejects(readExperience(root), /generation/)
})

archiveTest('motion verification covers the original video, raw frames, action time and cache dependencies', async (root, path) => {
  await build(root, {}, true)
  let packet = await readExperience(root)
  expect((await verifyExperience(root)).valid).toBe(true)
  const edge = packet.edges[0]
  expect(edge.actionAtMs).toBe(50)
  expect(edge.previewFrames.map((frame) => frame.atMs)).toEqual([0, 100, 200])
  expect((await build(root, {}, true)).reusedJourneys).toBe(1)
  packet = await readExperience(root)
  const file = join(path, 'experience.json')
  for (const mutate of [
    (step) => { step.actionAtMs = 250 },
    (step) => { step.previewFrames[0].atMs = 1 },
    (step) => { step.previewFrames[1].atMs = 220 },
    (step) => { step.previewFrames.pop() },
    (step) => { step.previewFrames[1].src = step.previewFrames[0].src },
  ]) {
    const copy = structuredClone(packet)
    mutate(copy.journeys[0].steps[0])
    await Bun.write(file, JSON.stringify(copy))
    await rejects(verifyExperience(root))
  }
  await Bun.write(file, JSON.stringify(packet))
  await Bun.write(join(path, edge.previewFrames[1].src), 'corrupt')
  await rejects(verifyExperience(root), /digest/)
  expect(await build(root, {}, true)).toMatchObject({ reusedStates: 4, reusedEdges: 1, reusedJourneys: 0 })
  expect((await verifyExperience(root)).valid).toBe(true)
})

archiveTest('structured findings are bound to one state, isolated edge or continuous step', async (root, path) => {
  const edge = { from: 'B', action: 'save', to: 'C' }
  const journey = { id: 'finish', step: 2 }
  const issue = { severity: 'high', title: 'Missing confirmation', status: 'verified' }
  const reviewer = {
    version: 'findings-1',
    inspect({ state, edges, journeys }) {
      if (state.id !== 'B') return []
      return [
        'Comment',
        { severity: 'info', title: 'Color contrast requires inspection' },
        { ...issue, state: 'B', evidence: [state.image], confidence: .8 },
        { ...issue, edge, evidence: [edges[1].before, edges[1].after] },
        {
          ...issue, journey, state: 'C', evidence: [journeys[0].steps[1].after],
          reproduce: ['Next', 'Save'], detail: 'No success message', acceptance: 'Show the saved state',
        },
      ]
    },
  }
  await build(root, { reviewer })
  const manifest = () => Bun.file(join(path, 'manifest.json')).json()
  const result = (await manifest()).reviews[1]
  expect(result.findings[1].status).toBe('unverified')
  expect(result.findings[4]).toMatchObject({ journey, state: 'C', status: 'verified' })
  await build(root, { reviewer })
  expect((await manifest()).reviews[1].cached).toBe(true)
  const packet = await readExperience(root)
  expect(JSON.stringify(packet)).not.toContain(issue.title)
  const current = packet.states[1].image
  const isolated = packet.edges[1].after
  const continuous = packet.journeys[0].steps[1].after
  const audit = (item) => review(packet, {
    version: 'check',
    inspect: ({ state }) => state.id === 'B' ? [item] : [],
  })
  for (const invalid of [
    issue,
    { ...issue, evidence: ['../outside.png'] },
    { ...issue, severity: 'unknown', evidence: [current] },
    { ...issue, confidence: 2, evidence: [current] },
    { ...issue, state: 'alone', evidence: [packet.states[3].image] },
    { ...issue, edge, evidence: [current] },
    { ...issue, edge, evidence: [continuous] },
    { ...issue, journey, evidence: [isolated] },
    { ...issue, journey: { ...journey, step: 0 }, evidence: [continuous] },
    { ...issue, journey, state: 'A', evidence: [continuous] },
    { ...issue, journey, edge: { from: 'A', action: 'next', to: 'B' }, evidence: [continuous] },
    { ...issue, status: 'unverified', evidence: ['invented.png'] },
  ]) await rejects(audit(invalid))
  await rejects(review(packet, {
    version: 'check',
    inspect({ state }, { asset }) {
      if (state.id === 'B') asset(packet.states[3].image)
      return []
    },
  }, new Map(), { asset: (ref) => ref }), /outside the current review packet/)
  const calls = []
  const test = { version: 'cached', inspect: ({ state }) => { calls.push(state.id); return [] } }
  const { used } = await review(packet, test)
  used.set([...used.keys()][1], [{ ...issue, journey, evidence: [isolated] }])
  calls.length = 0
  await review(packet, test, used)
  expect(calls).toEqual(['B'])
})

archiveTest('reviewers can cite a sampled frame while single-image integrations see only the edge description', async (root) => {
  await build(root, {}, true)
  const packet = await readExperience(root)
  const result = await review(packet, {
    version: 'frames',
    inspect({ state, edges, journeys }) {
      if (state.id !== 'A') return []
      const summary = qoderDescription({ state, edges, journeys })
      expect(summary.edges).toEqual([{ from: 'A', action: 'next', label: 'Next', to: 'B' }])
      expect(JSON.stringify(summary)).not.toMatch(/png|mp4|clip|journey|previewFrames|actionAtMs/)
      return [{
        title: 'Inspect the first frame', severity: 'low', status: 'verified',
        journey: { id: 'finish', step: 1 }, evidence: [journeys[0].steps[0].previewFrames[0].src],
      }]
    },
  })
  expect(result.results[0].findings[0].evidence).toEqual([digest(samples[0]) + '.png'])
})

archiveTest('v1 stays read-only without inferred observations or new verification claims', async root => {
  const image = digest(samples[0]) + '.png'
  const packet = {
    schemaVersion: 1, environment: {}, entries: [], exploration: { mode: 'declared' },
    skipped: [], limitations: ['declared-scope', 'no-declared-entry', 'unverified-states'],
    states: [{ id: 'orders', image, entry: false, verified: false, pathEntry: null, path: null,
      reachability: 'unknown', fidelity: {} }],
    edges: [], journeys: [],
    coverage: {
      requirements: { states: [], edges: [], journeys: [], reachable: [] }, requirementsMet: true,
      missingStates: [], missingEdges: [], missingJourneys: [], missingReachable: [],
      computed: [], unreachable: [], unknown: ['orders'], unverifiedStates: ['orders'],
      unverifiedEdges: [], verifiedJourneyIds: [],
    },
  }
  const file = join(root, 'experience.json')
  const bytes = JSON.stringify(packet)
  await Bun.write(file, bytes)
  await Bun.write(join(root, image), samples[0])
  expect(await readExperience(root)).toEqual(packet)
  expect((await verifyExperience(root)).schemaVersion).toBe(1)
  expect(queryPacket(packet, 'inspect', ['orders']).observations).toBeUndefined()
  expect(await Bun.file(file).text()).toBe(bytes)
  for (const change of [{ schemaVersion: undefined }, { schemaVersion: 0 }, { schemaVersion: '1' },
    { schemaVersion: 2 }, { observations: [] }]) {
    await Bun.write(file, JSON.stringify({ ...packet, ...change }))
    await rejects(readExperience(root))
  }
})

archiveTest('permissions and sessions stay distinct even when every frame has the same bytes', async root => {
  const scenarios = ['member', 'admin'].map(role => ({
    id: role + '-orders', role, route: '/orders', width: 16, height: 16, entry: true,
  }))
  const archive = await captureArchive({
    root, scenarios, revision: 'orders', method: 'chrome-headless-shell',
    environment: { browser: 'test', devicePixelRatio: 1 },
  })
  try {
    for (const { scenario } of archive.jobs) await archive.frame({
      observed: scenario.id, bytes: samples[0], injected: conditions, measured: conditions,
      meta: { width: 16, height: 16, devicePixelRatio: 1, theme: 'light' },
    })
    await archive.finish()
    const packet = await readExperience(root)
    const [member, admin] = packet.states
    expect(member.image).toBe(admin.image)
    expect(member.scenarioId).not.toBe(admin.scenarioId)
    expect(member.observationId).not.toBe(admin.observationId)
    expect(packet.scenarios.map(s => s.declared.role)).toEqual(['member', 'admin'])
    expect((await verifyExperience(root)).assets).toBe(1)
    const view = queryPacket(packet, 'inspect', [member.id])
    expect(view.scenarios).toHaveLength(1)
    expect(view.observations.map(o => o.stateId)).toEqual([member.id])
    expect(reviewPacket(view)).toEqual(view)
  } finally {
    await archive.dispose()
  }
})

archiveTest('v2 binds isolated edges and continuous steps to original executions and the current batch', async (root, path) => {
  const fresh = await build(root)
  const first = await readExperience(root)
  expect(fresh.batchId).toBe(first.batchId)
  expect(await readlink(path)).toBe('run-' + first.batchId)
  expect(first.revalidations).toEqual([])
  const [journey] = first.journeys
  const indexed = new Map(first.observations.map(o => [o.id, o]))
  expect(indexed.size).toBe(8)
  for (const [i, step] of journey.steps.entries()) {
    const edge = first.edges[i]
    expect(step.transitionId).toBe(edge.transitionId)
    expect(step.observationId).not.toBe(edge.observationId)
    expect(indexed.get(step.observationId)).toMatchObject({
      kind: 'step', journeyId: 'finish', step: i + 1, executionId: journey.executionId,
      batchId: first.batchId, media: [step.before, step.after],
    })
    expect(indexed.get(edge.observationId).executionId).not.toBe(journey.executionId)
  }
  const view = queryPacket(first, 'journey', ['finish'])
  expect(view.observations.map(o => o.id)).toEqual(journey.steps.map(s => s.observationId))
  expect(view.media).toHaveLength(4)
  const reviewView = queryPacket(first, 'inspect', ['B'])
  expect(reviewPacket(reviewView)).toEqual(reviewView)
  reviewView.journeys[0].steps[0] = reviewView.edges[0]
  expect(() => reviewPacket(reviewView)).toThrow('observation')
  const file = join(path, 'experience.json')
  const diff = await compare(file, join(path, 'manifest.json'), join(root, 'comparison'))
  expect(diff.every(s => s.status === 'unchanged')).toBe(true)
  const next = await build(root, { refresh: ['alone'] })
  const current = await readExperience(root)
  expect(current.batchId).toBe(next.batchId)
  expect(current.batchId).not.toBe(first.batchId)
  expect(current.observations.filter(o => o.batchId === current.batchId).map(o => o.stateId)).toEqual(['alone'])
  expect(current.revalidations).toHaveLength(7)
  expect(current.observations.filter(o => o.batchId !== current.batchId).every(o =>
    JSON.stringify(indexed.get(o.id)) === JSON.stringify(o) &&
    current.revalidations.some(r => r.observationId === o.id && r.batchId === current.batchId))).toBe(true)
  expect((await verifyExperience(root)).observations).toBe(8)
  for (const tamper of [
    p => { p.journeys[0].steps[0] = p.edges[0] },
    p => { p.journeys[0].steps[1].after = p.edges[1].after },
    p => { p.journeys[0].executionId = p.observations[0].executionId },
    p => { p.observations.at(-1).step = 1 },
    p => { p.states[0].observationId = p.states[1].observationId },
    p => { p.states[0].scenarioId = '0'.repeat(64) },
    p => { p.scenarios[0].declared.role = 'changed' },
    p => { p.observations[0].batchId = p.batchId },
    p => { p.observations[0].media = [p.states[1].image] },
    p => { p.revalidations[0].batchId = first.batchId },
    p => { p.revalidations.pop() },
    p => { p.revalidations.push({ batchId: p.batchId, observationId: p.states[3].observationId }) },
    p => { p.observations.pop() },
    p => { p.observations.push(first.observations[3]) },
    p => { p.media.pop() },
    p => { p.media[0].sha256 = '0'.repeat(64) },
    p => { p.media.push(p.media[0]) },
    p => { p.edges[0].transitionId = p.edges[1].transitionId },
    p => { p.schemaVersion = 1 },
    p => { p.batchId = first.batchId },
    p => { Object.assign(p, first) },
  ]) {
    const copy = structuredClone(current)
    tamper(copy)
    await Bun.write(file, JSON.stringify(copy))
    await rejects(readExperience(root))
  }
})
