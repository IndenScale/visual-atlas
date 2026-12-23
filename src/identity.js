import { fingerprint, idOK } from './contract.js'

export function identityPolicy(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['fields', 'structure', 'route'].includes(key)))
    throw Error('Invalid exploration identity policy')
  const { fields = [], structure = false, route = false } = value
  if (!Array.isArray(fields) || !fields.every(idOK) || new Set(fields).size !== fields.length ||
      typeof structure !== 'boolean' || typeof route !== 'boolean')
    throw Error('Invalid exploration identity fields or options')
  return { fields: [...fields].sort(), structure, route }
}

// Serialized into the page. Return digests only. No DOM text, control values,
// class names, URLs, exception messages or business values leave this function.
export async function readSignals({ fields, structure, route }) {
  async function digest(value) {
    const bytes = new TextEncoder().encode(JSON.stringify(value))
    const hash = await crypto.subtle.digest('SHA-256', bytes)
    return Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('')
  }
  const signals = {}
  try {
    if (fields.length) {
      const data = await window.atlasDiscriminators()
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error()
      signals.business = await digest(fields.map(key => {
        if (!Object.hasOwn(data, key)) throw Error()
        const value = data[key]
        if (value !== null && typeof value !== 'string' && typeof value !== 'boolean' && !Number.isFinite(value))
          throw Error()
        return [key, value]
      }))
    }
    if (structure) {
      const selector = 'main,nav,form,dialog,table,section,a,button,select,textarea,input,[role]'
      const roles = new Set(['dialog', 'alert', 'navigation', 'button', 'link', 'tab', 'tablist',
        'tabpanel', 'list', 'listitem', 'grid', 'row', 'checkbox', 'radio', 'switch', 'status'])
      const shape = Array.from(document.querySelectorAll(selector), element => {
        const role = element.getAttribute('role')
        const parent = element.parentElement?.closest(selector)
        return [element.localName, parent?.localName, roles.has(role) ? role : null,
          element.hidden, element.matches(':disabled,[aria-disabled="true"]'),
          element.matches(':checked,[aria-checked="true"]'),
          element.matches('[aria-expanded="true"]'), element.matches('[aria-selected="true"]')]
      })
      signals.structure = await digest(shape)
    }
    if (route) signals.route = await digest(location.pathname)
  } catch {
    throw Error('Missing or invalid exploration identity signals')
  }
  return signals
}

export function identityDigests(actions, signals = {}, policy) {
  const expected = ['business', 'structure', 'route'].filter(key =>
    key === 'business' ? policy.fields.length : policy[key])
  if (!signals || Object.keys(signals).length !== expected.length ||
      expected.some(key => typeof signals[key] !== 'string' || !/^[a-f0-9]{64}$/.test(signals[key])))
    throw Error('Invalid exploration identity digest')
  return { ...signals, actions: fingerprint(actions) }
}

export function identitySignature(actions, signals, policy) {
  return fingerprint(identityDigests(actions, signals, policy))
}

export function difference(first, other) {
  for (const key of ['business', 'structure', 'route', 'actions'])
    if (first.digests[key] !== other.digests[key]) return key
  if (first.businessId !== other.businessId || first.appTheme !== other.appTheme) return 'outcome'
}
