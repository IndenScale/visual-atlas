import { readdir, realpath, stat } from 'node:fs/promises'
import { basename, dirname, extname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { outputApplication, resolveStateInputs } from './dependencies.js'
import { resolveEndpoints } from './endpoints.js'
import { resolvePriors } from './priors.js'
import { viteGraph } from './vite-dependencies.js'
import { buildAtlas } from './build.js'
import { fingerprint } from './contract.js'
import { withCaptureSignals } from './signals.js'

// Split only on real path separators. A decoded separator would otherwise be
// able to move a request across the mount or change its relative asset base.
function decodePath(path) {
  if (typeof path !== 'string' || !path.startsWith('/') || path.includes('//') || /%2f/i.test(path))
    return
  try {
    const decoded = decodeURIComponent(path)
    if (/[\\\u0000-\u001f\u007f]/.test(decoded) || decoded.split('/').some(s => s === '.' || s === '..'))
      return
    return decoded
  } catch {
    // A malformed percent escape is a bad client request, not a filesystem path.
  }
}

function mount(base = '/') {
  const path = decodePath(base)
  if (!path || /[?#]/.test(path)) throw Error('Expected a local absolute base path')
  return path.endsWith('/') ? path : path + '/'
}

// Resolve existing parents too, including symlinks to a directory that Vite
// may empty. The output itself need not exist before the first build.
async function canonical(path) {
  try {
    return await realpath(path)
  } catch (err) {
    if (err.code !== 'ENOENT' || dirname(path) === path) throw err
    return resolve(await canonical(dirname(path)), basename(path))
  }
}

function disjoint(a, b, label) {
  const contains = (base, path) => path === base || path.startsWith(base.endsWith(sep) ? base : base + sep)
  if (contains(a, b) || contains(b, a))
    throw Error('Visual Atlas evidence and ' + label + ' must be separate')
}

async function separate(dist, root = '.local/visual-atlas') {
  disjoint(resolve(dist), resolve(root), 'build directories')
  disjoint(await canonical(resolve(dist)), await canonical(resolve(root)), 'build directories')
}

// Vite follows both source and destination links when copying public files.
// Inspect only names and link targets, without opening the files.
async function checkTree(directory, evidence, label) {
  disjoint(directory, evidence, label)
  const site = await canonical(directory)
  const target = await canonical(evidence)
  disjoint(site, target, label)
  const seen = new Set()
  async function visit(dir) {
    if (seen.has(dir)) return
    seen.add(dir)
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const path = resolve(dir, entry.name)
      if (entry.isDirectory()) await visit(path)
      else if (entry.isSymbolicLink()) {
        const link = await realpath(path)
        disjoint(link, target, label)
        if ((await stat(link)).isDirectory()) await visit(link)
      }
    }
  }
  if (await stat(site, { throwIfNoEntry: false })) await visit(site)
}

async function files(directory, base, { spa = false, allowBareBase = false }, bundle) {
  if (typeof allowBareBase !== 'boolean') throw Error('Expected allowBareBase to be a boolean')
  const bare = allowBareBase && base !== '/' ? base.slice(0, -1) : null
  const root = await realpath(directory)
  if (!(await stat(root)).isDirectory()) throw Error('Expected a static output directory')
  const policy = { type: 'site', base, spa, allowBareBase }
  return outputApplication(root, policy, async function application(request, scenario, observe) {
    const head = request.method === 'HEAD'
    if (!head && request.method !== 'GET')
      return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } })
    const url = new URL(request.url)
    const path = decodePath(url.pathname)
    if (!path) return new Response(null, { status: 400 })
    // Some static exports link to the exact mount without its final slash.
    // Keep the browser URL intact for both HEAD probes and GET navigation.
    if (path !== bare && !path.startsWith(base)) return new Response(null, { status: 404 })
    const name = path === bare ? '' : path.slice(base.length)

    async function serve(relative) {
      const candidate = resolve(root, relative)
      let file
      try {
        file = await realpath(candidate)
      } catch (err) {
        if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
          observe?.(candidate, 'missing')
          return
        }
        throw err
      }
      if (file !== root && !file.startsWith(root + sep)) return new Response(null, { status: 403 })
      const exact = (await stat(file)).isFile()
      observe?.(candidate, exact ? 'file' : 'directory')
      if (!exact) return
      const headers = { 'Cache-Control': 'no-store' }
      const body = Bun.file(file)
      headers['Content-Type'] = body.type || 'application/octet-stream'
      return new Response(head ? null : body, { headers })
    }

    // Never substitute the SPA shell for a missing script, image or API call.
    const html = request.headers.get('accept')?.includes('text/html')
    let response
    // Require the canonical slash for directory pages. An HTTP redirect could
    // escape request interception, and an internal rewrite breaks relative URLs.
    if (!name || name.endsWith('/')) response = await serve(name + 'index.html')
    else {
      response = await serve(name)
      if (!response && !extname(name)) response = await serve(name + '.html')
    }
    if (!response && spa && html && !extname(name)) response = await serve('index.html')
    return response ?? new Response(null, { status: 404 })
  }, bundle)
}

export async function staticSiteApplication(dist, { base, allowBareBase } = {}) {
  return files(dist, mount(base), { allowBareBase })
}

async function siteOptions({ dist = 'dist', base, allowBareBase = false, ...config }, spa, bundle) {
  const prefix = mount(base)
  await separate(dist, config.root)
  const { inputs = [], dataRevision } = config
  // String(application) alone does not cover the closure's routing policy.
  return {
    ...config, dist,
    application: config.application ?? await files(dist, prefix, { spa, allowBareBase }, bundle),
    inputs: [...inputs, fileURLToPath(import.meta.url)],
    dataRevision: dataRevision && fingerprint({ dataRevision, prefix, spa, allowBareBase }),
  }
}

export async function staticSite(config) {
  if (config.application != null) throw Error('staticSite supplies its own application')
  return siteOptions(config, false)
}

// Client-side history routing without a Vite build lifecycle.
export async function singlePage(config) {
  if (config.application != null) throw Error('singlePage supplies its own application')
  return siteOptions(config, true)
}

// Frameworks with a Fetch-compatible server entry run in-process. Returning
// null delegates an asset request to the same strict static mount used by SSG.
export async function serverApp({ handle, ...config }) {
  if (typeof handle !== 'function') throw Error('Expected a local serverApp handle function')
  const site = await staticSite(config)
  return {
    ...site,
    dataRevision: site.dataRevision && fingerprint([site.dataRevision, String(handle)]),
    async application(request, scenario) {
      const response = await handle(request, scenario)
      if (response === null) return site.application(request)
      if (!(response instanceof Response)) throw Error('Expected a local Response or null for static files')
      return response
    },
  }
}

// Void may prerender HTML after the client environment has finished.
// Run this adapter from the final CLI step, not a client closeBundle hook.
export async function voidApp({
  mode = 'static', dist = 'dist/client', serverDir = 'dist/ssr', app, ...config
}) {
  if (mode === 'server') {
    if (typeof app?.fetch !== 'function') throw Error('Void server capture requires a local app.fetch')
    await separate(serverDir, config.root)
    disjoint(await realpath(dist), await realpath(serverDir), 'Void server and client directories')
    const assets = await staticSiteApplication(dist, config)
    return serverApp({
      ...config, dist, inputs: [...(config.inputs ?? []), serverDir],
      handle: request => app.fetch(request, { ASSETS: { fetch: assets } }),
    })
  }
  if (app != null) throw Error('Void app.fetch requires server mode')
  if (mode === 'static') return staticSite({ ...config, dist })
  if (mode === 'spa') return singlePage({ ...config, dist })
  throw Error('Expected Void mode static, spa or server')
}

async function disposeHosts(config, extra, errors = []) {
  const called = new Set()
  for (const owner of [extra, config]) {
    try {
      const dispose = owner?.dispose
      if (dispose == null || called.has(dispose)) continue
      called.add(dispose)
      await dispose.call(owner)
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length) throw new AggregateError(errors, 'Atlas host cleanup failed', { cause: errors[0] })
}

async function captureVite(config, configure, vite, { dist, evidence, bundle }, shutdown) {
  const { root } = vite
  const base = vite.base === './' || vite.base === '' ? '/' : vite.base
  let extra, atlas
  try {
    const signal = config.signal ? AbortSignal.any([config.signal, shutdown]) : shutdown
    signal.throwIfAborted()
    extra = await configure?.({ root, base, dist, signal })
    const options = {
      ...config, ...extra,
      signal: extra?.signal ? AbortSignal.any([signal, extra.signal]) : signal,
    }
    options.signal.throwIfAborted()
    if (options.planning?.priors !== undefined)
      options.planning = { ...options.planning, priors: resolvePriors(options.planning.priors, root) }
    if (options.policy?.inputs !== undefined)
      options.policy = { ...options.policy, inputs: options.policy.inputs.map(file => resolve(root, file)) }
    if (resolve(root, options.root ?? '.local/visual-atlas') !== evidence)
      throw Error('Declare the evidence root in the first argument to viteAtlas')
    if (options.dist != null && resolve(root, options.dist) !== dist)
      throw Error('Visual Atlas dist must match the Vite output directory')
    if (options.base != null && mount(options.base) !== mount(base))
      throw Error('Visual Atlas base must match the Vite base path')
    const inputs = (options.inputs ?? []).map(file => resolve(root, file))
    if (options.viteAssetNames !== config.viteAssetNames)
      throw Error('Declare viteAssetNames in the first argument to viteAtlas')
    if (options.viteAssetNames === 'opaque')
      inputs.push(fileURLToPath(new URL('./vite-dependencies.js', import.meta.url)))
    let cache = options.cache
    for (const file of vite.configFileDependencies ?? []) {
      try {
        inputs.push(await realpath(file))
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
        // Some config loaders report an already removed generated module.
        cache = false
      }
    }
    atlas = await siteOptions({
      ...options, dist, base, cache, inputs, root: evidence,
      stateInputs: resolveStateInputs(options.stateInputs, root),
      endpoints: resolveEndpoints(options.endpoints, root),
      dispose: () => disposeHosts(config, extra),
      adapter: resolve(root, options.adapter),
    }, vite.appType === 'spa', bundle)
  } catch (error) {
    // No handoff yet. Preserve both preparation and teardown failures.
    return disposeHosts(config, extra, [error])
  }
  // buildAtlas now owns cleanup, including failed captures and publication.
  return buildAtlas(atlas)
}

async function checkViteDirectories(vite, config) {
  const { build, command, root, publicDir } = vite
  if (command !== 'build' || build.write === false) return
  const evidence = resolve(root, config.root ?? '.local/visual-atlas')
  const output = (build.rolldownOptions ?? build.rollupOptions)?.output
  const outputs = Array.isArray(output) ? output : [output]
  const dirs = new Set(outputs.map(o => resolve(root, o?.dir || build.outDir)))
  if (publicDir && build.copyPublicDir)
    await checkTree(resolve(root, publicDir), evidence, 'Vite publicDir')
  for (const dir of dirs) await checkTree(dir, evidence, 'Vite output directory')
  return { evidence, target: await canonical(evidence), dirs, expected: outputs.length }
}

// Vite 7 and 8 both empty and populate the output in a pre-ordered
// renderStart hook. The public PluginOption array lets this check run before
// that hook, while the capture still runs after all successful disk writes.
export function viteAtlas(config, configure) {
  if (!config || typeof config !== 'object' || Array.isArray(config) ||
      (configure !== undefined && typeof configure !== 'function'))
    throw Error('Expected viteAtlas(config, configure?) with a static configuration object')
  if (config.viteAssetNames !== undefined && !['exact', 'opaque'].includes(config.viteAssetNames))
    throw Error('Expected viteAssetNames to be exact or opaque')
  const writes = new WeakMap()
  const beforeWrite = {
    name: 'visual-atlas:before-write',
    apply: 'build',
    enforce: 'pre',
    renderStart: {
      order: 'pre',
      sequential: true,
      async handler(output) {
        const env = this.environment
        const record = writes.get(env)
        if (record) record.pending = true
        // Hooks such as buildEnd can create new links, even when the initial
        // directory checks succeeded. Resolve all paths afresh on every write.
        const current = await checkViteDirectories(env.config, config)
        if (!record) return
        if (!current || current.evidence !== record.evidence || current.target !== record.target ||
            current.dirs.size !== 1 || !current.dirs.has(record.dist) || resolve(output.dir) !== record.dist)
          throw Error('Vite build or evidence directory changed before writing')
      },
    },
  }
  const capture = {
    name: 'visual-atlas',
    apply: 'build',
    enforce: 'post',
    async buildStart() {
      const env = this.environment
      if (!env) throw Error('Install viteAtlas as a Vite 7 or 8 plugin')
      if (writes.has(env)) return
      const paths = await checkViteDirectories(env.config, config)
      const { build, consumer } = env.config
      if (!paths || env.name !== 'client' || this.meta.watchMode || consumer === 'server' ||
          build.ssr || build.lib || build.watch) return
      const guard = env.plugins.findIndex(p => p.name === beforeWrite.name)
      if (guard < 0 || env.plugins.slice(guard + 1).some(p => p.enforce === 'pre' && p.renderStart?.order === 'pre'))
        throw Error('Place viteAtlas last, after all pre-render plugins')
      const index = env.plugins.findIndex(p => p.name === 'visual-atlas')
      if (env.plugins.slice(index + 1).some(p => p.name === 'visual-atlas' ||
          p.writeBundle?.order === 'post' || p.closeBundle?.order === 'post'))
        throw Error('Place viteAtlas last, after all post-write plugins')
      const { dirs, evidence, target, expected } = paths
      if (dirs.size !== 1) throw Error('Visual Atlas requires a single Vite output directory')
      const [dist] = dirs
      writes.set(env, { dist, evidence, target, count: 0, expected })
    },
    outputOptions: {
      order: 'pre',
      handler() {
        const record = writes.get(this.environment)
        if (record) record.pending = true
      },
    },
    writeBundle: {
      order: 'post',
      sequential: true,
      handler({ dir }, bundle) {
        const record = writes.get(this.environment)
        if (!record) return
        if (record.dist !== resolve(dir)) throw Error('Unexpected Vite output directory')
        if (config.viteAssetNames === 'opaque' && record.expected === 1)
          record.bundle = viteGraph(bundle, code => this.parse(code), this.environment.config.base)
        record.count++
        record.pending = false
      },
    },
    closeBundle: {
      order: 'post',
      sequential: true,
      async handler(error) {
        const env = this.environment
        const record = writes.get(env)
        writes.delete(env)
        // A failed output can reach Vite's finally { bundle.close() } without
        // passing the original error. Let that rejection reach the caller.
        if (error || !record || record.pending) return
        if (record.count !== record.expected) throw Error('Incomplete Vite bundle writes. Capture aborted.')
        await withCaptureSignals(shutdown => captureVite(config, configure, env.config, record, shutdown))
      },
    },
  }
  return [beforeWrite, capture]
}
