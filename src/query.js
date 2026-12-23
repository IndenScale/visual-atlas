import { scopeReport } from './scope.js'
import { openReader, sliceCommands } from './reader.js'
export { openReader }
import { packets, referenceScope } from './experience.js'
import { protocolVersion } from './evidence.js'
import { traversable } from './paths.js'
import { readExperience, readReuseReport, verifyExperience } from './verify.js'

export const commands = Object.freeze({
  ...sliceCommands,
  summary: 0,
  reuse: 0,
  states: 0,
  inspect: 1,
  neighbors: 1,
  path: 2,
  journey: 1,
  coverage: 0,
  verify: 0,
})

export function queryArguments(args) {
  let root, batch
  const words = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') {
      words.push(...args.slice(i + 1))
      break
    }
    if (arg === '--json') continue
    if (arg === '--batch' || arg.startsWith('--batch=')) {
      if (batch !== undefined) throw Error('Repeated --batch')
      batch = arg === '--batch' ? args[++i] : arg.slice(8)
      if (!batch || batch.startsWith('--')) throw Error('Expected --batch <id>')
      continue
    }
    if (arg === '--root' || arg.startsWith('--root=')) {
      if (root !== undefined) throw Error('Repeated --root')
      root = arg === '--root' ? args[++i] : arg.slice('--root='.length)
      if (!root || root.startsWith('--')) throw Error('Expected --root <path>')
    } else if (arg.startsWith('--')) throw Error('Unknown option')
    else words.push(arg)
  }
  const [command, ...ids] = words
  if (!Object.hasOwn(commands, command) || ![commands[command]].flat().includes(ids.length) ||
      (batch !== undefined && !Object.hasOwn(sliceCommands, command)))
    throw Error('Invalid command or arguments')
  return { command, ids, root, ...(batch && { batch }) }
}

function state(packet, id) {
  const result = packet.states.find((s) => s.id === id)
  if (!result) throw Error('Unknown state')
  return result
}

function edgeSummary({ previewFrames, ...edge }) {
  return edge
}

function explorationSummary(scope) {
  if (!scope.arrivals) return scope
  const { arrivals, conflicts, ...totals } = scope
  const splitCount = conflicts.filter(c => c.resolution === 'split').length
  return { ...totals, arrivalCount: arrivals.length, splitCount, unresolvedCount: conflicts.length - splitCount }
}

// A caller may ask about a local path from any node. This never turns the
// source into a declared entry, or a chain of individual edges into a journey.
function path(packet, from, to) {
  const start = state(packet, from)
  const end = state(packet, to)
  const next = new Map(packet.states.map((s) => [s.id, []]))
  for (const edge of packet.edges) if (traversable(edge)) next.get(edge.from).push(edge)
  const queue = [from]
  const incoming = new Map([[from, null]])
  for (let i = 0; i < queue.length && !incoming.has(to); i++) {
    for (const edge of next.get(queue[i])) {
      if (incoming.has(edge.to)) continue
      incoming.set(edge.to, edge)
      queue.push(edge.to)
    }
  }
  const result = { from, to, fromIsEntry: start.entry, kind: 'computed' }
  if (!start.verified || !end.verified || !incoming.has(to))
    return { ...result, reachable: false, actions: null, steps: null, matchingJourneyIds: [] }
  const steps = []
  for (let id = to; id !== from;) {
    const edge = incoming.get(id)
    steps.push(edgeSummary(edge))
    id = edge.from
  }
  steps.reverse()
  const actions = steps.map((edge) => edge.action)
  const matchingJourneyIds = packet.journeys
    .filter(
      (j) =>
        j.verified &&
        j.entry === from &&
        j.actions.length === actions.length &&
        j.actions.every((action, i) => action === actions[i]),
    )
    .map((j) => j.id)
  return { ...result, reachable: true, actions, steps, matchingJourneyIds }
}

export async function queryExperience({ command, ids, root, batch, signal }) {
  if (Object.hasOwn(sliceCommands, command)) {
    const reader = await openReader(root)
    try { return await reader.query(command, ids, { batch, signal }) }
    finally { reader.close() }
  }
  if (command === 'reuse') return readReuseReport(root)
  if (command === 'verify') return verifyExperience(root)
  return queryPacket(await readExperience(root), command, ids)
}

// Long-lived readers must query their pinned packet, not resolve latest again.
export function queryPacket(packet, command, ids) {
  const { schemaVersion, environment, entries, exploration, limitations, coverage, skipped } = packet
  protocolVersion(schemaVersion)
  const [id, target] = ids
  switch (command) {
    case 'summary':
      return {
        schemaVersion,
        ...(schemaVersion === 2 && { batchId: packet.batchId, scenarios: packet.scenarios,
          observations: packet.observations.length, revalidated: packet.revalidations.length }),
        environment,
        entries,
        exploration: explorationSummary(exploration),
        limitations,
        states: packet.states.length,
        edges: packet.edges.length,
        journeys: packet.journeys.length,
        skipped: skipped.length,
        verifiedJourneyIds: coverage.verifiedJourneyIds,
        requirementsMet: coverage.requirementsMet,
      }
    case 'states':
      return packet.states
    case 'coverage':
      return { ...coverage, entries, exploration, limitations, skipped, scope: scopeReport(packet) }
    case 'journey': {
      const journey = packet.journeys.find((j) => j.id === id)
      if (!journey) throw Error('Unknown journey')
      return { ...journey, ...referenceScope(packet)([], [], [journey]) }
    }
    case 'path':
      return path(packet, id, target)
    case 'inspect':
      state(packet, id)
      return packets(packet).find((item) => item.state.id === id)
    case 'neighbors':
      return {
        state: state(packet, id),
        incoming: packet.edges.filter((edge) => edge.to === id).map(edgeSummary),
        outgoing: packet.edges.filter((edge) => edge.from === id).map(edgeSummary),
        skipped: skipped.filter((action) => action.from === id),
      }
    default:
      throw Error('Unknown command')
  }
}
