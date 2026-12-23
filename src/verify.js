import { verifyIndex } from './index-store.js'
import { indexedSession } from './reader.js'
import { limit } from './index-format.js'
import { decodePerformance, performanceCoverage } from './performance.js'
import { checkRecord, generation, locate, regularFile } from './evidence-files.js'
import { lstat } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { digest, inspectClip, inspectPng } from './contract.js'
import { enforceCoverage, protocolVersion, timeline } from './evidence.js'
import { validateReferences } from './references.js'
import { validateExploration } from './exploration-evidence.js'
import { reuseReport } from './reuse.js'
import { experience, recordedStep, validateJourneys } from './experience.js'

function fidelity(frame, environment) {
  const f = frame.fidelity
  if (!frame.verified && !f?.pixelWidth && !f?.pixelHeight) return
  if (
    !f ||
    f.width * f.pixelRatio !== f.pixelWidth ||
    f.height * f.pixelRatio !== f.pixelHeight ||
    !f.pixelWidth ||
    !f.pixelHeight ||
    f.pixelWidth * f.pixelHeight > 64e6 ||
    f.devicePixelRatio !== f.pixelRatio ||
    !f.method ||
    (frame.width != null && frame.width !== f.width) ||
    (frame.height != null && frame.height !== f.height) ||
    (frame.theme != null && frame.theme !== f.theme)
  )
    throw Error('Inconsistent frame fidelity')
  for (const key of ['browser', 'locale', 'reducedMotion'])
    if (environment[key] !== undefined && f[key] !== environment[key])
      throw Error('Capture environment mismatch')
  return { width: f.pixelWidth, height: f.pixelHeight }
}

// Recompute claims from observations. Matching an ID or finding a path cannot
// substitute for actual media or an explicitly recorded continuous journey.
export function inspectPacket(packet) {
  const version = protocolVersion(packet?.schemaVersion)
  checkRecord(packet, 'experienceV' + version)
  const states = new Map()
  const actions = new Set()
  const media = new Map()
  const entries = new Set(packet.entries)
  const identities = version === 2 ? new Map(packet.states.map(s => [s.id, s.businessId])) : undefined
  function discovery(item) {
    if (
      item.discovered
        ? packet.exploration.mode === 'declared' || !entries.has(item.discoveryEntry)
        : item.discoveryEntry !== undefined
    )
      throw Error('Invalid discovery entry')
  }
  function register(name, size) {
    if (!name) return
    const item = media.get(name) ?? { tracks: [] }
    if (item.size && size && !isDeepStrictEqual(item.size, size))
      throw Error('Conflicting media dimensions')
    item.size ??= size
    media.set(name, item)
    return item
  }
  // In v2 the packet environment contains defaults. Each record is checked
  // against the measured conditions of its own scenario in validateReferences.
  const common = version === 2 ? { browser: packet.environment.browser } : packet.environment
  for (const state of packet.states) {
    if (states.has(state.id) || (state.entry && state.discovered)) throw Error('Invalid state identity')
    discovery(state)
    const size = fidelity(state, common)
    states.set(state.id, size)
    register(state.image, size)
  }
  function step(edge) {
    if (!states.has(edge.from) || !states.has(edge.to)) throw Error('Unknown transition endpoint')
    discovery(edge)
    if (version === 2 && (edge.verified !== !edge.unresolved || !recordedStep(edge, identities)))
      throw Error('Invalid observed transition')
    const size = fidelity(edge, common)
    if (
      (edge.verified || edge.unresolved) &&
      (!isDeepStrictEqual(size, states.get(edge.from)) || !isDeepStrictEqual(size, states.get(edge.to)))
    )
      throw Error('Transition size mismatch')
    if ((edge.verified || edge.unresolved) && edge.motion && !edge.encoding)
      throw Error('Recording lacks encoding metadata. Capture this build again.')
    if (
      (edge.verified || edge.unresolved) &&
      (!!edge.clip !== !!edge.motion || !!edge.encoding !== !!edge.motion ||
        (!edge.motion && (edge.durationMs || edge.frameCount || edge.actionAtMs !== undefined)))
    )
      throw Error('Inconsistent motion evidence')
    if (edge.previewFrames) {
      if (!edge.motion || !timeline(edge)) throw Error('Invalid recording timeline')
      for (const frame of edge.previewFrames) register(frame.src, size).hashRGB = true
    }
    register(edge.before, size ?? states.get(edge.from))
    register(edge.after, size ?? states.get(edge.to))
    if (edge.clip) register(edge.clip, size).tracks.push(edge)
  }
  for (const edge of packet.edges) {
    const key = JSON.stringify([edge.from, edge.action])
    if (actions.has(key)) throw Error('Ambiguous transition')
    actions.add(key)
    step(edge)
  }
  validateJourneys(packet)
  for (const journey of packet.journeys) for (const item of journey.steps) step(item)
  if (version === 2) validateReferences(packet, media)
  for (const item of packet.skipped) if (!states.has(item.from)) throw Error('Unknown skipped-action source')
  const scope = packet.exploration
  if (
    scope.mode !== 'declared' &&
    (scope.complete !== !packet.skipped.length ||
      scope.edges + (scope.comparisons ?? 0) > scope.limits?.maxActions ||
      !entries.size ||
      scope.states < entries.size ||
      scope.states > scope.limits?.maxStates ||
      scope.states > states.size ||
      scope.edges > packet.edges.length ||
      scope.probes !== (scope.edges + entries.size + (scope.comparisons ?? 0)) * scope.limits?.replays)
  )
    throw Error('Inconsistent exploration summary')
  if (version === 2) validateExploration(packet)
  if (!isDeepStrictEqual(experience(packet), packet))
    throw Error('Inconsistent observations, paths or coverage')
  enforceCoverage(packet.coverage)
  return media
}

async function read(root, limit) {
  const dir = await locate(root)
  const bytes = await regularFile(dir, 'experience.json', limit)
  let packet
  try {
    packet = JSON.parse(bytes.toString('utf8'))
  } catch {
    throw Error('Invalid experience.json')
  }
  const media = inspectPacket(packet)
  if (packet.schemaVersion === 2 && /^run-[a-f0-9-]{36}$/.test(basename(dir)) &&
      basename(dir) !== 'run-' + packet.batchId) throw Error('Evidence batch does not match the publication')
  return { dir, packet, media, hash: limit === undefined ? undefined : digest(bytes) }
}

// Queries validate the packet and its graph without reading the individual media.
export async function readExperience(root) {
  return (await read(root)).packet
}

// Engineering-only CLI command. Ordinary evidence queries and the MCP
// session never open the local manifest.
export async function readPerformance(root, coverage = false) {
  if (root && basename(root) === 'observation.json') {
    if (coverage) throw Error('Performance coverage requires a build graph')
    const dir = await generation(dirname(resolve(root)))
    const data = decodePerformance(await regularFile(dir, 'observation.json', 64 * 1024 * 1024), null)
    if (data.mode !== 'deployment') throw Error('Expected deployment observation')
    return data
  }
  const { dir, hash, packet } = await read(root, 64 * 1024 * 1024)
  const bytes = await regularFile(dir, 'performance.json', 64 * 1024 * 1024)
  let manifest
  try {
    manifest = JSON.parse(await regularFile(dir, 'manifest.json', 128 * 1024 * 1024))
  } catch {
    throw Error('Invalid performance manifest')
  }
  const report = decodePerformance(bytes, hash)
  if (manifest?.performanceHash !== digest(bytes) || report.revision !== manifest.capture?.revision || report.mode !== 'build')
    throw Error('Performance publication mismatch')
  if (report.version === 2 && (report.injection !== manifest.capture?.dependencyStamp?.injection ||
      report.dataRevision !== manifest.capture?.dependencyStamp?.data)) throw Error('Performance inputs mismatch')
  const scope = performanceCoverage(report,packet)
  return coverage ? scope : report
}

export async function readReuseReport(root) {
  const { dir, packet } = await read(root)
  const bytes = await regularFile(dir, 'manifest.json')
  let manifest
  try {
    manifest = JSON.parse(bytes.toString('utf8'))
  } catch {
    throw Error('Invalid local capture report')
  }
  return reuseReport(manifest ?? {}, packet)
}

function checkFrames(track, hashes, pixels) {
  if (track.encoding?.encoder !== 'libx264rgb' || track.encoding.crf !== 0 || !track.previewFrames) return
  const frames = track.previewFrames
  let next = 0
  for (const [i, frame] of frames.entries()) {
    if (pixels.get(frame.src) === hashes[next]) {
      next++
      continue
    }
    // VFR can collapse adjacent samples quantized to the same millisecond.
    // All other samples must survive, in the order in which Chrome sent them.
    if (frame.atMs - frames[i - 1]?.atMs <= 1 || frames[i + 1]?.atMs - frame.atMs <= 1) continue
    throw Error('Recording pixels differ from the original frames')
  }
  // FFconcat repeats the last frame to encode its static hold.
  if (next === hashes.length - 1 && hashes[next] === pixels.get(frames.at(-1).src)) next++
  if (next !== hashes.length) throw Error('Unexpected recording frames')
}

async function decodeVideo(bytes, name, { size, tracks }, pixels, signal) {
  signal?.throwIfAborted()
  const mp4 = name.endsWith('.mp4')
  if (mp4) inspectClip(bytes)
  // Decode local bytes via a private pipe. A container cannot initiate secondary
  // file or network reads, and only textual per-frame checksums leave FFmpeg.
  const process = Bun.spawn(
    [
      'ffmpeg',
      '-nostdin',
      '-v',
      'error',
      '-xerror',
      '-protocol_whitelist',
      'pipe',
      '-f',
      mp4 ? 'mov' : 'matroska',
      '-i',
      'pipe:0',
      '-map',
      '0:v:0',
      '-fps_mode',
      'passthrough',
      '-pix_fmt',
      'rgb24',
      '-threads',
      '2',
      '-f',
      'framehash',
      '-hash',
      'sha256',
      'pipe:1',
    ],
    { stdin: bytes, stdout: 'pipe', stderr: 'ignore' },
  )
  const abort = () => process.kill('SIGKILL')
  const timer = setTimeout(abort, 60000)
  signal?.addEventListener('abort', abort, { once: true })
  try {
    const [code, text] = await Promise.all([process.exited, new Response(process.stdout).text()])
    const hashes = [...text.matchAll(/^0,.*?([a-f0-9]{64})$/gm)].map((m) => m[1])
    const dimensions = text.match(/^#dimensions 0:\s*(\d+)x(\d+)$/m)
    if (
      code !== 0 ||
      hashes.length < 2 ||
      (size && (Number(dimensions?.[1]) !== size.width || Number(dimensions?.[2]) !== size.height))
    )
      throw Error('Invalid recording frames or dimensions: ' + name)
    for (const track of tracks) checkFrames(track, hashes, pixels)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}

async function load(dir, name, limit, signal) {
  const bytes = await regularFile(dir, name, limit, signal)
  if (digest(bytes) !== name.slice(0, 64)) throw Error('Invalid media digest: ' + name)
  return bytes
}

async function loadPng({ dir, media }, name, limit, signal, hashRGB = false) {
  const details = media.get(name)
  if (!details || !name.endsWith('.png')) throw Error('Unknown PNG reference')
  const bytes = await load(dir, name, limit, signal)
  const { width, height } = details.size ?? {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
  }
  const { rgbDigest } = inspectPng(bytes, { width, height, pixelRatio: 1, allowBlank: true }, hashRGB)
  return { bytes, rgbDigest }
}

async function verify(evidence, limit, signal) {
  const { dir, packet, media } = evidence
  await verifyIndex(dir, packet, signal)
  const pixels = new Map()
  for (const [name, details] of media) {
    if (!name.endsWith('.png')) continue
    const { rgbDigest } = await loadPng(evidence, name, limit, signal, details.hashRGB)
    if (rgbDigest) pixels.set(name, rgbDigest)
  }
  for (const [name, details] of media) {
    if (!details.tracks.length) continue
    const bytes = await load(dir, name, limit, signal)
    await decodeVideo(bytes, name, details, pixels, signal)
  }
  return {
    valid: true,
    schemaVersion: packet.schemaVersion,
    ...(packet.schemaVersion === 2 && { batchId: packet.batchId, observations: packet.observations.length }),
    states: packet.states.length,
    edges: packet.edges.length,
    journeys: packet.journeys.length,
    assets: media.size,
    limitations: packet.limitations,
  }
}

export async function verifyExperience(root) {
  return verify(await read(root))
}

// Pin both the publication and its bytes. Re-resolving the configured root is
// only a freshness check. Media always come from the pinned, validated index.
export async function openEvidenceSession(root, { packetLimit, imageLimit, assetLimit }) {
  const reader = await indexedSession(root)
  if (reader) {
    // Legacy queries and full verification deliberately opt in to reading
    // the whole graph. Indexed page and object reads never trigger it.
    async function complete(signal) {
      signal?.throwIfAborted()
      const evidence = await read(root, limit.packet)
      if (evidence.packet.batchId !== reader.batchId || !await reader.current(signal))
        throw Error('Evidence changed during read')
      return evidence
    }
    return {
      reader, current: reader.current,
      loadPacket: async signal => (await complete(signal)).packet,
      verify: async signal => verify(await complete(signal), assetLimit, signal),
      image: (name, signal) => reader.image(name, signal, imageLimit),
    }
  }
  const evidence = await read(root, packetLimit)
  const { dir, packet, hash } = evidence
  if (packet.indexHash) throw Error('Missing evidence index')
  const initial = await lstat(dir)
  let stale = false
  async function current(signal) {
    if (stale) return false
    try {
      const info = await lstat(dir)
      if (
        info.dev === initial.dev &&
        info.ino === initial.ino &&
        info.isDirectory() &&
        (await locate(root)) === dir &&
        digest(await regularFile(dir, 'experience.json', packetLimit, signal)) === hash
      ) return !stale
    } catch {
      signal?.throwIfAborted()
    }
    stale = true
    return false
  }
  return {
    packet,
    current,
    verify: (signal) => verify(evidence, assetLimit, signal),
    image: async (name, signal) => (await loadPng(evidence, name, imageLimit, signal)).bytes,
  }
}
