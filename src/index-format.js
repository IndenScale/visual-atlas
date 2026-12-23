import { z } from 'zod'
import { digest } from './contract.js'
import { checkRecord } from './evidence-files.js'
import { digestID, id, mediaRef, positive, groupSpec, framePage, reading, keyOf } from './slices.js'

export const MiB = 1024 * 1024
export const limit = { index: 16 * MiB, records: 512 * MiB, packet: 256 * MiB, result: 2 * MiB, asset: 128 * MiB }
export const indexFiles = ['index.json', 'records.json']
const uuid = z.uuid()
const count = z.int().nonnegative()
const address = z.union([
  z.tuple([z.literal('point'), id]), z.tuple([z.literal('edge'), id, id]),
  z.tuple([z.literal('journey'), id]), z.tuple([z.literal('step'), id, positive]),
  z.tuple([z.literal('group'), id]), z.tuple([z.literal('frames'), digestID, count]),
])
const format = z.strictObject({
  version: z.literal(1), batchId: uuid, packetHash: digestID, packetBytes: positive,
  mediaStart: positive, recordsHash: digestID, recordsBytes: positive.max(limit.records),
  media: z.array(z.tuple([mediaRef, positive.max(131072), positive.max(131072)])),
  slots: z.array(z.strictObject({
    key: address, start: positive, length: positive, hash: digestID,
    scenarioId: digestID.optional(), observationId: digestID.optional(), fresh: z.boolean().optional(),
  })),
})
export const groupRow = z.strictObject({ spec: groupSpec, timings: z.array(reading.nullable()).max(64) })
const journal = z.strictObject({
  kind: z.literal('journey'), id, entry: id, scenarioId: digestID, executionId: uuid,
  verified: z.literal(true), stepCount: positive,
})
const timeline = z.strictObject({
  observationId: digestID, offset: count, count: positive,
  frames: z.array(z.strictObject({ src: mediaRef, atMs: count })).min(1).max(framePage),
})
const evidence = z.strictObject({
  kind: z.enum(['state','edge','step']), record: z.unknown(), observation: z.unknown(),
  scenario: z.unknown(), revalidation: z.unknown().optional(), step: positive.optional(), journey: id.optional(),
})

export function assertIntact(ok) {
  if (!ok) throw Error('Inconsistent evidence index')
}

export function parseIndex(bytes) {
  const index = format.parse(JSON.parse(bytes))
  checkRecord(index.batchId, 'uuid')
  const lookup = new Map(), media = new Map(), observations = new Map()
  let start = 1
  for (const slot of index.slots) {
    const key = JSON.stringify(slot.key)
    assertIntact(!lookup.has(key) && slot.start === start)
    lookup.set(key, slot)
    if (slot.observationId) {
      assertIntact(!observations.has(slot.observationId))
      observations.set(slot.observationId, slot.key)
    }
    start += slot.length + 1
  }
  assertIntact(start === index.recordsBytes)
  let offset = index.mediaStart
  for (const [ref, width, height] of index.media) {
    assertIntact(!media.has(ref) && width * height <= 64e6)
    media.set(ref, { width, height, offset })
    offset += Buffer.byteLength(JSON.stringify({ref, sha256: ref.slice(0,64)})) + 1
  }
  return { index, lookup, media, observations }
}

export function parseRow(bytes, slot, { index, media }) {
  assertIntact(digest(bytes) === slot.hash)
  const row = JSON.parse(bytes)
  const [kind, a, b] = slot.key
  if (kind === 'journey') {
    journal.parse(row)
    assertIntact(row.id === a && row.scenarioId === slot.scenarioId)
  } else if (kind === 'frames') {
    timeline.parse(row)
    assertIntact(row.observationId === a && row.offset === b && row.frames.length === Math.min(framePage, row.count - b))
    for (const frame of row.frames) assertIntact(media.has(frame.src) && frame.src.endsWith('.png'))
  } else if (kind === 'group') {
    groupRow.parse(row)
    assertIntact(row.spec.id === a && row.spec.members.length === row.timings.length &&
      row.timings.every(t => t === null || t.batchId === index.batchId))
  } else {
    evidence.parse(row)
    const { record, scenario, observation, revalidation } = row
    checkRecord(record, kind === 'point' ? 'stateV2' : 'edgeV2')
    checkRecord(scenario, 'scenario')
    checkRecord(observation, 'observation')
    if (revalidation) {
      checkRecord(revalidation, 'revalidation')
      assertIntact(revalidation.batchId === index.batchId && revalidation.observationId === observation.id)
    }
    assertIntact((index.batchId === observation.batchId) === !revalidation && slot.fresh === !revalidation &&
      slot.scenarioId === scenario.id && record.scenarioId === scenario.id && observation.scenarioId === scenario.id &&
      slot.observationId === record.observationId && record.observationId === observation.id &&
      observation.kind === row.kind && row.kind === (kind === 'point' ? 'state' : kind) &&
      observation.stateId === record.id && observation.transitionId === record.transitionId &&
      observation.journeyId === row.journey && observation.step === row.step)
    const target = kind === 'point' ? { state: record.id } : kind === 'step' ? row : record
    assertIntact(JSON.stringify(keyOf(target)) === JSON.stringify(slot.key))
    const refs = [...new Set([record.image, record.before, record.after, record.clip].filter(Boolean))]
    assertIntact(JSON.stringify(observation.media) === JSON.stringify(refs) && refs.every(ref => media.has(ref)))
  }
  return row
}
