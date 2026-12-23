const severities = ['critical', 'high', 'medium', 'low', 'info']
const fields = [
  'severity', 'title', 'status', 'state', 'edge', 'journey', 'evidence',
  'detail', 'reproduce', 'acceptance', 'confidence',
]
const text = (value) => typeof value === 'string' && value.trim() !== ''
const object = (value, allowed) =>
  value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every((key) => allowed.includes(key))
const matches = (a, b) => a.from === b.from && a.action === b.action && a.to === b.to
const media = (step) => [
  step.before, step.after, step.clip, ...(step.previewFrames ?? []).map((frame) => frame.src),
].filter(Boolean)

export function reviewAssets(packet) {
  const names = new Set([packet.state.image, ...packet.neighbors.map((s) => s.image)])
  for (const edge of packet.edges) for (const name of media(edge)) names.add(name)
  for (const journey of packet.journeys)
    for (const step of journey.steps) for (const name of media(step)) names.add(name)
  return names
}

function finding(item, packet) {
  // Existing textual findings are retained as comments without a verification claim.
  if (typeof item === 'string') return item
  if (!object(item, fields) || !severities.includes(item.severity) || !text(item.title))
    throw Error('Invalid structured finding')
  const { status = 'unverified', state, edge, journey, evidence = [], confidence } = item
  if (!['verified', 'unverified'].includes(status) || !Array.isArray(evidence) ||
      (state !== undefined && !text(state)) ||
      (item.detail !== undefined && !text(item.detail)) ||
      (item.acceptance !== undefined && !text(item.acceptance)) ||
      (item.reproduce !== undefined && (!Array.isArray(item.reproduce) || !item.reproduce.every(text))) ||
      (confidence !== undefined && (!Number.isFinite(confidence) || confidence < 0 || confidence > 1)))
    throw Error('Invalid finding details')

  let step
  if (edge !== undefined) {
    if (!object(edge, ['from', 'action', 'to']) || ![edge.from, edge.action, edge.to].every(text))
      throw Error('Invalid finding edge')
    step = packet.edges.find((e) => matches(edge, e))
    if (!step) throw Error('Finding references an unrelated edge')
  }
  if (journey !== undefined) {
    if (!object(journey, ['id', 'step']) || !text(journey.id) || !Number.isSafeInteger(journey.step) ||
        journey.step < 1) throw Error('Invalid finding journey')
    const session = packet.journeys.find((j) => j.id === journey.id)
    const observation = session?.steps[journey.step - 1]
    if (!observation || (step && !matches(step, observation))) throw Error('Finding references an unrelated journey step')
    // Isolated and continuous measurements may have different visual outcomes.
    step = observation
  }
  const target = step ?? [packet.state, ...packet.neighbors].find((s) => s.id === (state ?? packet.state.id))
  if (!target || (step && state !== undefined && state !== step.from && state !== step.to))
    throw Error('Finding references an unrelated state')
  const files = new Set(step ? media(step) : [target.image])
  for (const file of evidence) if (!text(file) || !files.has(file)) throw Error('Unrelated finding evidence')
  if (status === 'verified' && (target.verified !== true || !evidence.length))
    throw Error('A verified finding requires matching verified evidence')
  return { ...item, status }
}

export function checkedFindings(items, packet) {
  if (!Array.isArray(items)) throw Error('Expected an array of findings')
  return Array.from(structuredClone(items), (item) => finding(item, packet))
}
