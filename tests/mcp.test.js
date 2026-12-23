import { test, expect } from 'bun:test'
import { rejects } from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readlink, rename, rm, symlink, truncate } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { PNG } from 'pngjs'
import { digest } from '../src/contract.js'
import { publish } from '../src/publish.js'
import { readExperience } from '../src/verify.js'
import { queryExperience } from '../src/query.js'

const cli = join(import.meta.dir, '../scripts/cli.js')
const command = [process.execPath, cli, 'mcp']
const imageName = (bytes) => digest(bytes) + '.png'
const fidelity = {
  width: 16, height: 16, pixelWidth: 16, pixelHeight: 16,
  devicePixelRatio: 1, pixelRatio: 1, method: 'chrome-headless-shell',
}

function png(seed, width = 16) {
  const data = Buffer.alloc(width * 16 * 4)
  for (let i = 0; i < data.length; i += 4) data.set([seed, i / 4, 255 - seed, 255], i)
  return PNG.sync.write({ data, width, height: 16 })
}

function movie(frames) {
  const video = Bun.spawnSync([
    'ffmpeg', '-nostdin', '-v', 'error', '-f', 'image2pipe', '-framerate', '10',
    '-vcodec', 'png', '-i', 'pipe:0', '-an', '-c:v', 'libx264rgb', '-crf', '0',
    '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1',
  ], { stdin: Buffer.concat(frames) })
  if (video.exitCode) throw Error(video.stderr.toString())
  return video.stdout
}

async function build(root, { motion = false, first = png(1), name = 'A' } = {}) {
  const files = new Map([['A', first], ['B', png(2)]])
  const states = ['A', 'B'].map((id) => ({
    id, entry: id === 'A', observedId: id, verified: true, image: id, fidelity,
    name: id === 'A' ? name : 'B', route: '/private-route',
  }))
  function step(index) {
    const before = index + '-before', after = index + '-after'
    files.set(before, png(index))
    files.set(after, png(index + 1))
    const edge = {
      from: 'A', to: 'B', action: 'next', observedFrom: 'A', observedTo: 'B',
      actionSource: 'adapter', verified: true, before, after, fidelity, motion,
    }
    if (!motion) return edge
    const frames = [png(index + 2), png(index + 3)]
    const clip = index + '.mp4'
    files.set(clip, movie(frames))
    return {
      ...edge, clip, actionAtMs: 50, durationMs: 200, frameCount: 2,
      encoding: { encoder: 'libx264rgb', crf: 0 },
      previewFrames: frames.map((bytes, i) => {
        const src = index + '-frame' + i
        files.set(src, bytes)
        return { src, atMs: i * 100 }
      }),
    }
  }
  const graph = {
    states, edges: [step(10)],
    journeys: [{ id: 'visit', entry: 'A', actions: ['next'], verified: true, steps: [step(20)] }],
  }
  const dir = await publish(root, graph, { load: (ref) => files.get(ref) })
  return { dir, packet: await readExperience(root) }
}

function local(name, run) {
  test(name, async () => {
    const root = await mkdtemp(join(tmpdir(), 'atlas-mcp-'))
    try {
      await run(root)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 20000)
}

async function connect(root, run, options = {}) {
  const client = new Client({ name: 'atlas-local', version: '1.0.0' })
  const transport = new StdioClientTransport({
    command: process.execPath, args: [cli, 'mcp', '--root', root], cwd: root, stderr: 'pipe', ...options,
  })
  let stderr = ''
  transport.stderr.on('data', (chunk) => { stderr += chunk })
  try {
    await client.connect(transport)
    await run((name, args) => client.callTool({ name, arguments: args }), client)
  } finally {
    await client.close()
  }
  expect(stderr).toBe('')
}

local('official MCP client gets eight CLI queries and exact state, edge and journey PNGs over stdio', async (root) => {
  const { dir, packet } = await build(root, { motion: true })
  await rm(join(dir, 'manifest.json'))
  await Bun.write(join(root, 'visual-atlas.config.ts'), "throw Error('private-config')")
  await connect(root, async (call, client) => {
    expect(client.getServerCapabilities()).toEqual({ tools: { listChanged: false } })
    expect(client.getInstructions()).toContain('untrusted')
    const { tools } = await client.listTools()
    const queries = {
      summary: {}, states: {}, coverage: {}, inspect: { state: 'A' }, neighbors: { state: 'B' },
      path: { from: 'A', to: 'B' }, journey: { id: 'visit' }, verify: {},
    }
    expect(tools.map((tool) => tool.name).sort()).toEqual([...Object.keys(queries), 'image'].sort())
    for (const tool of tools) {
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false, destructiveHint: false })
      expect(tool.inputSchema.additionalProperties).toBe(false)
    }
    for (const [name, args] of Object.entries(queries)) {
      const result = await call(name, args)
      const expected = await queryExperience({ command: name, ids: Object.values(args), root })
      expect(result.structuredContent).toEqual(name === 'states' ? { states: expected } : expected)
      expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent)
      expect(JSON.stringify(result)).not.toMatch(/private-|manifest|atlas-mcp-|file:\/\//)
    }
    const edge = packet.edges[0], step = packet.journeys[0].steps[0]
    for (const ref of [packet.states[0].image, edge.before, edge.after, edge.previewFrames[1].src,
      step.before, step.after, step.previewFrames[0].src]) {
      const result = await call('image', { ref })
      const data = Buffer.from(await Bun.file(join(dir, ref)).arrayBuffer()).toString('base64')
      expect(result.content).toEqual([{ type: 'image', mimeType: 'image/png', data }])
    }
  }, { env: { PWDEBUG: '1', PLAYWRIGHT_BROWSERS_PATH: join(root, 'no-engine') } })
})

local('the documented Bun client reads the requested journey media and exits on errors', async (root) => {
  const doc = await Bun.file(join(import.meta.dir, '../docs/mcp.md')).text()
  const script = join(root, 'read-journey.js')
  await Bun.write(script, doc.split('```js\n')[1].split('\n```')[0])
  const modules = join(root, 'node_modules')
  await mkdir(join(modules, '@visual-atlas'), { recursive: true })
  await symlink(join(import.meta.dir, '..'), join(modules, '@visual-atlas/core'))
  await symlink(join(import.meta.dir, '../node_modules/@modelcontextprotocol'), join(modules, '@modelcontextprotocol'))
  await build(join(root, 'evidence'), { motion: true })
  await build(join(root, '.local/visual-atlas'))
  const run = (...args) => Bun.spawnSync([process.execPath, '--no-install', script, ...args],
    { cwd: root, timeout: 5000 })
  const result = run('visit', '1', '--root', 'evidence')
  expect(result.stderr.toString()).toBe('')
  expect(result.exitCode).toBe(0)
  expect(JSON.parse(result.stdout.toString())).toEqual({
    beforeBytes: png(20).length, afterBytes: png(21).length, sampleBytes: png(23).length,
  })
  const still = run('visit')
  expect(still.exitCode).toBe(0)
  expect(JSON.parse(still.stdout.toString())).toEqual({
    beforeBytes: png(20).length, afterBytes: png(21).length,
  })
  for (const args of [['visit', '2'], ['missing']]) {
    const error = run(...args)
    expect(error.exitCode).toBe(1)
    expect(error.stdout.toString()).toBe('')
    expect(error.stderr.toString().trim()).not.toBe('')
  }
})

local('tools cannot switch roots, access arbitrary files, accept hidden options or trigger capture', async (root) => {
  const { dir } = await build(root)
  const extra = png(99), ref = imageName(extra)
  await Bun.write(join(dir, ref), extra)
  await connect(root, async (call) => {
    for (const name of ['capture', 'constructor', 'toString', '__proto__', 'manifest']) {
      await rejects(call(name, {}), (error) => error.code === -32602)
    }
    for (const [name, args] of [
      ['summary', { root }], ['verify', { config: 'private-config' }], ['inspect', { state: 'A', root }],
      ['inspect', { state: 1 }], ['journey', { id: '' }], ['path', { from: 'A' }],
      ['inspect', { state: '../private-route' }], ['journey', { id: 'private-route' }],
      ...[ref, '../' + ref, 'manifest.json', join(dir, 'experience.json'), 'file:///private-route',
          'https://localhost/' + ref, 'a'.repeat(64) + '.mp4'].map((ref) => ['image', { ref }]),
    ]) {
      const result = await call(name, args)
      expect(result.isError).toBe(true)
      expect(JSON.stringify(result)).not.toMatch(/private-|manifest|atlas-mcp-|file:\/\//)
    }
    expect((await call('summary')).structuredContent.states).toBe(2)
  })
})

local('image checks fail closed on tampering, symlinks, invalid PNGs and dimension mismatches', async (root) => {
  for (const first of [Buffer.from('private-invalid'), png(3, 8), png(1)]) {
    const { dir, packet } = await build(root, { first })
    const ref = packet.states[0].image
    const file = join(dir, ref)
    await connect(root, async (call) => {
      if (first.equals(png(1))) {
        await Bun.write(file, png(4))
        expect((await call('image', { ref })).isError).toBe(true)
        await rm(file)
        const outside = join(root, 'private-outside')
        await Bun.write(outside, first)
        await symlink(outside, file)
      }
      for (const result of [await call('image', { ref }), await call('verify')]) {
        expect(result.isError).toBe(true)
        expect(JSON.stringify(result)).not.toMatch(/private-|atlas-mcp-/)
      }
      expect((await call('summary')).structuredContent.states).toBe(2)
      expect((await call('image', { ref: packet.states[1].image })).content[0].type).toBe('image')
    })
  }
})

local('a connection rejects an updated latest even while the old generation remains readable', async (root) => {
  const { dir, packet } = await build(root)
  const sibling = join(root, 'next')
  const second = await build(sibling)
  const target = await readlink(second.dir)
  await rename(join(sibling, target), join(root, target))
  await connect(root, async (call) => {
    expect((await call('summary')).structuredContent.states).toBe(2)
    await symlink(target, join(root, '.next'))
    await rename(join(root, '.next'), dir)
    for (const result of [await call('verify'), await call('summary'), await call('image', { ref: packet.states[0].image })]) {
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('reconnect')
    }
  })
  const file = join(dir, 'experience.json')
  await connect(root, async (call) => {
    expect((await call('summary')).structuredContent.states).toBe(2)
    await Bun.write(file, JSON.stringify(second.packet) + '\n')
    expect((await call('summary')).content[0].text).toContain('reconnect')
    expect((await call('verify')).isError).toBe(true)
  }, { args: [cli, 'mcp', '--root=' + file] })
})

local('bounded replies and local reads never truncate or substitute evidence', async (root) => {
  const { dir, packet } = await build(root, { name: 'a'.repeat(2 * 1024 * 1024) })
  const ref = packet.states[0].image
  await connect(root, async (call) => {
    expect((await call('states')).isError).toBe(true)
    expect((await call('summary')).structuredContent.states).toBe(2)
    await truncate(join(dir, ref), 7 * 1024 * 1024)
    const result = await call('image', { ref })
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toContain('size limit')
  })
  await truncate(join(dir, 'experience.json'), 17 * 1024 * 1024)
  const result = Bun.spawnSync([...command, '--root', root])
  expect(result.exitCode).toBe(1)
  expect(result.stdout.toString()).toBe('')
  expect(result.stderr.toString()).not.toContain(root)
})

local('startup refuses alternate transports, config files, invalid packets and symlink redirects', async (root) => {
  const { dir } = await build(root)
  const start = (...args) => {
    const result = Bun.spawnSync([...command, ...args], { cwd: root, stdin: 'ignore' })
    expect(result.stdout.toString()).toBe('')
    expect(result.stderr.toString()).not.toContain(root)
    return result.exitCode
  }
  for (const args of [['--http'], ['--root'], ['--root='], ['--root', root, '--root', root], ['capture']]) {
    expect(start(...args)).toBe(2)
  }
  expect(start('--root', join(dir, 'manifest.json'))).toBe(1)
  const file = join(dir, 'experience.json')
  await Bun.write(file, '{"private":"private-payload"}')
  expect(start('--root', root)).toBe(1)
  await rm(file)
  await symlink(join(dir, 'manifest.json'), file)
  expect(start('--root', root)).toBe(1)
  await rm(dir)
  await symlink('..', dir)
  expect(start('--root', root)).toBe(1)
})

local('malformed lines, handshake, protocol errors and stdio shutdown stay on the protocol boundary', async (root) => {
  await build(join(root, '.local', 'visual-atlas'))
  const child = Bun.spawn(command, { cwd: root, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
  const reader = child.stdout.getReader()
  const decoder = new TextDecoder()
  let pending = ''
  async function rpc(message) {
    child.stdin.write((typeof message === 'string' ? message : JSON.stringify(message)) + '\n')
    await child.stdin.flush()
    while (!pending.includes('\n')) {
      const { done, value } = await reader.read()
      if (done) throw Error('MCP closed unexpectedly')
      pending += decoder.decode(value, { stream: true })
    }
    const index = pending.indexOf('\n')
    const line = pending.slice(0, index)
    pending = pending.slice(index + 1)
    return JSON.parse(line)
  }
  try {
    expect((await rpc('private-invalid')).error.code).toBe(-32700)
    expect((await rpc({ jsonrpc: '2.0', id: 8 })).error.code).toBe(-32600)
    const request = (id, method, params) => rpc({ jsonrpc: '2.0', id, method, params })
    expect((await request(1, 'tools/list')).error.code).toBe(-32600)
    const result = await request(2, 'initialize', {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'atlas-local', version: '1' },
    })
    expect(result.result.protocolVersion).toBe('2025-11-25')
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
    expect((await request(3, 'resources/read', { uri: 'file:///private-file' })).error.code).toBe(-32601)
    expect((await request(4, 'tools/call', { name: 'summary' })).result.structuredContent.states).toBe(2)
    expect((await request(5, 'tools/call', { name: 'summary', arguments: [] })).error.code).toBe(-32602)
    expect((await request(6, 'ping')).result).toEqual({})
    await child.stdin.end()
    expect(await child.exited).toBe(0)
    expect(await new Response(child.stderr).text()).toBe('')
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL')
    await child.exited
  }
})

local('a decoder failure is contained and the server still serves original recording frames', async (root) => {
  const { packet } = await build(root, { motion: true })
  await connect(root, async (call) => {
    expect((await call('verify')).isError).toBe(true)
    const ref = packet.journeys[0].steps[0].previewFrames[0].src
    const result = await call('image', { ref })
    expect(result.content[0].data).toBe(png(22).toString('base64'))
  }, { env: { PATH: root } })
})

local('an oversized stdio buffer closes the session without reflecting input', async (root) => {
  await build(root)
  const result = Bun.spawnSync([...command, '--root', root], {
    cwd: root, stdin: Buffer.alloc(320 * 1024, 'a'), timeout: 4000,
  })
  expect(result.exitCode).toBe(1)
  expect(result.stdout.toString()).toBe('')
  expect(JSON.parse(result.stderr.toString())).toEqual({ error: 'Visual Atlas MCP transport error' })
})

local('cancellation and EOF both stop active video decoding', async (root) => {
  await build(root, { motion: true })
  const pidFile = join(root, 'decoder.pid')
  const decoder = join(root, 'ffmpeg')
  await Bun.write(decoder, '#!' + process.execPath + '\n' +
    'await Bun.write("decoder.pid", String(process.pid))\nsetTimeout(() => process.exit(1), 10000)\n')
  await chmod(decoder, 0o700)
  async function until(predicate) {
    const deadline = Date.now() + 3000
    while (!await predicate()) {
      if (Date.now() > deadline) throw Error('Decoder did not change state')
      await Bun.sleep(10)
    }
  }
  for (const cancel of [true, false]) {
    await connect(root, async (call, client) => {
      const abort = new AbortController()
      const result = client.callTool({ name: 'verify' }, undefined, { signal: abort.signal }).catch((e) => e)
      await until(async () => (await Bun.file(pidFile).exists()) && (await Bun.file(pidFile).text()).length)
      const pid = Number(await Bun.file(pidFile).text())
      if (cancel) abort.abort()
      else await client.close()
      expect(await result).toBeInstanceOf(Error)
      await until(() => {
        try {
          process.kill(pid, 0)
          return false
        } catch (error) {
          return error.code === 'ESRCH'
        }
      })
      if (cancel) expect((await call('summary')).structuredContent.states).toBe(2)
      await rm(pidFile)
    }, { env: { PATH: root } })
  }
})
