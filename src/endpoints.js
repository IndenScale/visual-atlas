import { lstat, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { digest, fingerprint, idOK } from './contract.js'

function plain(value) {
  return value && typeof value === 'object' && [null, Object.prototype].includes(Object.getPrototypeOf(value))
}

function responseFile(value, root) {
  const item = typeof value === 'string' ? { file: value } : value
  const { file, status = 200, contentType, delayMs = 0 } = item ?? {}
  if (!plain(item) || typeof file !== 'string' || !file ||
      Object.keys(item).some(k => !['file', 'status', 'contentType', 'delayMs'].includes(k)) ||
      !Number.isInteger(status) || !(status === 200 || (status >= 400 && status <= 599)) ||
      !Number.isSafeInteger(delayMs) || delayMs < 0 || delayMs > 60000 ||
      (contentType !== undefined && (typeof contentType !== 'string' || !contentType.trim() || /[\r\n]/.test(contentType))))
    throw Error('Expected an endpoint file with optional contentType, delayMs and 200 or error status')
  return { file: resolve(root, file), contentType, status, delayMs }
}

function plan(value, root) {
  if (!plain(value) || !Object.hasOwn(value, 'sequence')) return responseFile(value, root)
  if (Object.keys(value).length !== 1 || !Array.isArray(value.sequence) ||
      !value.sequence.length || value.sequence.length > 256)
    throw Error('Expected a finite endpoint sequence')
  return { sequence: Array.from(value.sequence, item => responseFile(item, root)) }
}

export function resolveEndpoints(endpoints = {}, root = process.cwd()) {
  if (!plain(endpoints)) throw Error('Expected endpoints to map local paths to response files')
  const routes = []
  for (const [path, value] of Object.entries(endpoints)) {
    if (!path.startsWith('/') || path.includes('//') || /[?#\\\s]/.test(path) ||
        new URL(path, 'http://127.0.0.1').pathname !== path)
      throw Error('Expected a canonical local endpoint path without query or fragment')
    const { byService, background = false, ...rest } = plain(value) ? value : {}
    if ((byService !== undefined && (!plain(byService) || !Object.keys(byService).length)) ||
        typeof background !== 'boolean') throw Error('Invalid endpoint conditions')
    const fallback = typeof value === 'string' ? responseFile(value, root)
      : !Object.keys(rest).length && byService ? {} : plan(rest, root)
    const item = { ...fallback, background }
    if (byService) item.byService = Object.fromEntries(Object.entries(byService).map(([id, choice]) => {
      if (!idOK(id)) throw Error('Invalid endpoint condition')
      return [id, plan(choice, root)]
    }))
    routes.push([path, item])
  }
  return Object.fromEntries(routes)
}

// Hash all alternatives before opening any sessions. A request dependency
// covers its whole selected sequence, even if only its first reply was used.
export async function endpointSnapshot(inputs) {
  const routes = new Map()
  const hashes = new Map()
  const signatures = new Map()
  for (const [path, item] of Object.entries(resolveEndpoints(inputs)).sort()) {
    const choices = new Map()
    const alternatives = Object.entries(item.byService ?? {}).sort()
    if (item.file || item.sequence) alternatives.unshift([null, item])
    for (const [condition, choice] of alternatives) {
      const replies = []
      for (const { file, status, contentType, delayMs } of choice.sequence ?? [choice]) {
        if (!hashes.has(file)) {
          if (!(await lstat(file)).isFile()) throw Error('Expected a regular endpoint file')
          hashes.set(file, digest(await readFile(file)))
        }
        const type = contentType ?? (Bun.file(file).type || 'application/octet-stream')
        replies.push({ file, hash: hashes.get(file), type, status, delayMs })
      }
      const key = fingerprint(['endpoint', path, condition])
      signatures.set(key, fingerprint([replies, item.background]))
      choices.set(condition, { key, replies, background: item.background })
    }
    routes.set(path, choices)
  }
  return {
    signatures,
    policy: fingerprint([...signatures.keys()]),
    revision: fingerprint([...signatures]),
    // The counter belongs to this isolated execution, including all journey
    // steps. Reserve replies before awaiting I/O. HEAD never advances it.
    session(scenario) {
      const counts = new Map()
      return (request, type) => {
        const choices = routes.get(new URL(request.url).pathname)
        if (!choices) return
        if (!['fetch', 'xhr'].includes(type) || !['GET', 'HEAD'].includes(request.method))
          throw Error('Request outside the local endpoint allowance')
        const choice = choices.get(scenario.serviceCondition) ?? choices.get(null)
        if (!choice) throw Error('No authorized local endpoint for this service condition')
        const { key, replies, background } = choice
        const index = counts.get(key) ?? 0
        const head = request.method === 'HEAD'
        if (!head) counts.set(key, index + 1)
        const position = Math.min(index, replies.length - 1)
        const { file, status, hash, type: mime, delayMs } = replies[position]
        return {
          key, hash, background, delayMs, position: position + 1,
          async response(signal) {
            if (delayMs) await delay(delayMs, undefined, { signal })
            const bytes = head ? null : await readFile(file, { signal })
            if (bytes && digest(bytes) !== hash) throw Error('Build inputs changed during capture')
            return new Response(bytes, {
              status, headers: { 'Content-Type': mime, 'Cache-Control': 'no-store' },
            })
          },
        }
      }
    },
  }
}
