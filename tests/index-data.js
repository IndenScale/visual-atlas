import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { PNG } from 'pngjs'
import { captureArchive } from '../src/archive.js'

export async function local(run) {
  const root = await mkdtemp(join(tmpdir(), 'atlas-index-'))
  try { await run(root) }
  finally { await rm(root, { recursive: true, force: true }) }
}

const conditions = {
  width: 16, height: 16, pixelRatio: 1, theme: 'light', touch: false,
  locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: false,
}

export async function chain(root, options = {}, size = 20, label = '入口') {
  const edge = i => ({
    from: 's' + i, action: 'next', to: 's' + (i + 1), label: 'Next', safe: true,
  })
  const archive = await captureArchive({
    root, scenarios: Array.from({ length: size + 1 }, (_, i) => ({
      ...conditions, id: 's' + i, route: '/state', entry: !i, name: i ? '订单' + i : label,
    })),
    transitions: Array.from({ length: size }, (_, i) => edge(i)),
    journeys: [{ id:'walk', entry:'s0', actions: Array(size).fill('next') }],
    method: 'chrome-headless-shell', environment: { browser: 'test', locale: 'zh-CN', devicePixelRatio: 1 },
    revision: 'stable', index: true, ...options,
  })
  let serial = 0
  const frame = observed => {
    const data = Buffer.alloc(16 * 16 * 4)
    serial++
    for (let i = 0; i < 256; i++) data.set([i, serial, 255 - i, 255], i * 4)
    return archive.frame({ observed, injected: conditions, measured: conditions,
      bytes: PNG.sync.write({ width: 16, height: 16, data }),
      meta: { width: 16, height: 16, devicePixelRatio: 1, theme: 'light' }, actionSource: 'adapter' })
  }
  try {
    for (const job of archive.jobs) {
      if (!job.steps && !job.edge) await frame(job.scenario.id)
      else for (const step of job.steps ?? [job.edge]) {
        await frame(step.from)
        await frame(step.to)
      }
    }
    return await archive.finish()
  } finally {
    await archive.dispose()
  }
}
