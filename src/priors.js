import { z } from 'zod'
import { resolve } from 'node:path'
import { digest, journeyPlans } from './contract.js'
import { groupSpec, id, keyOf, target } from './slices.js'
import { catalogBytes, storyVariants, tokenThemes } from './catalog.js'
import { resolveStateInputs } from './dependencies.js'

const local = z.string().regex(/\S/).refine(s => !/^[a-z][\w+.-]*:|^\/\//i.test(s) && !s.includes('\0'))
const source = { file: local, version: id }
const select = z.array(id).min(1).max(4096).optional()
const coordinate = { theme: id.optional(), story: id.optional() }
const comparison = groupSpec.omit({ members: true }).extend({
  by: z.enum(['variant', 'theme']), component: id.optional(), ...coordinate,
})
const settings = z.strictObject({
  tokens: z.strictObject({
    ...source, modifier: id.optional(), themes: select, aliases: z.record(id, id).optional(),
    renderInputs: z.record(id, z.array(local).min(1)).optional(),
  }).optional(),
  storybook: z.strictObject({ ...source, titles: select }).optional(),
  mappings: z.array(z.strictObject({ ...coordinate, target })).max(4096).default([]),
  groups: z.array(comparison).max(4096).default([]),
  requireAll: z.boolean().default(false),
})

export function resolvePriors(input, root = process.cwd()) {
  const result = settings.safeParse(input)
  if (!result.success) throw Error('Invalid planning.priors at ' + result.error.issues[0].path.join('.'))
  const config = result.data
  if (!config.tokens && !config.storybook) throw Error('Expected a token or Storybook catalog')
  for (const source of [config.tokens, config.storybook])
    if (source) source.file = resolve(root, source.file)
  if (config.tokens?.renderInputs)
    config.tokens.renderInputs = resolveStateInputs(config.tokens.renderInputs, root)
  return config
}

const key = ({ theme, story }) => JSON.stringify([theme, story])
const relation = ({ by, component, theme, story }) => JSON.stringify([by, component, theme, story])
const handle = target => JSON.stringify(keyOf(target))

// The target must have been declared and authorized independently. In
// particular a matching route, story ID or isolated edge is not a journey.
function destinations(states, transitions, journeys, mappings) {
  const points = new Map(states.map(s => [handle({ state: s.id }), s]))
  const byId = new Map(states.map(s => [s.id, s]))
  for (const edge of transitions) points.set(handle(edge), byId.get(edge.to))
  const needed = new Set(mappings.flatMap(m => m.target.journey ?? []))
  const paths = journeyPlans(byId, transitions, journeys.filter(j => needed.has(j.id)))
  for (const { journey, steps } of paths) steps.forEach((edge, i) =>
    points.set(handle({ journey: journey.id, step: i + 1 }), byId.get(edge.to)))
  return points
}

export function planPriors(input, states, transitions, journeys, existing, forced, blocked) {
  const { tokens, storybook, mappings, groups, requireAll } = resolvePriors(input)
  const catalog = tokens && tokenThemes(tokens)
  const index = storybook && storyVariants(storybook)
  const themes = catalog?.rows ?? [], stories = index?.rows ?? []
  const sources = [catalog?.source, index?.source].filter(Boolean)
  if ((themes.length || 1) * (stories.length || 1) > 4096)
    throw Error('Limit design candidates to 4096 with themes or titles')
  const themeIds = new Set(themes.map(t => t.id))
  for (const id of [...Object.keys(tokens?.renderInputs ?? {}), ...Object.keys(tokens?.aliases ?? {})])
    if (!themeIds.has(id)) throw Error('Unknown render theme')

  const bindings = new Map(mappings.map(m => [key(m), m.target]))
  if (bindings.size !== mappings.length) throw Error('Duplicate design mapping')
  const points = destinations(states, transitions, journeys, mappings)
  const candidates = [], unmapped = [], relations = new Map(), targets = new Set()
  const add = (selector, row) => {
    const id = relation(selector)
    if (!relations.has(id)) relations.set(id, { ...selector, candidates: [] })
    relations.get(id).candidates.push(row)
  }
  for (const theme of catalog ? themes : [null]) for (const story of index ? stories : [null]) {
    const ref = { ...(theme && { theme: theme.id }), ...(story && { story: story.id }) }
    const target = bindings.get(key(ref))
    const row = { ...ref, status: target ? 'planned' : 'unmapped' }
    if (target) {
      bindings.delete(key(ref))
      const state = points.get(handle(target))
      if (!state) throw Error('Unknown or undeclared design target')
      if (theme) {
        const expected = Object.hasOwn(tokens.aliases ?? {}, theme.id) ? tokens.aliases[theme.id] : theme.id
        if (expected !== (state.appTheme ?? state.theme)) throw Error('Mapped target has a different theme')
      }
      const identity = JSON.stringify([story?.component, keyOf(target)])
      if (targets.has(identity)) throw Error('Different variants of one component need distinct observations')
      targets.add(identity)
      Object.assign(row, { target, destination: state.id })
      if (requireAll && target.journey) forced.add(target.journey)
    } else unmapped.push(ref)
    candidates.push(row)
    if (story) add({ by: 'variant', component: story.component, ...(theme && { theme: theme.id }) }, row)
    if (theme) add({ by: 'theme', ...(story && { story: story.id }) }, row)
  }
  if (bindings.size) throw Error('Design mapping outside selected catalogs')
  if (requireAll && unmapped.length) blocked.push({ reason: 'unmapped-design-candidates', count: unmapped.length })

  const ids = new Set((existing ?? []).map(group => group.id))
  const published = []
  for (const group of groups) {
    const { id, task, fixed, varying } = group
    if (ids.has(id)) throw Error('Duplicate comparison group')
    ids.add(id)
    const members = relations.get(relation(group))?.candidates
    if (!members || members.length < 2 || members.length > 64)
      throw Error('Expected a design comparison with 2 to 64 candidates')
    if (members.some(m => !m.target)) {
      blocked.push({ id, reason: 'unmapped-design-comparison' })
      continue
    }
    for (const { target } of members) if (target.journey) forced.add(target.journey)
    published.push({ id, task, fixed, varying, members: members.map(m => m.target) })
  }
  const comparisons = [...relations.values()].filter(r => r.candidates.length > 1)
    .map(({ candidates, ...selector }) => ({ ...selector, members: candidates.map(({ theme, story }) =>
      ({ ...(theme && { theme }), ...(story && { story }) })) }))
  return { sources, themes, stories, candidates, unmapped, comparisons, groups: published }
}

// Keep engineering provenance local. A public comparison contains only the
// caller's task, comparison dimensions and real graph targets.
export const priorPlan = Symbol('priorPlan')
export const checkCatalogs = Symbol('checkCatalogs')

export function applyPriors(options, report) {
  const config = resolvePriors(options.planning.priors)
  const files = new Map(Object.entries(resolveStateInputs(options.stateInputs)))
  for (const row of report.candidates) {
    const inputs = config.tokens?.renderInputs
    if (!row.target || !inputs || !Object.hasOwn(inputs, row.theme)) continue
    const old = files.get(row.destination) ?? []
    files.set(row.destination, [...new Set([...old, ...inputs[row.theme]])])
  }
  const existing = options.groups ?? options.publishOptions?.groups ?? []
  if (report.groups.length) options.groups = [...existing, ...report.groups]
  options.stateInputs = Object.fromEntries(files)
  options[priorPlan] = {
    report,
    check() {
      for (const { kind, sha256 } of report.sources)
        if (digest(catalogBytes(config[kind].file, kind)) !== sha256)
          throw Error('Design catalog changed during capture')
    },
  }
}

export function linkPriors(report, graph) {
  const records = new Map(graph.states.map(s => [handle({ state: s.id }), s]))
  for (const edge of graph.edges) records.set(handle(edge), edge)
  for (const journey of graph.journeys) journey.steps.forEach((step, i) =>
    records.set(handle({ journey: journey.id, step: i + 1 }), step))
  const candidates = report.candidates.map(row => {
    if (row.status !== 'planned') return row
    const record = records.get(handle(row.target))
    if (!record?.verified || !record.observationId || (record.to ?? record.id) !== row.destination)
      throw Error('Missing host observation for mapped design target')
    return { ...row, status: 'observed', observationId: record.observationId }
  })
  return { ...report, candidates }
}
