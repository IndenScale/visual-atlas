import { outputApplication } from './dependencies.js'
import { runCapture } from './runner.js'
import { withCaptureSignals } from './signals.js'
import { realpath, stat } from 'node:fs/promises'
import { resolve, sep, extname } from 'node:path'
export { planAtlas, presetConditions } from './planning.js'

export async function staticApplication(directory) {
  const root = await realpath(directory)
  const entry = await realpath(resolve(root, 'index.html'))
  if (!entry.startsWith(root + sep)) throw Error('Unexpected build entry')
  return outputApplication(root, { type: 'default' }, async (req, scenario, observe) => {
    if (req.method !== 'GET') return new Response(null, { status: 405 })
    const pathname = decodeURIComponent(new URL(req.url).pathname)
    const candidate = resolve(root, '.' + pathname)
    let file
    try {
      file = await realpath(candidate)
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err
    }
    if (file && !file.startsWith(root + sep) && file !== root) return new Response(null, { status: 403 })
    const exact = file && (await stat(file)).isFile()
    observe?.(candidate, exact ? 'file' : file ? 'directory' : 'missing')
    if (!file && extname(pathname)) return new Response(null, { status: 404 })
    if (!exact) {
      file = entry
      observe?.(entry, 'file')
    }
    return new Response(Bun.file(file), { headers: { 'Cache-Control': 'no-store' } })
  })
}
export async function buildAtlas(config) {
  return withCaptureSignals((shutdown) => build(config, shutdown))
}

async function build(config, shutdown) {
  let dispose
  async function release(signal) {
    // Take ownership before calling user code, including on a synchronous throw.
    const close = dispose
    dispose = undefined
    try {
      await close?.()
    } catch (error) {
      if (signal?.aborted && error !== signal.reason)
        throw new AggregateError([signal.reason, error], 'Atlas cancelled and host cleanup failed', {
          cause: signal.reason,
        })
      throw error
    }
  }
  try {
    let dist, options
    ;({ dispose, dist = 'dist', ...options } = config)
    options.signal = options.signal ? AbortSignal.any([options.signal, shutdown]) : shutdown
    options.signal.throwIfAborted()
    const application = options.application ?? (await staticApplication(dist))
    return await runCapture({
      ...options,
      root: options.root ?? '.local/visual-atlas',
      application,
      inputs: [dist, ...(options.inputs ?? [])],
      requireInteractions: options.requireInteractions ?? true,
    }, release)
  } catch (error) {
    // Setup or capture may fail before the runner reaches its release point.
    if (dispose != null) {
      try {
        await release()
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], 'Atlas build and host cleanup failed', { cause: error })
      }
    }
    throw error
  }
}
