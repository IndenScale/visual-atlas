import { PNG } from 'pngjs'
import { digest, inspectPng, inspectClip } from './contract.js'
import { regularFile, readRange } from './evidence-files.js'
import { assertIntact, limit, MiB } from './index-format.js'
import { readError } from './read-queue.js'

// The directory supplies bounds, not permission to open additional files.
// Confirm the matching reference in experience.json before every media read.
export async function loadMedia(store, ref, signal, max = limit.asset) {
  const info = store.media.get(ref)
  if (!info) throw readError('UNKNOWN')
  const proof = Buffer.from(JSON.stringify({ ref, sha256: ref.slice(0,64) }))
  assertIntact(proof.equals(await readRange(store.dir, 'experience.json', info.offset, proof.length, signal)))
  const bytes = await regularFile(store.dir, ref, max, signal)
  assertIntact(digest(bytes) === ref.slice(0,64))
  if (ref.endsWith('.png')) inspectPng(bytes, { ...info, pixelRatio: 1, allowBlank: true })
  else inspectClip(bytes)
  return bytes
}

export async function derivePreview(store, refs, signal) {
  const first = store.media.get(refs[0])
  if (!first || !refs.every(ref => ref.endsWith('.png'))) throw readError('UNKNOWN')
  const bound = refs.length === 1 ? 320 : 160
  const ratio = Math.min(1, bound / Math.max(first.width, first.height))
  const width = Math.max(1, Math.round(first.width * ratio))
  const height = Math.max(1, Math.round(first.height * ratio))
  const preview = new PNG({ width: width * refs.length, height })
  for (const [i, ref] of refs.entries()) {
    const source = store.media.get(ref)
    assertIntact(source?.width === first.width && source?.height === first.height)
    if (source.width * source.height > 16e6) throw readError('LIMIT')
    const { data } = PNG.sync.read(await loadMedia(store, ref, signal, 24 * MiB))
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const sx = Math.floor((x + .5) * source.width / width)
      const sy = Math.floor((y + .5) * source.height / height)
      preview.data.writeUInt32LE(data.readUInt32LE(4 * (sy * source.width + sx)),
        4 * (y * preview.width + i * width + x))
    }
  }
  return { refs, method: 'nearest-neighbour', mimeType: 'image/png',
    width: preview.width, height, data: PNG.sync.write(preview).toString('base64') }
}

// Decode an authorized recording over private pipes. Constrain both the input
// demuxer and the derived response. Never silently truncate the returned clip.
export async function deriveClip(store, row, start, end, signal) {
  const { clip, durationMs } = row.record
  if (!clip || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 ||
      start >= end || end > durationMs) throw readError('INVALID')
  if (end - start > 5000) throw readError('LIMIT')
  const bytes = await loadMedia(store, clip, signal)
  signal?.throwIfAborted()
  const child = Bun.spawn([
    'ffmpeg','-nostdin','-v','error','-xerror','-protocol_whitelist','pipe','-f','mov','-i','pipe:0',
    '-ss',String(start / 1000),'-t',String((end - start) / 1000),'-map','0:v:0','-an','-fps_mode','vfr',
    '-c:v','libx264rgb','-crf','0','-threads','2','-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1',
  ], { stdin: bytes, stdout: 'pipe', stderr: 'ignore' })
  const stop = () => child.kill('SIGKILL')
  const timer = setTimeout(stop, 60000)
  signal?.addEventListener('abort', stop, { once: true })
  try {
    const chunks = []
    let total = 0
    for await (const chunk of child.stdout) {
      total += chunk.length
      if (total > MiB) throw readError('LIMIT')
      chunks.push(chunk)
    }
    signal?.throwIfAborted()
    assertIntact(await child.exited === 0)
    const excerpt = Buffer.concat(chunks)
    inspectClip(excerpt)
    return { ref: clip, startMs: start, endMs: end, method: 'ffmpeg-trim-libx264rgb-crf0',
      mimeType: 'video/mp4', data: excerpt.toString('base64') }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
    if (child.exitCode === null) stop()
    await child.exited
  }
}
