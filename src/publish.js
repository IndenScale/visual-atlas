import { encodePerformance, performanceCoverage } from './performance.js'
import { experience, measurements, packets, validateJourneys } from './experience.js'
import { checkedFindings } from './findings.js'
import { evidenceSummary, enforceCoverage } from './evidence.js'
import { mkdir, readdir, readFile, writeFile, rename, rm, readlink, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { review } from './graph.js'
import { reviewerIdentity, reviewSnapshot } from './reviewers-cache.js'
import { inspectPacket } from './verify.js'
import { stageIndex } from './index-store.js'
import { generation, regularFile } from './evidence-files.js'
import { verifiedStage } from './media-cache.js'
import { checkCatalogs } from './priors.js'
const digest = (data) => createHash('sha256').update(data).digest('hex')

export const fileCache = {
  async read(dir) {
    const json = await readFile(join(dir, 'cache.json'), 'utf8').catch((err) => {
      if (err.code === 'ENOENT') return '[]'
      throw err
    })
    let rows
    try {
      rows = JSON.parse(json)
    } catch {
      return new Map()
    }
    const cache = new Map()
    if (!Array.isArray(rows)) return cache
    for (const row of rows) {
      if (!Array.isArray(row) || row.length !== 3) continue
      const [key, findings, hash] = row
      if (digest(JSON.stringify([key, findings])) === hash) cache.set(key, findings)
    }
    return cache
  },
  async write(dir, used) {
    const rows = [...used].map((row) => [...row, digest(JSON.stringify(row))])
    await writeFile(join(dir, 'cache.json'), JSON.stringify(rows), { flag: 'wx' })
  },
}
export async function publish(
  root,
  graph,
  { signal, load, reviewer, performanceReport, pipeline = review, cache = fileCache,
    index, groups, policy, [verifiedStage]: media, [checkCatalogs]: checkSources } = {},
) {
  await mkdir(root, { recursive: true })
  const lock = join(root, '.writing')
  await mkdir(lock)
  const version = 'run-' + (graph.schemaVersion === 2 && /^[a-f0-9-]{36}$/.test(graph.batchId) ? graph.batchId : randomUUID()),
    dir = join(root, version),
    latest = join(root, 'latest'),
    pending = join(root, '.next')
  let created = false, committed = false, linked = false
  try {
    const old = await readlink(latest).catch((e) => {
      if (e.code !== 'ENOENT') throw e
    })
    if (old) await generation(latest)
    const data = structuredClone(graph)
    delete data.title
    data.skipped ??= []
    data.journeys ??= []
    delete data.reviews
    delete data.reviewer
    delete data.reviewFingerprint
    delete data.indexHash
    const ids = new Set(data.states.map((s) => s.id))
    if (
      data.states.some((s) => !s.id || typeof s.id !== 'string') ||
      !ids.size ||
      ids.size !== data.states.length ||
      data.edges.some((e) => !ids.has(e.from) || !ids.has(e.to))
    )
      throw Error('Invalid graph')
    Object.assign(data, measurements(data))
    validateJourneys(data)
    Object.assign(data, evidenceSummary(data))
    enforceCoverage(data.coverage)
    await mkdir(dir)
    created = true
    const files = new Set()
    async function save(ref, ext) {
      if (files.has(ref) && ref.endsWith('.' + ext)) return ref
      if (media) {
        await media.place(dir, ref, ext)
        files.add(ref)
        return ref
      }
      const bytes = load ? await load(ref) : Buffer.from(ref.split(',')[1], 'base64')
      if (!bytes.length) throw Error('Empty asset')
      const file = digest(bytes) + '.' + ext
      if (!files.has(file)) {
        await writeFile(join(dir, file), bytes)
        files.add(file)
      }
      return file
    }
    for (const s of data.states) s.image = await save(s.image, 'png')
    async function saveStep(e) {
      if (e.motion && !e.clip) throw Error('Missing required recording')
      for (const k of ['before', 'after']) if (e[k]) e[k] = await save(e[k], 'png')
      if (e.clip) e.clip = await save(e.clip, /^data:video\/mp4|\.mp4$/i.test(e.clip) ? 'mp4' : 'webm')
      for (const frame of e.previewFrames ?? []) frame.src = await save(frame.src, 'png')
    }
    for (const edge of data.edges) await saveStep(edge)
    for (const journey of data.journeys) for (const step of journey.steps) await saveStep(step)
    const packet = experience(data)
    if (packet.schemaVersion === 2) {
      if (version !== 'run-' + packet.batchId) throw Error('Invalid capture batch')
      inspectPacket(packet)
    }
    const indexStage = await stageIndex({ dir, packet, data, index, groups, policy, performanceReport, signal, cache, latest })
    if (packet.indexHash !== undefined) inspectPacket(packet)
    const evidence = JSON.stringify(packet)
    await writeFile(join(dir, 'experience.json'), evidence)
    if (reviewer) {
      const identity = await reviewerIdentity(reviewer, signal)
      const previous = cache ? await cache.read(latest) : new Map()
      data.reviewFingerprint = digest(JSON.stringify([identity, String(pipeline)]))
      const { results, used } = await pipeline(packet, reviewer, previous, {
        signal,
        [reviewSnapshot]: identity,
        fingerprint: data.reviewFingerprint,
        cacheKey: digest,
        asset: (name) => {
          if (!files.has(name)) throw Error('Unknown asset')
          return join(dir, name)
        },
      })
      if (identity !== await reviewerIdentity(reviewer, signal))
        throw Error('Reviewer changed during review')
      data.reviewer = reviewer.version
      if (pipeline === review) data.reviews = results
      else {
        const contexts = new Map(packets(JSON.parse(evidence)).map((item) => [item.state.id, item]))
        data.reviews = results.map((result) => {
          const item = contexts.get(result.id)
          if (!item) throw Error('Unknown or duplicate review state')
          contexts.delete(result.id)
          return { ...result, findings: checkedFindings(result.findings, item) }
        })
      }
      if (cache) await cache.write(dir, used)
    }
    if (performanceReport) performanceCoverage(performanceReport,packet)
    const performanceBytes = performanceReport && encodePerformance(performanceReport, digest(evidence))
    if (performanceBytes) {
      data.performanceHash = digest(performanceBytes)
      await writeFile(join(dir, 'performance.json'), performanceBytes, { flag: 'wx' })
    }
    for (const file of files) {
      signal?.throwIfAborted()
      const bytes = await regularFile(dir, file, Infinity, signal)
      if (digest(bytes) !== file.slice(0, 64)) throw Error('Evidence changed during publication')
      if (media) media.bytes.read += bytes.length
    }
    if (media) data.capture.mediaBytes = media.bytes
    const json = JSON.stringify(data)
    await writeFile(join(dir, 'manifest.json'), json, { flag: 'wx' })
    // Only referenced media and machine-readable metadata may enter a generation.
    // A host extension with access to staged paths cannot add an extra payload.
    const metadata = new Set(['experience.json', 'manifest.json'])
    for (const name of indexStage.files) metadata.add(name)
    if (performanceBytes) metadata.add('performance.json')
    if (reviewer && cache) metadata.add('cache.json')
    for (const item of await readdir(dir, { withFileTypes: true })) {
      if (!item.isFile() || (!files.has(item.name) && !metadata.has(item.name)))
        throw Error('Unexpected file in evidence directory')
      if (item.name === 'cache.json') JSON.parse(await readFile(join(dir, item.name), 'utf8'))
    }
    if ((await readFile(join(dir, 'experience.json'), 'utf8')) !== evidence ||
        (await readFile(join(dir, 'manifest.json'), 'utf8')) !== json)
      throw Error('Experience packet changed during publication')
    signal?.throwIfAborted()
    if (performanceBytes && (await readFile(join(dir, 'performance.json'), 'utf8')) !== performanceBytes)
      throw Error('Performance evidence changed during publication')
    await indexStage.check()
    await symlink(version, pending)
    linked = true
    await checkSources?.()
    signal?.throwIfAborted()
    await rename(pending, latest)
    committed = true
    if (old && /^run-[a-f0-9-]{36}$/.test(old)) await rm(join(root, old), { recursive: true, force: true })
    return latest
  } finally {
    if (created && !committed) await rm(dir, { recursive: true, force: true })
    if (linked && !committed) await rm(pending, { force: true })
    await rm(lock, { recursive: true })
  }
}
