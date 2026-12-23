import { test, expect } from 'bun:test'
import { rejects } from 'node:assert/strict'
import { mkdtemp, readdir, readlink, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as vite from 'vite'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { viteAtlas } from '@visual-atlas/core/hosts'
import { commandReviewer } from '@visual-atlas/core/reviewers'

// All entry points resolve from the same installation. This test can also run
// in a temporary consumer with the packed dependency, Vite and the SDK.
const cli = fileURLToPath(new URL('../scripts/cli.js', import.meta.resolve('@visual-atlas/core/hosts')))

async function connect(root) {
  const client = new Client({ name: 'visual-atlas-check', version: '1.0.0' })
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [cli, 'mcp', '--root', root], stderr: 'pipe',
    }))
    return client
  } catch (error) {
    await client.close()
    throw error
  }
}

async function readEvidence(client, latest) {
  async function call(name, args = {}) {
    const result = await client.callTool({ name, arguments: args })
    expect(result.isError).not.toBe(true)
    return result
  }
  const packet = await Bun.file(join(latest, 'experience.json')).json()
  const summary = (await call('summary')).structuredContent
  expect(summary).toMatchObject({ states: 2, edges: 1, entries: ['list'], requirementsMet: true })
  const observed = (await call('inspect', { state: 'detail' })).structuredContent
  const detail = packet.states.find(s => s.id === 'detail')
  expect(observed.state).toEqual(detail)
  expect(observed.edges[0]).toMatchObject({ actionSource: 'browser', observedTo: 'detail' })
  const image = (await call('image', { ref: detail.image })).content[0]
  expect(image).toMatchObject({ type: 'image', mimeType: 'image/png' })
  expect(Buffer.from(image.data, 'base64')).toEqual(Buffer.from(await Bun.file(join(latest, detail.image)).arrayBuffer()))
  expect((await call('verify')).structuredContent.valid).toBe(true)
  return detail.image
}

const hosts = [vite]
// The repository tests both bundlers. An installed consumer can run exactly
// this file against its own Vite without the repository-only development alias.
if (await Bun.file(new URL('../node_modules/vite7/package.json', import.meta.url)).exists())
  hosts.push(await import('vite7'))

for (const { build, version } of hosts) test('Vite ' + version + ' awaits review and MCP pins evidence through recovery', async () => {
  // Rollup resolves HTML modules to real paths. Vite 7 must compute output
  // names relative to the same physical project root on macOS.
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'atlas-integrated-')))
  let client
  try {
    const root = join(dir, '.local/visual-atlas')
    const latest = join(root, 'latest')
    const review = join(dir, 'review.js')
    const inspectImage = `
      const { state } = JSON.parse(await Bun.stdin.text())
      const image = Buffer.from(await Bun.file(state.image).arrayBuffer())
      if (image.readUInt32BE(16) !== state.fidelity.pixelWidth ||
          image.readUInt32BE(20) !== state.fidelity.pixelHeight) process.exit(1)
      console.log(JSON.stringify([{
        severity: 'info', title: 'PNG dimensions match the measured viewport',
        status: 'verified', evidence: [state.image],
      }]))
    `
    await Bun.write(review, inspectImage)
    await Bun.write(join(dir, 'atlas.js'), `
      window.atlasPrepare = () => {}
      window.atlasIdentify = () => document.querySelector('h1').textContent
    `)
    await Bun.write(join(dir, 'index.html'),
      '<main><h1>list</h1><a href="/desk/detail">Open</a></main><script type="module" src="/main.js"></script>')
    const source = join(dir, 'main.js')
    const app = 'if(location.pathname==="/desk/detail") document.querySelector("h1").textContent="detail"'
    await Bun.write(source, app)
    const view = { width: 320, height: 160, pixelRatio: 1 }
    const plugin = viteAtlas({
      adapter: 'atlas.js', dataRevision: 'desk',
      reviewer: commandReviewer({ command: process.execPath, args: [review], version: 'dimensions' }),
      scenarios: [
        { ...view, id: 'list', route: '/desk/', entry: true },
        { ...view, id: 'detail', route: '/desk/detail' },
      ],
      transitions: [{
        from: 'list', to: 'detail', action: 'open', label: 'Open', safe: true,
        input: { type: 'click', selector: 'a' }, settleMs: 0,
      }],
      requirements: { reachable: ['detail'] },
    })
    const publish = () => build({ root: dir, base: '/desk/', configFile: false, logLevel: 'silent', plugins: [plugin] })
    await publish()
    const first = await readlink(latest)
    // Vite may call closeBundle without the prior output error. A partial
    // build must retain both the host's original diagnostic and the old atlas.
    for (const hook of ['generateBundle', 'writeBundle']) {
      let writes = 0
      const stop = { name: 'stop-output', [hook]() {
        if (++writes === 2) throw Error('second Vite output failed')
      } }
      await rejects(build({
        root: dir, base: '/desk/', configFile: false, logLevel: 'silent', plugins: [stop, plugin],
        build: { rollupOptions: { output: [{ format: 'es' }, { format: 'es' }] } },
      }), /second Vite output failed/)
      expect(await readlink(latest)).toBe(first)
    }
    const manifest = await Bun.file(join(latest, 'manifest.json')).json()
    expect(manifest.reviews).toHaveLength(2)
    for (const row of manifest.reviews) {
      const state = manifest.states.find(s => s.id === row.id)
      expect(row.findings[0]).toMatchObject({ status: 'verified', evidence: [state.image] })
    }
    client = await connect(root)
    const before = await readEvidence(client, latest)

    // Change only the review program. It must not reuse the previous verdict.
    await Bun.write(review, 'process.exit(1)')
    await rejects(publish(), /[Rr]eviewer/)
    expect(await readlink(latest)).toBe(first)
    expect((await readdir(root)).sort()).toEqual(['latest', first])

    await Bun.write(review, inspectImage)
    await Bun.write(source, app + '\ndocument.body.style.backgroundColor="#ddeeff"')
    await publish()
    const next = await readlink(latest)
    expect(next).not.toBe(first)
    expect((await readdir(root)).sort()).toEqual(['latest', next])
    expect((await client.callTool({ name: 'summary', arguments: {} })).isError).toBe(true)
    await client.close()
    client = await connect(root)
    expect(await readEvidence(client, latest)).not.toBe(before)
  } finally {
    try {
      await client?.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
}, 90000)
