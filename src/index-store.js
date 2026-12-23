import { runPolicy } from './policy.js'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { digest } from './contract.js'
import { regularFile } from './evidence-files.js'
import { MiB, assertIntact, indexFiles, limit, parseIndex, parseRow } from './index-format.js'
import { project, addGroups, compareMembers, keyOf } from './slices.js'

// records.json remains an ordinary JSON array. Byte ranges (not UTF-16
// positions) address independently hashed records including frame pages.
function encode(packet, rows, media) {
  const slots = [], chunks = [Buffer.from('[')]
  let start = 1
  const comma = Buffer.from(',')
  for (const [key, row] of rows) {
    const bytes = Buffer.from(JSON.stringify(row))
    if (slots.length) chunks.push(comma)
    chunks.push(bytes)
    slots.push({
      key: JSON.parse(key), start, length: bytes.length, hash: digest(bytes),
      ...(row.observation && { scenarioId: row.scenario.id, observationId: row.observation.id, fresh: !row.revalidation }),
      ...(row.kind === 'journey' && { scenarioId: row.scenarioId }),
    })
    start += bytes.length + 1
  }
  const records = Buffer.concat([...chunks, Buffer.from(']')])
  const { indexHash, ...body } = packet
  const raw = JSON.stringify(body)
  const mediaIndex = raw.indexOf(JSON.stringify(packet.media))
  assertIntact(mediaIndex > 0)
  const mediaStart = Buffer.byteLength(raw.slice(0, mediaIndex)) + 1
  const index = Buffer.from(JSON.stringify({
    version: 1, batchId: packet.batchId, packetHash: digest(raw), packetBytes: Buffer.byteLength(raw),
    mediaStart, recordsHash: digest(records), recordsBytes: records.length, slots, media,
  }))
  if (index.length > limit.index || records.length > limit.records || Buffer.byteLength(raw) + 80 > limit.packet)
    throw Error('Evidence index exceeds size limit')
  return { index, records }
}

// Called only for full verification. Rebuild the projection from the checked
// evidence graph. No record can be silently omitted or added by the directory.
export async function verifyIndex(dir, packet, signal) {
  if (!packet.indexHash) return
  const bytes = await regularFile(dir, indexFiles[0], limit.index, signal)
  assertIntact(digest(bytes) === packet.indexHash)
  const checked = parseIndex(bytes)
  const records = await regularFile(dir, indexFiles[1], limit.records, signal)
  assertIntact(digest(records) === checked.index.recordsHash)
  const { rows, media } = project(packet)
  for (const slot of checked.index.slots) {
    if (slot.key[0] !== 'group') continue
    const row = parseRow(records.subarray(slot.start, slot.start + slot.length), slot, checked)
    const members = row.spec.members.map(m => rows.get(JSON.stringify(keyOf(m))))
    compareMembers(row.spec, members, row.timings)
    rows.set(JSON.stringify(slot.key), row)
  }
  const expected = encode(packet, rows, media)
  assertIntact(expected.index.equals(bytes) && expected.records.equals(records))
}

export async function stageIndex({ dir, packet, data, index, groups, policy, performanceReport, signal, cache, latest }) {
  delete data.policyReviews
  if (index !== undefined && typeof index !== 'boolean') throw Error('Expected a boolean index option')
  if (!index && groups === undefined && policy === undefined &&
      (packet.schemaVersion !== 2 || Buffer.byteLength(JSON.stringify(packet)) <= 16 * MiB))
    return { files: [], check() {} }
  if (packet.schemaVersion !== 2) throw Error('Indexing requires v2 capture evidence')
  const { rows, media } = project(packet)
  addGroups(rows, groups, performanceReport)
  if (policy !== undefined) data.policyReviews = await runPolicy({
    dir, latest, rows, policy, signal, cache, batchId: packet.batchId,
  })
  const encoded = encode(packet, rows, media)
  const checked = parseIndex(encoded.index)
  for (const slot of checked.index.slots)
    parseRow(encoded.records.subarray(slot.start, slot.start + slot.length), slot, checked)
  packet.indexHash = data.indexHash = digest(encoded.index)
  await writeFile(join(dir, indexFiles[0]), encoded.index, { flag: 'wx', signal })
  await writeFile(join(dir, indexFiles[1]), encoded.records, { flag: 'wx', signal })
  return {
    files: indexFiles,
    async check() {
      for (const [name, contents] of [[indexFiles[0], encoded.index], [indexFiles[1], encoded.records]])
        assertIntact(contents.equals(await regularFile(dir, name, contents.length, signal)))
    },
  }
}
