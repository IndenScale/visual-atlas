import { realpath } from 'node:fs/promises'
import { relative, resolve } from 'node:path'
import { digest, fingerprint, hashInputs } from './contract.js'

// Only the built-in responders report every lookup, including misses before a
// fallback. Wrapping one in arbitrary host code loses that guarantee.
const responders = new WeakMap()
export function outputApplication(root, policy, application, bundle) {
  responders.set(application, { root, policy, bundle })
  return application
}

export async function outputScope(application, inputs, cache, incremental = true) {
  if (typeof incremental !== 'boolean') throw Error('Expected incremental to be a boolean')
  const responder = responders.get(application)
  if (!responder) return { globalInputs: inputs }
  const { root, policy } = responder
  // A low-level caller can supply a responder for a different directory.
  // Keep that directory covered even when it cannot be scoped.
  if (!inputs.length || await realpath(inputs[0]) !== root)
    return { policy, globalInputs: [root, ...inputs] }
  if (!cache || !incremental) return { policy, globalInputs: inputs }
  return { policy, globalInputs: inputs.slice(1), site: { ...responder, directory: inputs[0] } }
}

export function resolveStateInputs(inputs = {}, root = process.cwd()) {
  if (!inputs || typeof inputs !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(inputs)))
    throw Error('Expected stateInputs to map declared states to file lists')
  return Object.fromEntries(Object.entries(inputs).map(([id, files]) => {
    if (!Array.isArray(files) || !files.length || files.some(f => typeof f !== 'string' || !f))
      throw Error('Expected non-empty stateInputs file list for ' + id)
    return [id, files.map(file => resolve(root, file))]
  }))
}

export async function stateVersions(inputs, scenarios) {
  const ids = new Set(scenarios.map(s => s.id))
  const hashes = new Map()
  const versions = new Map()
  for (const [id, files] of Object.entries(resolveStateInputs(inputs))) {
    if (!ids.has(id)) throw Error('Unknown state in stateInputs: ' + id)
    const items = []
    for (const path of files) {
      if (!hashes.has(path)) hashes.set(path, await hashInputs([path]))
      items.push([path, hashes.get(path)])
    }
    versions.set(id, fingerprint(items))
  }
  return versions
}

// Fold aliases for negative lookups on case-insensitive volumes, but include
// exact spelling in the value so that a case-only rename always invalidates.
const pathKey = name => fingerprint(['path', name.normalize('NFC').toLowerCase()])

export async function outputSnapshot(site, endpoints) {
  const files = new Map()
  const build = await hashInputs([site.directory], (path, hash) => {
    const name = relative(site.directory, path)
    const key = pathKey(name)
    files.set(key, files.has(key) ? null : { name, hash })
  })
  const revision = fingerprint([build, endpoints.revision])
  const logical = new Map()
  const bundle = site.bundle
  if (bundle && [...bundle.nodes].every(([name, node]) => {
    const file = files.get(pathKey(name))
    return file?.name === name && file.hash === node.hash
  })) {
    for (const [name, item] of bundle.graph) {
      files.get(pathKey(name)).logical = item
      logical.set(item.key, item.signature)
    }
  }
  const traces = new WeakMap()
  function signature(key) {
    if (endpoints.signatures.has(key)) return ['endpoint', endpoints.signatures.get(key)]
    if (logical.has(key)) return ['vite', logical.get(key)]
    const file = files.get(key)
    if (file === null) return ['ambiguous', revision]
    return file ? [file.name, file.hash] : null
  }
  function fallback(job) {
    const trace = traces.get(job)
    if (!trace) return 'no-requests'
    if (trace.pending) return 'pending'
    return trace.failure ?? (!trace.keys.size ? 'untracked' : undefined)
  }
  return {
    revision, build,
    viteGraph: logical.size > 0,
    fallback,
    request(job, request, resourceType) {
      let trace = traces.get(job)
      if (!trace) {
        trace = { keys: new Set(), pending: 0 }
        traces.set(job, trace)
      }
      trace.pending++
      let visited = false, served
      function observe(path, kind) {
        const name = relative(site.root, path)
        const key = pathKey(name)
        const file = files.get(key)
        const expected = file === undefined ? 'missing' : file?.hash ? 'file' : 'directory'
        if (file === null || kind !== expected || (file && name !== file.name)) trace.failure = 'ambiguous'
        if (kind === 'file') served = file
        visited = true
        const logical = file?.logical
        trace.keys.add(logical && logical.kind === resourceType && request.method === 'GET' ? logical.key : key)
      }
      observe.endpoint = item => {
        served = item
        visited = true
        trace.keys.add(item.key)
      }
      observe.finish = (status, bytes) => {
        trace.pending--
        if (!visited || (status === 200 && !served)) trace.failure ??= 'untracked'
        if (served && request.method === 'GET' && digest(bytes) !== served.hash)
          throw Error('Build inputs changed during capture')
      }
      return observe
    },
    resources(job) {
      return fallback(job) ? 'all' : [...traces.get(job).keys].sort()
    },
    // A receipt identifies changed dependency classes without retaining
    // source paths, URLs, response bodies or the sequence specification.
    proof(resources) {
      if (resources === 'all') return [{ kind: 'build', revision }]
      return resources.map(key => {
        const file = files.get(key)
        const kind = endpoints.signatures.has(key) ? 'endpoint' : logical.has(key) ? 'vite' :
          file === undefined ? 'missing' : file === null ? 'ambiguous' : file.hash ? 'file' : 'directory'
        return { key, kind, revision: fingerprint(signature(key)) }
      })
    },
    // Only opaque IDs from the previous receipt participate in a lookup.
    // Never resolve a cached filename or reissue an application request.
    key(base, resources) {
      if (resources === 'all') return fingerprint([base, 'all', revision])
      if (!Array.isArray(resources) || !resources.length ||
          !resources.every(key => typeof key === 'string' && /^[0-9a-f]{64}$/.test(key))) return
      return fingerprint([base, resources.map(key => [key, signature(key)])])
    },
  }
}
