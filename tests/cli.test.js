import { expect, test } from 'bun:test'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname, relative } from 'node:path'
import { ordersSite, desktop } from './orders.js'
import { evidenceFiles } from './files.js'

const cli = join(import.meta.dir, '../scripts/cli.js')

function output(cwd, script, ...args) {
  const result = Bun.spawnSync([process.execPath, script, ...args], { cwd, stdin: 'ignore', timeout: 20000 })
  if (!result.success) throw Error(result.stderr.toString())
  return result.stdout.toString().trim()
}

test('capture and import emit the evidence directory and expose machine-readable metadata only', () =>
  ordersSite(async site => {
    const cwd = dirname(site.root)
    const config = { ...site, scenarios: [{ ...desktop, id: 'orders', entry: true, route: '/orders' }],
      requireInteractions: false }
    await Bun.write(join(cwd, 'visual-atlas.config.ts'), 'export default ' + JSON.stringify(config))
    expect(JSON.parse(output(cwd, cli, '--help'))).toMatchObject({
      capture: { defaultConfig: 'visual-atlas.config.ts', result: 'directory', evidence: 'experience.json' },
      queryArguments: { inspect: 1 },
    })
    const path = output(cwd, cli, 'capture')
    expect(path).toBe(join(site.root, 'latest'))
    const packet = await evidenceFiles(path)
    expect(packet.schemaVersion).toBe(2)
    const state = packet.states[0]
    expect(JSON.parse(output(cwd, cli, 'inspect', state.id, '--root', path)).state).toEqual(state)
    const source = join(cwd, 'input.json')
    await Bun.write(source, JSON.stringify({ states: [{
      section: 'orders', steps: ['list'], image: relative(cwd, join(path, state.image)),
    }] }))
    const imported = output(cwd, join(import.meta.dir, '../scripts/import.js'), source, join(cwd, 'imported'))
    expect(imported).toBe(join(cwd, 'imported', 'latest'))
    expect((await evidenceFiles(imported)).states[0].image).toBe(state.image)
    await Bun.write(join(path, 'index.html'), 'legacy-generated-file')
    expect(output(cwd, cli, 'capture')).toBe(path)
    const repeated = await evidenceFiles(path)
    expect(repeated.batchId).not.toBe(packet.batchId)
    expect(repeated.revalidations).toHaveLength(1)
  }), 60000)

// Keep the output directory absent. Cancellation must win before any attempt
// to open a build or launch an engine, and still await host cleanup exactly once.
async function cancelled(configure, reason) {
  const cwd = await mkdtemp(join(tmpdir(), 'atlas-cli-'))
  try {
    await Bun.write(join(cwd, 'visual-atlas.config.ts'), `
      import { appendFile } from 'node:fs/promises'
      export default async () => {
        const host = new AbortController()
        ${configure}
        return {
          signal: host.signal,
          dispose: () => appendFile('disposed', 'done'),
        }
      }
    `)
    const result = Bun.spawnSync([process.execPath, cli, 'capture'], { cwd, stdin: 'ignore', timeout: 5000 })
    expect(result.exitCode).toBe(1)
    expect(result.stdout.toString()).toBe('')
    expect(JSON.parse(result.stderr.toString()).error).toMatch(reason)
    expect(await Bun.file(join(cwd, 'disposed')).text()).toBe('done')
    expect((await readdir(cwd)).sort()).toEqual(['disposed', 'visual-atlas.config.ts'])
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

test('capture respects an already cancelled host signal and preserves the reason', () =>
  cancelled("host.abort(Error(['cancelled', 'by', 'host'].join(' ')))", /cancelled by host/))

test('capture still handles process termination when the host supplies a live signal', () =>
  cancelled(`
    const stopped = new Promise(resolve => process.once('SIGTERM', resolve))
    process.kill(process.pid, 'SIGTERM')
    await stopped
  `, /aborted/i))
