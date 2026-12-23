import { strict as assert } from 'node:assert'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'

// Validate the entire published generation from a file consumer's perspective.
export async function evidenceFiles(dir, extra = []) {
  const packet = await Bun.file(join(dir, 'experience.json')).json()
  if (packet.indexHash) extra = [...extra, 'index.json', 'records.json']
  const assets = packet.schemaVersion === 2
    ? packet.media.map(m => m.ref)
    : [...packet.states.map(s => s.image), ...[...packet.edges, ...packet.journeys.flatMap(j => j.steps)]
      .flatMap(s => [s.before, s.after, s.clip, ...(s.previewFrames ?? []).map(f => f.src)])].filter(Boolean)
  for (const name of assets) assert.match(name, /^[a-f0-9]{64}\.(png|mp4|webm)$/)
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) assert.ok(entry.isFile(), entry.name)
  assert.deepEqual(
    entries.map(e => e.name).sort(),
    ['experience.json', 'manifest.json', ...extra, ...new Set(assets)].sort(),
  )
  for (const name of ['manifest.json', ...extra]) await Bun.file(join(dir, name)).json()
  return packet
}
