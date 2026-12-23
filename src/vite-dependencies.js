import { posix } from 'node:path'
import { parse as parseHTML } from 'parse5'
import { digest, fingerprint } from './contract.js'

// An explicit host contract permits treating emitted hashes as opaque import
// addresses. Only rewrite references that can be attributed to bundle nodes.
// No files are written, served differently or inferred from cache contents.
function identity(item) {
  const { fileName, preliminaryFileName, facadeModuleId, moduleIds } = item
  if (item.type === 'chunk') {
    const parts = preliminaryFileName?.split(/!~\{[\w$]+\}~/)
    const hashed = parts?.length === 2 && fileName.startsWith(parts[0]) && fileName.endsWith(parts[1]) &&
      /^[\w-]+$/.test(fileName.slice(parts[0].length, fileName.length - parts[1].length))
    return fingerprint(['chunk', hashed ? parts : fileName, facadeModuleId || moduleIds, item.isEntry])
  }
  if (fileName.endsWith('.css') && item.originalFileNames?.length)
    return fingerprint(['css', fileName.replace(/-[\w-]{8}\.css$/, '.css'), item.originalFileNames])
  return fingerprint(['asset', fileName])
}

function replaceRefs(code, spans) {
  const parts = []
  let previous = 0
  for (const [start, end, key] of spans.sort(([a], [b]) => a - b)) {
    if (start < previous || end <= start || end > code.length) throw Error('Ambiguous bundle reference')
    parts.push(code.slice(previous, start), key)
    previous = end
  }
  parts.push(code.slice(previous))
  return fingerprint(parts)
}

function moduleSignature(item, nodes, parse) {
  const { fileName, code, imports, dynamicImports } = item
  const links = new Set([...imports, ...dynamicImports])
  const spans = []
  if (links.size) {
    const stack = [parse(code)]
    while (stack.length) {
      const node = stack.pop()
      if (['ImportExpression', 'ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration'].includes(node.type)
          && node.source) {
        const { start, end } = node.source
        const raw = code.slice(start, end)
        const path = raw.slice(1, -1)
        if (!['"', "'", '`'].includes(raw[0]) || raw[0] !== raw.at(-1) ||
            !/^\.{1,2}\/[\w./-]+$/.test(path)) continue
        const name = posix.join(posix.dirname(fileName), path)
        if (links.has(name) && nodes.has(name))
          spans.push([end - 1 - posix.basename(path).length, end - 1, nodes.get(name).key])
        continue
      }
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) {
          for (const child of value) if (child?.type) stack.push(child)
        } else if (value?.type) stack.push(value)
      }
    }
    // Vite also embeds filenames in a generated lazy-preload table. Match
    // only its known prologue. Other strings, even identical URLs, stay exact.
    const table = /^const __vite__mapDeps=\(i,m=__vite__mapDeps,d=\(m\.f\|\|\(m\.f=(\[[^\n\]]*\])\)\)\)=>i\.map\(i=>d\[i\]\);/.exec(code)
    if (table) {
      const start = table[0].indexOf(table[1])
      const keys = JSON.parse(table[1]).map(name => nodes.get(name)?.key)
      if (keys.every(Boolean)) spans.push([start, start + table[1].length, keys])
    }
  }
  return fingerprint([replaceRefs(code, spans), item.moduleIds, item.exports])
}

function documentSignature(item, nodes, base) {
  const code = item.source
  if (typeof code !== 'string') return digest(code)
  const spans = []
  const stack = [parseHTML(code, { sourceCodeLocationInfo: true })]
  while (stack.length) {
    const node = stack.pop()
    for (const child of node.childNodes ?? []) stack.push(child)
    if (node.tagName === 'base') return digest(code)
    const attr = key => node.attrs?.find(a => a.name === key)?.value
    const key = node.tagName === 'script' && attr('type') === 'module' ? 'src'
      : node.tagName === 'link' && attr('rel') === 'modulepreload' ? 'href' : null
    const url = key && attr(key)
    if (!url || !/^[\w./-]+$/.test(url)) continue
    const name = base === './' || !base
      ? !url.startsWith('/') && posix.join(posix.dirname(item.fileName), url)
      : url.startsWith(base) && url.slice(base.length)
    const ref = nodes.get(name)
    if (ref?.type !== 'chunk') continue
    const { startOffset, endOffset } = node.sourceCodeLocation.attrs[key]
    if (code.slice(startOffset, endOffset) !== key + '="' + url + '"') continue
    spans.push([endOffset - 1 - posix.basename(url).length, endOffset - 1, ref.key])
  }
  return replaceRefs(code, spans)
}

export function viteGraph(bundle, parse, base) {
  try {
    const nodes = new Map()
    const keys = new Set()
    for (const item of Object.values(bundle)) {
      const key = identity(item)
      if (keys.has(key) || nodes.has(item.fileName)) return
      keys.add(key)
      nodes.set(item.fileName, { key, type: item.type, hash: digest(item.code ?? item.source) })
    }
    const graph = new Map()
    for (const item of Object.values(bundle)) {
      const node = nodes.get(item.fileName)
      if (item.type === 'chunk') {
        node.content = moduleSignature(item, nodes, parse)
        node.links = [
          ...item.imports,
          ...(item.viteMetadata?.importedCss ?? []),
          ...(item.viteMetadata?.importedAssets ?? []),
        ]
        if (node.links.some(name => !nodes.has(name))) return
      } else if (item.fileName.endsWith('.html')) {
        node.content = documentSignature(item, nodes, base)
      } else if (item.fileName.endsWith('.css')) {
        node.content = node.hash
      }
    }
    // Static imports, styles and emitted assets belong to their importing
    // chunk. Dynamic children enter a session only when Chrome requests them.
    for (const [name, node] of nodes) {
      if (!node.content) continue
      const closure = new Map()
      const stack = [node]
      while (stack.length) {
        const child = stack.pop()
        if (closure.has(child.key)) continue
        closure.set(child.key, child.content ?? child.hash)
        for (const link of child.links ?? []) stack.push(nodes.get(link))
      }
      graph.set(name, {
        key: node.key,
        kind: node.type === 'chunk' ? 'script' : name.endsWith('.css') ? 'stylesheet' : 'document',
        signature: fingerprint([...closure]),
      })
    }
    return { graph, nodes }
  } catch {
    // An unsupported parser, output plugin or format must only reduce reuse.
    return
  }
}
