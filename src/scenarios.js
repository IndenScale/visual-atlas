import { browserConditions, browserFields, conditionFields, coordinate, idOK } from './contract.js'

const conditions = new Set([...browserFields, ...conditionFields])
const value = (item, fallback) => item === undefined ? fallback : item

export function browserDefaults(options) {
  return {
    pixelRatio: value(options.pixelRatio, 2), touch: value(options.touch, false),
    theme: value(options.theme, 'light'), locale: value(options.locale, 'zh-CN'),
    timezoneId: value(options.timezoneId, 'Asia/Shanghai'), reducedMotion: value(options.reducedMotion, false),
  }
}

function normalize(state, defaults) {
  const resolved = { ...state }
  for (const key of Object.keys(defaults)) resolved[key] = value(state[key], defaults[key])
  const { width, height, pixelRatio, touch, theme, locale, timezoneId, reducedMotion } = resolved
  if (![width, height].every(n => Number.isSafeInteger(n) && n > 0 && n <= 16384))
    throw Error('Invalid viewport: ' + state.id)
  if (!Number.isFinite(pixelRatio) || pixelRatio <= 0 || pixelRatio > 8 ||
      width * height * pixelRatio * pixelRatio > 64e6 ||
      !Number.isInteger(width * pixelRatio) || !Number.isInteger(height * pixelRatio))
    throw Error('Unsupported pixel size: ' + state.id)
  if (typeof touch !== 'boolean' || typeof reducedMotion !== 'boolean' || !['light', 'dark'].includes(theme))
    throw Error('Invalid scenario touch, reducedMotion or theme')
  try {
    if (!idOK(locale) || !idOK(timezoneId)) throw Error()
    const [canonical] = Intl.getCanonicalLocales(locale)
    if (!Intl.DateTimeFormat.supportedLocalesOf([canonical]).length) throw Error()
    resolved.locale = canonical
    resolved.timezoneId = new Intl.DateTimeFormat('en', { timeZone: timezoneId }).resolvedOptions().timeZone
  } catch {
    throw Error('Invalid or unsupported scenario locale or timezoneId')
  }
  resolved.businessId = value(state.businessId, state.id)
  resolved.scenarioId = coordinate(resolved).id
  return resolved
}

// New configurations declare coordinates once. Legacy configurations keep
// the same graph handles, preparation parameters and explicitly chosen scope.
export function resolveScenarios(options) {
  const { scenarios, states } = options
  if (!Array.isArray(scenarios) || !scenarios.length) throw Error('No required states or scenarios')
  const defaults = browserDefaults(options)
  if (states === undefined) return scenarios.map(s => normalize(s, defaults))
  if (!Array.isArray(states) || !states.length) throw Error('No required states')
  const contexts = new Map()
  for (const scenario of scenarios) {
    if (!idOK(scenario?.id) || contexts.has(scenario.id)) throw Error('Missing or duplicate scenario id')
    if (Object.keys(scenario).some(key => key !== 'id' && !conditions.has(key)))
      throw Error('Unknown scenario field. Put routes and preparation parameters on states.')
    const { id, businessId, scenarioId, ...context } = normalize(scenario, defaults)
    contexts.set(id, context)
  }
  return states.map(state => {
    if (!contexts.has(state?.scenario)) throw Error('Unknown scenario for state')
    if (Object.keys(state).some(key => conditions.has(key)))
      throw Error('Declare browser and host conditions on the referenced scenario')
    return normalize({ ...state, ...contexts.get(state.scenario) }, defaults)
  })
}

// Direct archive clients use the same normalization. A discovered state has
// the entry's session conditions, not necessarily the entry's business role.
export function archiveScenarios(scenarios, environment) {
  const defaults = browserDefaults({
    ...environment, pixelRatio: environment.devicePixelRatio, timezoneId: environment.zone,
  })
  const entries = new Map()
  for (const state of scenarios)
    if (!state.discovered) entries.set(state.id, normalize(state, defaults))
  return scenarios.map(state => {
    if (!state.discovered) return entries.get(state.id)
    const entry = entries.get(state.discoveryEntry)
    if (!entry?.entry) throw Error('Invalid discovery entry')
    return { ...normalize({ ...browserConditions(entry), ...state }, defaults), scenarioId: entry.scenarioId }
  })
}

export function assertEnvironment(expected, actual) {
  for (const key of browserFields) {
    if (expected[key] === undefined || actual?.[key] !== expected[key]) {
      const error = Error('Browser environment mismatch: ' + key)
      error.environmentMismatch = true
      throw error
    }
  }
}
