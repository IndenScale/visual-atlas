import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Replaying from a failed preview must reconstruct that first request.
// A fresh journey must reach it through the real preview button.
export async function ordersWithRetry(run) {
  const dir = await mkdtemp(join(tmpdir(), 'atlas-service-'))
  const dist = join(dir, 'dist')
  const adapter = join(dir, 'adapter.js')
  const root = join(dir, 'out')
  const write = (name, value) => Bun.write(join(dir, name), value)
  try {
    await write('dist/index.html', `<!doctype html><h1>orders</h1>
      <button>Continue</button><aside>status</aside><script>
        const heading = document.querySelector('h1')
        window.load = async () => {
          const response = await fetch('/api/preview?session=hidden-secret')
          heading.textContent = await response.text()
          performance.mark('atlas:content')
          performance.mark('atlas:ready')
        }
        document.querySelector('button').onclick = event => {
          if (!event.isTrusted) throw Error('Expected actual browser input')
          performance.mark('atlas:feedback')
          if (heading.textContent === 'preview') {
            heading.textContent = 'orders'
            performance.mark('atlas:ready')
          } else {
            window.pending = window.load()
          }
        }
        performance.mark('atlas:ready')
      </script>`)
    await write('adapter.js', `
      window.atlasPrepare = async s => {
        if (Date.now() !== Date.parse('2026-01-02T00:00:00Z') || +new Date() !== Date.now() ||
            +new Date(0) !== 0 || Date() !== new Date().toString() || Math.random() !== 1013904223 / 4294967296)
          throw Error('Expected deterministic host time and random seed')
        if (s.id !== 'orders') await window.load()
        if (s.id === 'preview') await window.load()
      }
      window.atlasWait = () => window.pending
      window.atlasIdentify = () => document.querySelector('h1').textContent
    `)
    await write('error.txt', 'error')
    await write('ok.txt', 'preview')
    const ok = { file: join(dir, 'ok.txt'), delayMs: 40 }
    const error = { file: join(dir, 'error.txt'), delayMs: 25, status: 503 }
    const config = {
      root, dist, adapter, dataRevision: 'private-revision', fixedTime: '2026-01-02T00:00:00Z', randomSeed: 0,
      endpoints: { '/api/preview': { ...ok, byService: { retry: { sequence: [error, ok] } } } },
      scenarios: ['orders', 'error', 'preview'].map(id => ({
        id, entry: id === 'orders', route: '/', width: 320, height: 200, pixelRatio: 1,
        serviceCondition: 'retry',
      })),
      transitions: [
        ['orders', 'open', 'error'], ['error', 'retry', 'preview'], ['preview', 'cancel', 'orders'],
      ].map(([from, action, to]) => ({
        from, action, to, label: action, safe: true, settleMs: 0, input: { type: 'click', selector: 'button' },
      })),
      journeys: [{ id: 'orders-retry', entry: 'orders', actions: ['open', 'retry', 'cancel'] }],
      requirements: { journeys: ['orders-retry'], reachable: ['preview'] },
    }
    await run({ config, write, ok, error, dir })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
