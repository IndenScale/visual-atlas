import { z } from 'zod'
import { fingerprint } from './contract.js'
import { summarize } from './performance.js'

export const id = z.string().max(256).regex(/\S/)
export const digestID = z.string().regex(/^[0-9a-f]{64}$/)
export const mediaRef = z.string().regex(/^[0-9a-f]{64}\.(png|mp4|webm)$/)
export const positive = z.int().positive()
export const target = z.union([
  z.strictObject({ state: id }),
  z.strictObject({ from: id, action: id }),
  z.strictObject({ journey: id, step: positive }),
])
export const policyTarget = z.union([target, z.strictObject({ journey: id }), z.strictObject({ group: id })])
const dimension = z.enum(['role','profile','dataCondition','serviceCondition','width','height',
  'pixelRatio','theme','touch','locale','timezoneId','reducedMotion','businessId','appTheme','action'])
const member = z.union(target.options.map(t => t.extend({ measurement: id.optional() })))
export const groupSpec = z.strictObject({
  id, task: id, fixed: z.array(dimension).default([]), varying: z.array(dimension).default([]),
  members: z.array(member).min(2).max(64),
})
export const framePage = 8
export const keyOf = ({ state, from, action, journey, step, group }) =>
  state !== undefined ? ['point', state] : from !== undefined ? ['edge', from, action] :
    group !== undefined ? ['group', group] : step !== undefined ? ['step', journey, step] : ['journey', journey]

// Project each execution just once. In particular no state contains its
// neighbours' images, a journey, or a copy of an entire recording timeline.
export function project(packet) {
  const rows = new Map(), media = new Map()
  const observations = new Map(packet.observations.map(o => [o.id, o]))
  const scenarios = new Map(packet.scenarios.map(s => [s.id, s]))
  const receipts = new Map(packet.revalidations.map(r => [r.observationId, r]))
  function put(key, row) { rows.set(JSON.stringify(key), row) }
  function add(key, source) {
    const { previewFrames, ...record } = source
    const { observationId, scenarioId, fidelity } = record
    const sample = observations.get(observationId)
    for (const ref of sample.media) media.set(ref, [ref, fidelity.pixelWidth, fidelity.pixelHeight])
    const refs = [record.image, record.before, record.after, record.clip].filter(Boolean)
    put(key, {
      kind: sample.kind, record,
      ...(sample.kind === 'step' && { journey: sample.journeyId, step: sample.step }),
      observation: { ...sample, media: [...new Set(refs)] },
      scenario: scenarios.get(scenarioId),
      ...(receipts.has(observationId) && { revalidation: receipts.get(observationId) }),
    })
    for (let offset = 0; offset < (previewFrames?.length ?? 0); offset += framePage) {
      put(['frames', observationId, offset], {
        observationId, offset, count: previewFrames.length, frames: previewFrames.slice(offset, offset + framePage),
      })
    }
  }
  for (const state of packet.states) add(['point', state.id], state)
  for (const edge of packet.edges) add(['edge', edge.from, edge.action], edge)
  for (const { id, entry, steps, scenarioId, executionId, verified } of packet.journeys) {
    put(['journey', id], { kind: 'journey', id, entry, scenarioId, executionId, verified, stepCount: steps.length })
    steps.forEach((step, i) => add(['step', id, i + 1], step))
  }
  return { rows, media: [...media.values()] }
}

export const reading = z.strictObject({
  id, n: z.int().nonnegative(), readyMedianMs: z.number().nonnegative().nullable(),
  comparable: z.boolean(), conditions: digestID, batchId: z.uuid(),
  sampledAt: z.iso.datetime(), unit: z.literal('ms'), source: z.literal('measured'),
})

// Keep raw samples, processor details and declared workload out of the graph.
// A timing target has to designate the very same isolated action or journey.
function timing(report, member, slice) {
  if (!member.measurement) return
  const result = report?.results.find(r => r.target.id === member.measurement)
  if (!result) return
  const { target, viewport } = result
  if (viewport.scenarioId !== slice.record.scenarioId ||
      !(member.state ? target.state === member.state : member.journey ? target.journey === member.journey
        : target.from === member.from && target.action === member.action))
    throw Error('Measurement does not identify this comparison member')
  const summary = summarize(report, result)
  const stats = member.step ? summary.steps[member.step - 1].readyMs : summary.readyMs
  return { id: target.id, n: stats.n, readyMedianMs: stats.median ?? null,
    unit: 'ms', batchId: report.batchId, source: 'measured', sampledAt: result.samples[report.warmup].at,
    comparable: !summary.reasons.length && stats.n >= 5 && stats.q3 - stats.q1 <= stats.median * .3,
    conditions: fingerprint([target.workload, target.readyDefinition, viewport, result.definition, member.step,
      report.mode, report.collector, report.repeats, report.warmup, report.server, report.cacheState]) }
}

function coordinate(slice, field) {
  const { record, scenario } = slice
  if (field === 'businessId') return record.businessId ?? record.observedTo
  if (field === 'appTheme') return record.observedAppTheme ?? record.afterAppTheme
  if (field === 'action') return record.action
  return scenario.declared[field]
}

// A group is a join over recorded targets, never a new path in the graph.
// Missing members and fixed-condition mismatches remain explicit.
export function compareMembers(spec, slices, timings) {
  const axes = [...spec.fixed, ...spec.varying]
  if (new Set(axes).size !== axes.length ||
      new Set(spec.members.map(m => JSON.stringify(keyOf(m)))).size !== spec.members.length)
    throw Error('Duplicate comparison condition or member')
  const members = spec.members.map((target, i) => {
    const slice = slices[i]
    if (timings[i] && (!slice || timings[i].id !== target.measurement ||
        (timings[i].readyMedianMs !== null) !== !!timings[i].n ||
        (timings[i].comparable && timings[i].n < 5))) throw Error('Invalid comparison measurement')
    if (!slice) return { target, status: 'missing' }
    const values = Object.fromEntries(axes.map(key => [key, coordinate(slice, key) ?? null]))
    return { target, status: slice.record.verified ? 'observed' : 'unresolved',
      values, slice, ...(timings[i] && { measurement: timings[i] }) }
  })
  const mismatches = spec.fixed.filter(key => members.some(m => m.values?.[key] == null ||
    m.values[key] !== members[0].values?.[key]))
  const missing = members.filter(m => m.status !== 'observed').map(m => m.target)
  const comparable = !missing.length && !mismatches.length && members.every(({measurement}) =>
    measurement?.comparable && measurement.conditions === timings[0]?.conditions)
  return {
    kind: 'group', id: spec.id, task: spec.task, fixed: spec.fixed, varying: spec.varying,
    members, missing, mismatches,
    timing: { grade: comparable ? 'comparable' : !spec.members.some(m => m.measurement) ? 'unconfigured' : 'incomparable',
      ...(comparable && { deltaMs: timings.map(t => t.readyMedianMs - timings[0].readyMedianMs) }) },
  }
}

export function addGroups(rows, groups, report) {
  for (const spec of z.array(groupSpec).parse(groups ?? [])) {
    const key = JSON.stringify(['group', spec.id])
    if (rows.has(key)) throw Error('Duplicate comparison group')
    const slices = spec.members.map(m => rows.get(JSON.stringify(keyOf(m))))
    const timings = spec.members.map((m,i) => slices[i] ? timing(report, m, slices[i]) ?? null : null)
    compareMembers(spec, slices, timings)
    rows.set(key, { spec, timings })
  }
}

export async function sliceFor(target, get) {
  const row = await get(keyOf(target))
  if (target.group !== undefined && row) {
    const { spec, timings } = row
    const members = []
    for (const m of spec.members) members.push(await get(keyOf(m)))
    return compareMembers(spec, members, timings)
  }
  if (row?.kind === 'journey') {
    const steps = []
    for (let i = 1; i <= row.stepCount; i++) {
      const step = await get(['step', row.id, i])
      if (step?.observation.executionId !== row.executionId) throw Error('Invalid continuous execution')
      steps.push(step)
    }
    return { ...row, steps }
  }
  return row
}
