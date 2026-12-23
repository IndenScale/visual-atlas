import { createHash } from 'node:crypto'
import { readFile, readdir, lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { PNG } from 'pngjs'
import { validateInput } from './input.js'
import { requirements as checkRequirements } from './evidence.js'

export const digest = (data) => createHash('sha256').update(data).digest('hex')
export const fingerprint = (value) =>
  digest(
    JSON.stringify(value, (_key, v) =>
      v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, v[k]]),
          )
        : v,
    ),
  )

// Hash paths and bytes, never mtimes. Neither file paths nor contents go into the review packet.
export async function hashInputs(paths, visit) {
  async function walk(path) {
    const stat = await lstat(path)
    if (stat.isFile()) {
      const hash = digest(await readFile(path))
      visit?.(path, hash)
      return 'file:' + hash
    }
    if (!stat.isDirectory()) throw Error('Build input must be a regular file or directory: ' + path)
    visit?.(path, null)
    const items = []
    for (const entry of (await readdir(path)).sort()) items.push([entry, await walk(join(path, entry))])
    return 'dir:' + fingerprint(items)
  }
  if (!paths.length) throw Error('Missing build inputs')
  return fingerprint(await Promise.all(paths.map(walk)))
}

export const idOK = (id) => typeof id === 'string' && id.trim() !== '' && id.length <= 256
export const edgeId = ({ from, action, to }) => JSON.stringify([from, action, to])

// Only explicit, public condition labels belong in a coordinate. Preparation
// data, routes and input descriptors are never part of the public vocabulary.
export const browserFields = ['width', 'height', 'pixelRatio', 'touch', 'theme', 'locale', 'timezoneId', 'reducedMotion']
export const conditionFields = ['role', 'profile', 'dataCondition', 'serviceCondition']
export function browserConditions(state) {
  return Object.fromEntries(browserFields.map(key => [key, state[key]]))
}

export function coordinate(state) {
  const declared = browserConditions(state)
  for (const key of conditionFields) {
    if (state[key] === undefined) continue
    if (!idOK(state[key])) throw Error('Invalid scenario condition: ' + key)
    declared[key] = state[key]
  }
  return { id: fingerprint(declared), declared }
}

export function point({ businessId, scenarioId, appTheme, variantId }) {
  return [businessId, scenarioId, appTheme, variantId]
}

export function transitionId(edge, states) {
  return fingerprint([point(states.get(edge.from)), edge.action, point(states.get(edge.to))])
}

export function contract(
  scenarios,
  transitions = [],
  { requireInteractions = false, journeys, requirements } = {},
) {
  checkRequirements(requirements)
  const states = new Map()
  const identities = new Set()
  if (!Array.isArray(scenarios) || !scenarios.length) throw Error('No required states')
  if (!Array.isArray(transitions)) throw Error('Expected an array of transitions')
  for (const s of scenarios) {
    if (!idOK(s.id) || states.has(s.id)) throw Error('Missing or duplicate state id: ' + s.id)
    if (!idOK(s.businessId) || (s.appTheme !== undefined && !idOK(s.appTheme)))
      throw Error('Invalid business identity: ' + s.id)
    const identity = JSON.stringify(point(s))
    if (identities.has(identity)) throw Error('Ambiguous business state in scenario: ' + s.id)
    identities.add(identity)
    if (s.entry !== undefined && typeof s.entry !== 'boolean') throw Error('Invalid entry flag: ' + s.id)
    if (![s.width, s.height].every((n) => Number.isSafeInteger(n) && n > 0 && n <= 16384))
      throw Error('Invalid viewport: ' + s.id)
    if (s.discovered === true && s.entry === true) throw Error('Discovered state cannot declare an entry')
    if (
      !(s.discovered === true && s.route === undefined) &&
      (!s.route?.startsWith('/') || new URL(s.route, 'http://localhost/').origin !== 'http://localhost')
    )
      throw Error('Expected a same-origin application route: ' + s.id)
    states.set(s.id, s)
  }
  if (requireInteractions && !transitions.length)
    throw Error('Build requires at least one observed interaction')
  const seen = new Set()
  for (const e of transitions) {
    const a = states.get(e.from),
      b = states.get(e.to)
    if (!a || !b) throw Error('Unknown transition endpoint: ' + edgeId(e))
    if (e.safe !== true || !idOK(e.action) || !idOK(e.label))
      throw Error('Expected explicitly allowed, labelled action: ' + edgeId(e))
    if ('actionSource' in e || 'inputType' in e)
      throw Error('Action provenance is assigned by the runner: ' + edgeId(e))
    if (e.input !== undefined) validateInput(e.input, a)
    if (e.settleMs !== undefined && (!Number.isFinite(e.settleMs) || e.settleMs < 0))
      throw Error('Invalid settleMs: ' + edgeId(e))
    if (e.motion !== undefined && typeof e.motion !== 'boolean') throw Error('Invalid motion: ' + edgeId(e))
    const key = JSON.stringify([e.from, e.action])
    if (seen.has(key)) throw Error('Ambiguous action: ' + key)
    seen.add(key)
    if (a.width !== b.width || a.height !== b.height)
      throw Error('Changing viewports is not an interaction: ' + key)
    if ((a.theme ?? 'light') !== (b.theme ?? 'light')) throw Error('Transition changes browser theme: ' + key)
    if (a.pixelRatio !== b.pixelRatio) throw Error('Transition changes pixel ratio')
    if (a.touch !== b.touch) throw Error('Transition changes input device')
    if (a.scenarioId !== b.scenarioId) throw Error('Transition changes scenario: ' + key)
  }
  if (journeys !== undefined) journeyPlans(states, transitions, journeys)
  return states
}

// Resolve every step against the same allow-list as isolated transitions.
// Neither a proposed destination nor an arbitrary action may be supplied by a journey.
export function journeyPlans(states, transitions, journeys) {
  if (!Array.isArray(journeys)) throw Error('Expected an array of journeys')
  const ids = new Set()
  const key = (id, action) => JSON.stringify([id, action])
  const allowed = new Map(transitions.map((e) => [key(e.from, e.action), e]))
  return journeys.map((journey) => {
    if (!idOK(journey?.id) || ids.has(journey.id)) throw Error('Missing or duplicate journey id')
    const { id, entry, actions } = journey
    ids.add(id)
    if (states.get(entry)?.entry !== true) throw Error('Journey requires a declared entry: ' + id)
    if (!Array.isArray(actions) || !actions.length) throw Error('Missing journey actions: ' + id)
    let current = entry
    const steps = []
    for (const action of actions) {
      const edge = idOK(action) && allowed.get(key(current, action))
      if (!edge || edge.safe !== true)
        throw Error('Unknown or unsafe journey action: ' + id + ' at ' + current)
      if (edge.unresolved) throw Error('Unresolved journey target: ' + id + ' at ' + current)
      steps.push(edge)
      current = edge.to
    }
    return { scenario: states.get(entry), journey: { id, entry, actions: [...actions] }, steps }
  })
}

export function inspectPng(bytes, { width, height, pixelRatio, allowBlank = false }, hashRGB = false) {
  if (!Number.isFinite(pixelRatio) || pixelRatio <= 0 || pixelRatio > 8) throw Error('Invalid image scale')
  const w = Math.round(width * pixelRatio),
    h = Math.round(height * pixelRatio)
  if (
    !Buffer.isBuffer(bytes) ||
    bytes.length < 33 ||
    bytes.readUInt32BE(16) !== w ||
    bytes.readUInt32BE(20) !== h ||
    w * h > 64e6
  )
    throw Error('Expected PNG at ' + w + ' × ' + h + ' pixels')
  const decoded = PNG.sync.read(bytes, { checkCRC: true })
  if (!allowBlank) {
    const { data } = decoded
    let varied = false
    for (let i = 4; i < data.length; i += 4) {
      if (data[i + 3] && data.readUInt32LE(i) !== data.readUInt32LE(0)) {
        varied = true
        break
      }
    }
    if (!varied) throw Error('Blank or transparent capture')
  }
  const result = { pixelWidth: w, pixelHeight: h, pixelRatio }
  if (hashRGB) {
    // Only the local decoder's scratch buffer is packed in place. RGB H.264
    // does not encode an alpha channel. The original PNG bytes remain intact.
    const { data } = decoded
    let length = 0
    for (let i = 0; i < data.length; i += 4) {
      data[length++] = data[i]
      data[length++] = data[i + 1]
      data[length++] = data[i + 2]
    }
    result.rgbDigest = digest(data.subarray(0, length))
  }
  return result
}

export function inspectClip(bytes) {
  if (
    !Buffer.isBuffer(bytes) ||
    bytes.length < 32 ||
    bytes.toString('ascii', 4, 8) !== 'ftyp' ||
    !bytes.includes(Buffer.from('mdat')) ||
    !bytes.includes(Buffer.from('moov'))
  )
    throw Error('Invalid or incomplete capture recording')
}

export { replayPaths } from './paths.js'
