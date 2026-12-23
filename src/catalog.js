// Design catalogs are local planning inputs. Only read the named JSON file.
// Never resolve $ref, importPath, parameters or play functions.
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import { digest, idOK } from './contract.js'

const fileLimit = 16 * 1024 * 1024
const isObject = x => x !== null && typeof x === 'object' && !Array.isArray(x)
const sorted = items => items.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

function localFile(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || !info.size || info.size > fileLimit) throw Error('Invalid catalog file')
    const bytes = Buffer.allocUnsafe(info.size)
    for (let offset = 0; offset < bytes.length;) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset)
      if (!n) throw Error('Incomplete catalog file')
      offset += n
    }
    const end = fstatSync(fd)
    if (end.size !== info.size || end.mtimeMs !== info.mtimeMs) throw Error('Catalog changed while reading')
    return bytes
  } finally { closeSync(fd) }
}

export function catalogBytes(file, kind) {
  try { return localFile(file) }
  catch { throw Error('Expected a readable local ' + kind + ' JSON file (maximum 16 MiB)') }
}

function read(source, kind) {
  const bytes = catalogBytes(source.file, kind)
  let json
  try { json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
  catch { throw Error('Invalid ' + kind + ' JSON') }
  return { json, source: { kind, version: source.version, sha256: digest(bytes) } }
}

function select(items, filter, field, kind) {
  if (new Set(items.map(x => x.id)).size !== items.length)
    throw Error('Duplicate ' + kind + ' ID')
  const wanted = new Set(filter)
  const rows = filter ? items.filter(x => wanted.has(x[field])) : items
  if (!rows.length || (filter && (wanted.size !== filter.length ||
      new Set(rows.map(x => x[field])).size !== wanted.size)))
    throw Error('Empty or unknown ' + kind + ' selection')
  return sorted(rows)
}

export function tokenThemes(config) {
  const { json, source } = read(config, 'tokens')
  let themes
  if (isObject(json?.modifiers)) {
    const name = config.modifier ?? 'theme'
    const contexts = Object.hasOwn(json.modifiers, name) && json.modifiers[name]?.contexts
    if (!isObject(contexts) || Object.values(contexts).some(v => !Array.isArray(v)))
      throw Error('Expected Design Tokens modifier contexts')
    source.format = 'resolver'
    source.modifier = name
    themes = Object.keys(contexts)
  } else {
    if (config.modifier !== undefined) throw Error('A modifier requires a Design Tokens resolver')
    themes = Array.isArray(json) ? json : json?.$themes ?? json?.themes
    source.format = 'themes'
  }
  if (!Array.isArray(themes)) throw Error('Expected a Design Tokens theme list')
  const rows = themes.map(theme => {
    const record = typeof theme === 'string' ? { name: theme } : theme
    const id = record?.id ?? record?.name
    const name = record?.name ?? id
    if (!isObject(record) || !idOK(id) || !idOK(name)) throw Error('Invalid Design Tokens theme')
    return { id, name }
  })
  return { source, rows: select(rows, config.themes, 'id', 'theme') }
}

// Storybook lists stories, not live component state. Treat the story name
// and explicit interaction tags as suggestions, never as observed actions.
function hints(item, name) {
  const tags = item.tags ?? []
  if (!Array.isArray(tags) || tags.some(tag => typeof tag !== 'string'))
    throw Error('Invalid Storybook tags')
  const states = new Set()
  for (const tag of [name, ...tags]) {
    const match = /^(?:state:|interaction:)?(default|hover|focus|focused|active|pressed|selected|disabled|loading|error|success|empty|checked|expanded|collapsed)$/i.exec(tag)
    if (match) states.add(match[1].toLowerCase())
  }
  return [...states].sort()
}

export function storyVariants(config) {
  const { json, source } = read(config, 'storybook')
  const legacy = json?.v === 3
  const entries = legacy ? json.stories : json?.entries
  if (![3, 4, 5].includes(json?.v) || !isObject(entries)) throw Error('Unsupported Storybook index')
  source.format = 'storybook-v' + json.v
  const stories = []
  for (const [id, item] of Object.entries(entries)) {
    if (!isObject(item)) throw Error('Invalid Storybook entry')
    if (item.type === 'docs' || (legacy && item.parameters?.docsOnly === true)) continue
    const component = item.title ?? (legacy && item.kind)
    const name = item.name ?? (legacy && item.story)
    if ((!legacy && item.type !== 'story') || (legacy && item.type && item.type !== 'story') ||
        !idOK(id) || item.id !== id || !idOK(component) || !idOK(name))
      throw Error('Invalid Storybook story')
    stories.push({ id, component, name, interactions: hints(item, name) })
  }
  return { source, rows: select(stories, config.titles, 'component', 'Storybook component') }
}
