import { PNG } from 'pngjs'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, writeFile, realpath, rename, rm } from 'node:fs/promises'
import { dirname, resolve, join, sep } from 'node:path'
import { protocolVersion } from './evidence.js'
import { experience } from './experience.js'
import { inspectPacket } from './verify.js'

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')
const id = (value) => typeof value === 'string' && value.trim()
const select = (value, keys) =>
  Object.fromEntries(keys.filter((key) => value[key] !== undefined).map((key) => [key, value[key]]))

function pixelCount(a, b) {
  if (a.width !== b.width || a.height !== b.height) return null
  let changed = 0
  for (let i = 0; i < a.data.length; i += 4) {
    for (let j = i; j < i + 4; j++)
      if (Math.abs(a.data[j] - b.data[j]) > 24) {
        changed++
        break
      }
  }
  return changed
}

function percent(changed, a) {
  return changed === null ? null : +((100 * changed) / (a.width * a.height)).toFixed(2)
}
export function difference(a, b) {
  return percent(pixelCount(a, b), a)
}

function indexed(items, key, kind) {
  const index = new Map()
  for (const item of items) {
    const stable = key(item)
    if (!id(stable) || index.has(stable)) throw Error('Missing or ambiguous ' + kind + ' ID')
    index.set(stable, item)
  }
  return index
}

function step(edge) {
  return select(edge, [
    'from', 'action', 'to', 'label', 'verified', 'observedFrom', 'observedTo',
    'actionSource', 'inputType', 'motion', 'discovered', 'discoveryEntry', 'beforeAppTheme', 'afterAppTheme',
  ])
}

function journey(value) {
  return {
    ...select(value, ['id', 'entry', 'actions', 'verified']),
    steps: (value.steps ?? []).map(step),
  }
}

async function load(path) {
  const base = await realpath(dirname(path))
  const data = JSON.parse(await readFile(path, 'utf8'))
  // Legacy unversioned image lists remain valid comparison inputs. Check
  // versioned references before treating an execution as evidence.
  if (data.schemaVersion !== undefined && protocolVersion(data.schemaVersion) === 2)
    inspectPacket(data.capture ? experience(data) : data)
  const edgeKey = (e) => id(e.from) && id(e.action) && JSON.stringify([e.from, e.action])
  return {
    base,
    states: indexed(data.states, (s) => s.id, 'state'),
    edges: indexed((data.edges ?? []).map(step), edgeKey, 'transition'),
    journeys: indexed((data.journeys ?? []).map(journey), (j) => j.id, 'journey'),
    async save(state, to) {
      const source = await realpath(resolve(base, state.image))
      if (!source.startsWith(base + sep)) throw Error('Outside archive')
      const bytes = await readFile(source)
      if (data.schemaVersion === 2 && digest(bytes) + '.png' !== state.image) throw Error('Invalid media digest')
      const image = PNG.sync.read(bytes)
      await writeFile(to, bytes)
      return { image, digest: digest(bytes) }
    },
  }
}
function metrics(s, image) {
  return {
    ...select(s, [
      'id', 'businessId', 'scenarioId', 'name', 'group', 'role', 'profile', 'width', 'height', 'theme', 'entry',
      'verified', 'observedId', 'appTheme', 'observedAppTheme', 'reachability', 'path', 'pathEntry', 'discovered', 'discoveryEntry',
    ]),
    pixelWidth: image.width,
    pixelHeight: image.height,
    overflow: s.pageOverflow ?? null,
    scrollCount: Array.isArray(s.scrollAreas) ? s.scrollAreas.length : null,
  }
}

const union = (a, b) => new Set([...a.keys(), ...b.keys()])
function change(before, after, pixels = 0) {
  const fields = []
  if (before && after) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)]))
      if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) fields.push(key)
    if (pixels !== 0) fields.push('image')
  }
  const status = !before ? 'added' : !after ? 'removed' : fields.length ? 'modified' : 'unchanged'
  return { status, fields, before, after }
}

function structural(a, b, identity) {
  const result = []
  for (const key of union(a, b)) {
    const diff = change(a.get(key), b.get(key))
    if (diff.status !== 'unchanged') result.push({ ...select(diff.after ?? diff.before, identity), ...diff })
  }
  return result
}

function changedStates(rows) {
  return rows.filter(row => row.status !== 'unchanged').map(({ path, media, ...state }) => state)
}

async function generate(a, b, temp) {
  const rows = []
  for (const key of union(a.states, b.states)) {
    const old = a.states.get(key),
      fresh = b.states.get(key)
    const { id, name, group } = fresh ?? old
    const path = 'images/' + (rows.length + 1)
    const x = old && (await a.save(old, join(temp, path + '-before.png')))
    const y = fresh && (await b.save(fresh, join(temp, path + '-after.png')))
    const pixels = x && y ? pixelCount(x.image, y.image) : null
    rows.push({
      id,
      name,
      group,
      path,
      ...change(old && metrics(old, x.image), fresh && metrics(fresh, y.image), pixels),
      changed: percent(pixels, x?.image),
      changedPixels: pixels,
      media: { before: x?.digest, after: y?.digest },
    })
  }
  const changes = {
    states: changedStates(rows),
    edges: structural(a.edges, b.edges, ['from', 'action']),
    journeys: structural(a.journeys, b.journeys, ['id']),
  }
  const summary = {}
  for (const [kind, items] of Object.entries(changes)) {
    const counts = { added: 0, removed: 0, modified: 0 }
    for (const item of items) counts[item.status]++
    summary[kind] = counts
  }
  const json = JSON.stringify(rows)
  const report = {
    format: 'visual-atlas-comparison', schemaVersion: 1, comparisonSha256: digest(json), summary, ...changes,
  }
  await writeFile(join(temp, 'comparison.json'), json)
  await writeFile(join(temp, 'changes.json'), JSON.stringify(report))
  return rows
}

async function exists(path, kind = 'file') {
  try {
    const stat = await lstat(path)
    if (!(kind === 'directory' ? stat.isDirectory() : stat.isFile()))
      throw Error('Unexpected comparison output type: ' + path)
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

function mediaFiles(rows) {
  const owned = new Map()
  for (const [i, row] of rows.entries()) {
    const path = 'images/' + (i + 1)
    if (row.path !== path) throw Error('Invalid previous comparison image path')
    for (const side of ['before', 'after']) {
      if (!row[side]) continue
      const hash = row.media?.[side]
      if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash))
        throw Error('Invalid comparison image digest')
      owned.set(path + '-' + side + '.png', hash)
    }
  }
  return owned
}

// The old comparison included a generated page. Retire only an exact match
// for its original bytes after accounting for the two embedded JSON records.
function legacyOutput(bytes, json, { edges, journeys }) {
  const literal = text => text.replaceAll('<', '\\u003c')
  const source = bytes.toString('utf8')
  const records = literal(json), steps = literal(JSON.stringify({ edges, journeys }))
  if (!source.includes(records) || !source.includes(steps)) return false
  const normalized = source.replace(records, '').replace(steps, '')
  return digest(normalized) === 'af15865bcee72af42b64c18c298a41d29f63ab42369d9de5f3036e510ddb2ff7'
}

// Derive every old file name locally. Never enumerate and remove the user's
// image directory or use paths supplied by a comparison record.
async function previousFiles(dir) {
  const list = join(dir, 'comparison.json'), changes = join(dir, 'changes.json')
  const legacy = join(dir, 'index.html')
  const hasList = await exists(list), hasChanges = await exists(changes), hasLegacy = await exists(legacy)
  if (!hasList && !hasChanges && !hasLegacy) return { owned: new Map() }
  if (!hasList || !hasChanges) throw Error('Output contains an unrelated or incomplete comparison')
  const json = await readFile(list, 'utf8')
  const report = JSON.parse(await readFile(changes, 'utf8'))
  if (report.format !== 'visual-atlas-comparison' || report.schemaVersion !== 1 ||
      !['states', 'edges', 'journeys'].every(k => Array.isArray(report[k])) ||
      (report.comparisonSha256 !== undefined && report.comparisonSha256 !== digest(json)))
    throw Error('Output files do not belong to this comparison')
  const rows = JSON.parse(json)
  if (!Array.isArray(rows) || JSON.stringify(report.states) !== JSON.stringify(changedStates(rows)))
    throw Error('Inconsistent previous comparison')
  const legacyBytes = hasLegacy && await readFile(legacy)
  if (hasLegacy && !legacyOutput(legacyBytes, json, report)) throw Error('Unrelated comparison output')
  const owned = mediaFiles(rows)
  for (const [name, hash] of owned) {
    const file = join(dir, name)
    if (!(await exists(file)) || digest(await readFile(file)) !== hash) owned.delete(name)
  }
  return { owned, legacy: hasLegacy && { file: legacy, hash: digest(legacyBytes) } }
}

export async function compare(before, after, dir) {
  const a = await load(before)
  const b = await load(after)
  await mkdir(dir, { recursive: true })
  await exists(dir, 'directory')
  const output = await realpath(dir)
  if (output === a.base || output === b.base) throw Error('Use a separate comparison output directory')
  const images = join(output, 'images')
  const hasImages = await exists(images, 'directory')
  const { owned: old, legacy } = await previousFiles(output)
  const temp = await mkdtemp(join(output, '.compare-'))
  try {
    await mkdir(join(temp, 'images'))
    const rows = await generate(a, b, temp)
    const current = mediaFiles(rows)
    for (const name of current.keys())
      if (!old.has(name) && await exists(join(output, name))) throw Error('Unrelated image: ' + name)
    if (legacy && (!(await exists(legacy.file)) || digest(await readFile(legacy.file)) !== legacy.hash))
      throw Error('Previous comparison changed')
    if (!hasImages) await mkdir(images)
    for (const name of [...current.keys(), 'comparison.json', 'changes.json'])
      await rename(join(temp, name), join(output, name))
    if (legacy) await rm(legacy.file)
    for (const name of old.keys()) if (!current.has(name)) await rm(join(output, name))
    // Retain the original programmatic metrics without exporting DOM selectors
    // to the state comparison or machine-readable change report.
    return rows.map((row) => ({
      ...row,
      before: row.before && { ...row.before, scroll: a.states.get(row.id).scrollAreas ?? null },
      after: row.after && { ...row.after, scroll: b.states.get(row.id).scrollAreas ?? null },
    }))
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}
if (import.meta.main) await compare(...process.argv.slice(2))
