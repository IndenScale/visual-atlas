import { lstat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { digest } from './contract.js'
import { locate, regularFile, readRange } from './evidence-files.js'
import { assertIntact, indexFiles, limit, parseIndex, parseRow } from './index-format.js'
import { deriveClip, derivePreview, loadMedia } from './read-media.js'
import { readError, readQueue } from './read-queue.js'
import { framePage, sliceFor } from './slices.js'

export const sliceCommands = Object.freeze({
  page: [1,2], scenario: [1,2], point: 1, edge: 2, step: 2, observation: 1, group: 1,
  changes: [0,1], frames: [1,2], strip: [1,2], thumbnail: 1, media: [1,2], clip: 3,
  'verify-group': 1,
})
const pageSize = 32
const chunkSize = 256 * 1024
function catalogue({ index }) {
  const pages = new Map(['states','edges','journeys','steps','groups','observations','scenarios','changes']
    .map(key => [key, []]))
  const types = { point: 'states', edge: 'edges', journey: 'journeys', step: 'steps', group: 'groups' }
  for (const { key, scenarioId, observationId, fresh } of index.slots) {
    const [kind, first, second] = key
    if (kind === 'frames') continue
    const ref = kind === 'step' ? { journey: first, step: second }
      : kind === 'edge' ? { from: first, action: second } : { id: first }
    const item = { kind, ...ref, ...(scenarioId && { scenarioId }), ...(observationId && { observationId, fresh }) }
    pages.get(types[kind]).push(item)
    if (observationId) pages.get('observations').push(item)
    if (fresh) pages.get('changes').push(item)
    if (scenarioId) {
      if (!pages.has(scenarioId)) {
        pages.set(scenarioId, [])
        pages.get('scenarios').push({ id: scenarioId })
      }
      pages.get(scenarioId).push(item)
    }
  }
  return pages
}

// Cursor binds collection, batch, index and offset. It is a position, never
// authority to request a different media name or an arbitrary range.
function position(store, key, cursor, total, size) {
  function token(n) {
    return [store.index.batchId, n, digest(JSON.stringify([store.hash, key, n]))].join('.')
  }
  let offset = 0
  if (cursor !== undefined) {
    if (typeof cursor !== 'string' || cursor.length > 128) throw readError('INVALID')
    const [batch, value] = cursor.split('.')
    if (batch !== store.index.batchId) throw readError('STALE')
    offset = Number(value)
    if (!Number.isSafeInteger(offset) || offset <= 0 || offset >= total ||
        offset % size || token(offset) !== cursor) throw readError('INVALID')
  }
  const next = offset + size
  return { offset, nextCursor: next < total ? token(next) : null }
}

async function resolveSlice(store, command, args, signal) {
  const [a, b, c] = args
  const get = async key => {
    const slot = store.lookup.get(JSON.stringify(key))
    if (!slot) return
    if (slot.length > limit.result) throw readError('LIMIT')
    return parseRow(await readRange(store.dir, 'records.json', slot.start, slot.length, signal), slot, store)
  }
  async function requireRow(key) {
    const row = key && await get(key)
    if (!row) throw readError('UNKNOWN')
    return row
  }
  switch (command) {
    case 'page':
    case 'scenario':
    case 'changes': {
      const type = command === 'changes' ? 'changes' : a
      if ((command === 'scenario') !== /^[0-9a-f]{64}$/.test(type)) throw readError('INVALID')
      const all = store.pages.get(type)
      if (!all) throw readError('UNKNOWN')
      const cursor = command === 'changes' ? a : b
      const { offset, nextCursor } = position(store, ['page',type], cursor, all.length, pageSize)
      return { type, total: all.length, items: structuredClone(all.slice(offset, offset + pageSize)), nextCursor }
    }
    case 'point': return requireRow(['point', a])
    case 'edge': return requireRow(['edge', a, b])
    case 'step': {
      if (!/^[1-9]\d*$/.test(b) || !Number.isSafeInteger(Number(b))) throw readError('INVALID')
      return requireRow(['step', a, Number(b)])
    }
    case 'observation': return requireRow(store.observations.get(a))
    case 'group':
    case 'verify-group': {
      const group = await sliceFor({ group: a }, get)
      if (!group) throw readError('UNKNOWN')
      if (command === 'verify-group') {
        const refs = new Set()
        for (const { slice } of group.members) {
          if (!slice) continue
          for (const ref of slice.observation.media) refs.add(ref)
          const { observationId, frameCount } = slice.record
          for (let i = 0; i < frameCount; i += framePage) {
            const page = await requireRow(['frames',observationId,i])
            assertIntact(page.count === frameCount)
            for (const frame of page.frames) refs.add(frame.src)
          }
        }
        for (const ref of refs) await loadMedia(store, ref, signal)
        return { group: a, missing: group.missing, complete: !group.missing.length, checkedRefs: [...refs] }
      }
      return group
    }
    case 'frames':
    case 'strip': {
      const row = await requireRow(store.observations.get(a))
      const total = row.record.frameCount
      if (!total) throw readError('UNKNOWN')
      const { offset, nextCursor } = position(store, ['frames',a], b, total, framePage)
      const page = await requireRow(['frames',a,offset])
      assertIntact(page.count === total)
      const strip = command === 'strip' && await derivePreview(store, page.frames.map(f => f.src), signal)
      return { ...page, nextCursor, ...(strip && { strip }) }
    }
    case 'thumbnail': return derivePreview(store, [a], signal)
    case 'media': {
      const bytes = await loadMedia(store, a, signal)
      const { offset, nextCursor } = position(store, ['media',a], b, bytes.length, chunkSize)
      const data = bytes.subarray(offset, offset + chunkSize)
      return { ref: a, offset, total: bytes.length, encoding: 'base64', data: data.toString('base64'), nextCursor }
    }
    case 'clip': {
      if (!/^(0|[1-9]\d*)$/.test(b) || !/^[1-9]\d*$/.test(c)) throw readError('INVALID')
      return deriveClip(store, await requireRow(store.observations.get(a)), Number(b), Number(c), signal)
    }
    default: throw readError('INVALID')
  }
}

async function stamp(dir) {
  const names = ['experience.json', ...indexFiles]
  const stats = await Promise.all(names.map(name => lstat(join(dir, name), { bigint: true })))
  assertIntact(stats.every(info => info.isFile()))
  return { identity: stats.map(s => [s.dev,s.ino,s.size,s.ctimeNs,s.mtimeNs].join(':')).join('/'),
    packet: Number(stats[0].size), records: Number(stats[2].size) }
}

async function pin(root) {
  const dir = await locate(root)
  if (!await lstat(join(dir, 'index.json'), { throwIfNoEntry: false })) return
  const initial = await stamp(dir)
  const bytes = await regularFile(dir, 'index.json', limit.index)
  const store = { ...parseIndex(bytes), hash: digest(bytes), dir }
  const { index } = store
  const { batchId } = index
  const end = Buffer.from(',"indexHash":"' + store.hash + '"}')
  assertIntact(initial.records === index.recordsBytes && initial.packet === index.packetBytes - 1 + end.length &&
    (!/^run-[a-f0-9-]{36}$/.test(basename(dir)) || basename(dir) === 'run-' + batchId) &&
    end.equals(await readRange(dir, 'experience.json', initial.packet - end.length, end.length)))
  const queue = readQueue()
  const closed = new AbortController()
  store.pages = catalogue(store)
  let stale = false
  async function current(signal) {
    signal?.throwIfAborted()
    if (closed.signal.aborted || stale) return false
    try {
      if (dir === await locate(root) && initial.identity === (await stamp(dir)).identity) return !stale
    } catch {}
    stale = true
    return false
  }
  if (!await current()) throw readError('STALE')
  function query(command, ids = [], { signal, batch } = {}) {
    const active = signal ? AbortSignal.any([signal, closed.signal]) : closed.signal
    return queue(async () => {
      if (batch !== undefined && batch !== batchId) throw readError('STALE')
      try {
        if (!await current(active)) throw readError('STALE')
        const result = await resolveSlice(store, command, ids, active)
        if (Buffer.byteLength(JSON.stringify(result)) + 64 > limit.result) throw readError('LIMIT')
        active.throwIfAborted()
        if (!await current(active)) throw readError('STALE')
        return { batchId, ...result }
      } catch (error) {
        if (active.aborted) throw readError('CANCELLED')
        if (!await current()) throw readError('STALE')
        if (error.atlasCode) throw error
        if (error.message === 'Evidence exceeds size limit') throw readError('LIMIT')
        throw readError('CORRUPT')
      }
    }, active)
  }
  return { batchId, current, query, close: () => closed.abort(),
    image: (ref, signal, max) => loadMedia(store, ref, signal, max) }
}

export async function indexedSession(root) {
  try { return await pin(root) } catch (error) {
    if (error.atlasCode) throw error
    throw readError(error.message === 'Evidence exceeds size limit' ? 'LIMIT' : 'CORRUPT')
  }
}

export async function openReader(root) {
  const reader = await indexedSession(root)
  if (!reader) throw readError('NO_INDEX')
  const { batchId, query, close } = reader
  return { batchId, query, close }
}
