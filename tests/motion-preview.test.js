import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import { buildAtlas } from '../src/build.js'
import { evidenceFiles } from './files.js'
import { openReader } from '../src/query.js'

test('motion retains original compositor colors, pre-roll, action time and cache dependencies', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'atlas-motion-'))
  try {
    const dist = join(dir, 'dist')
    const adapter = join(dir, 'adapter.js')
    await Bun.write(join(dist, 'index.html'), `<!doctype html>
      <style>body { background: red } body.middle { background: lime } body.end { background: blue }</style>
      <button>Next</button>
      <script>
        document.querySelector("button").onclick = (event) => {
          if (!event.isTrusted) throw Error("Expected browser input")
          document.body.className = "middle"
          window.ready = new Promise(resolve => setTimeout(() => {
            document.body.className = "end"
            resolve()
          }, 260))
        }
      </script>`)
    await Bun.write(adapter, `
      window.atlasPrepare = s => { if (s.id === "end") document.body.className = "end" }
      window.atlasIdentify = () => document.body.className || "start"
      window.atlasWait = () => window.ready`)
    const options = {
      dist, adapter, root: join(dir, 'out'), pixelRatio: 1, dataRevision: 'stable', index: true,
      fixedTime: '2026-01-01T00:00:00Z',
      scenarios: ['start', 'end'].map((id) => ({
        id, entry: id === 'start', width: 200, height: 120, route: '/',
      })),
      transitions: [{
        from: 'start', action: 'go', label: 'Go', to: 'end', motion: true, safe: true,
        input: { type: 'click', selector: 'button' },
      }],
    }
    const { path } = await buildAtlas(options)
    const { edges: [step] } = await Bun.file(join(path, 'manifest.json')).json()
    const preview = step.previewFrames
    expect(preview.length).toEqual(step.frameCount)
    expect(preview[0].atMs).toBe(0)
    expect(step.actionAtMs).toBeGreaterThan(0)
    expect(preview.at(-1).atMs).toBeLessThanOrEqual(step.durationMs)
    const colors = []
    for (const [i, { src, atMs }] of preview.entries()) {
      if (i) expect(atMs).toBeGreaterThanOrEqual(preview[i - 1].atMs)
      const bytes = await Bun.file(join(path, src)).arrayBuffer()
      const { data, width } = PNG.sync.read(Buffer.from(bytes))
      const center = 4 * (width * 60 + 100)
      colors.push(data.subarray(center, center + 3).toString('hex'))
    }
    expect(colors[0]).toBe('ff0000')
    expect(colors.at(-1)).toBe('0000ff')
    const middle = colors.indexOf('00ff00')
    expect(middle).toBeGreaterThan(0)
    expect(preview[middle].atMs).toBeGreaterThanOrEqual(step.actionAtMs)
    const decoded = Bun.spawnSync([
      'ffmpeg', '-nostdin', '-v', 'error', '-xerror', '-i', join(path, step.clip),
      '-vf', 'crop=1:1:100:60,format=rgb24', '-fps_mode', 'passthrough', '-f', 'rawvideo', 'pipe:1',
    ])
    expect(decoded.exitCode).toBe(0)
    const rgb = decoded.stdout.toString('hex')
    expect(rgb.slice(0, 6)).toBe('ff0000')
    expect(rgb).toContain('00ff00')
    expect(rgb.slice(-6)).toBe('0000ff')
    const packet = await evidenceFiles(path)
    expect(packet.edges[0]).toMatchObject({
      previewFrames: preview, durationMs: step.durationMs, actionAtMs: step.actionAtMs, clip: step.clip,
    })
    const reader = await openReader(path)
    try {
      const { observationId } = step
      const row = await reader.query('edge', ['start','go'])
      expect(row.record.previewFrames).toBeUndefined()
      const frames = await reader.query('frames', [observationId])
      expect(frames.frames).toEqual(preview.slice(0,8))
      const { strip } = await reader.query('strip', [observationId])
      expect(strip.refs).toEqual(frames.frames.map(f => f.src))
      expect(PNG.sync.read(Buffer.from(strip.data, 'base64')).width).toBe(strip.width)
      const clip = await reader.query('clip', [observationId, 0, step.durationMs])
      expect(clip.ref).toBe(step.clip)
      expect(Buffer.from(clip.data, 'base64').toString('ascii', 4, 8)).toBe('ftyp')
      await expect(reader.query('clip', [observationId, 0, step.durationMs + 1])).rejects.toThrow()
    } finally { reader.close() }
    expect((await buildAtlas(options)).reusedEdges).toBe(1)
    await Bun.write(join(path, preview[middle].src), 'corrupt')
    expect((await buildAtlas(options)).reusedEdges).toBe(0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 60000)
