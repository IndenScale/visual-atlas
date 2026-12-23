import { test, expect } from 'bun:test'
import { rejects } from 'node:assert/strict'
import { mkdir, mkdtemp, readlink, readdir, realpath, rm, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { viteAtlas } from '@visual-atlas/core/hosts'

const core = fileURLToPath(new URL('../', import.meta.resolve('@visual-atlas/core/hosts')))
const vite = fileURLToPath(new URL('../../bin/vite.js', import.meta.resolve('vite')))
const options = {
  adapter: 'atlas.js', root: 'evidence', requireInteractions: false,
  scenarios: [{ width: 280, height: 140, id: 'home', route: '/', pixelRatio: 1 }],
}

async function project(run) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'atlas-interrupt-')))
  try {
    await Bun.write(join(dir, 'index.html'), '<h1>home</h1>')
    await Bun.write(join(dir, 'atlas.js'), `
      window.atlasPrepare = () => {}
      window.atlasIdentify = () => document.querySelector('h1').textContent
    `)
    const publish = (config = {}, configure) => build({
      root: dir, configFile: false, logLevel: 'silent',
      plugins: [viteAtlas({ ...options, ...config }, configure)],
    })
    await run(dir, publish)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('Vite releases each host before publication, including earlier failures and overlapping callbacks', () =>
  project(async (dir, publish) => {
    const latest = join(dir, 'evidence/latest')
    const events = []
    const release = () => events.push('released')
    await publish({ dispose: release }, () => ({ dispose: release }))
    expect(events).toEqual(['released'])
    const previous = await readlink(latest)
    const cleanup = name => async () => {
      events.push(name)
      throw Error(name)
    }
    await rejects(publish({ dispose: cleanup('configured') }, () => ({ dispose: cleanup('late') })), error => {
      expect(error.errors.map(e => e.message)).toEqual(['late', 'configured'])
      return true
    })
    await rejects(publish({ dispose: release }, () => { throw Error('setup failed') }), /setup failed/)
    await rejects(publish({ adapter: 'absent.js', dispose: release }, () => ({ dispose: release })))
    await rejects(publish({ dispose: cleanup('static') }, () => ({
      root: 'moved', dispose: cleanup('extra'),
    })), error => {
      expect(error.cause.message).toContain('first argument')
      expect(error.errors.slice(1).map(e => e.message)).toEqual(['extra', 'static'])
      return true
    })
    expect(events).toEqual(['released', 'late', 'configured', 'released', 'released', 'extra', 'static'])
    expect(await readlink(latest)).toBe(previous)
  }), 30000)

test('concurrent builds preserve host listeners and combine user cancellation independently', async () => {
  const host = () => {}
  process.on('SIGINT', host)
  process.on('SIGTERM', host)
  const before = ['SIGINT', 'SIGTERM'].map(name => process.listeners(name))
  try {
    const first = new AbortController()
    const second = new AbortController()
    const ready = Promise.withResolvers()
    const finish = Promise.withResolvers()
    const a = project(async (_dir, publish) => {
      await rejects(publish({ signal: first.signal }, async ({ signal }) => {
        ready.resolve()
        await finish.promise
        expect(signal.aborted).toBe(true)
        return { signal: second.signal }
      }), /stop first/)
    })
    await ready.promise
    const b = project(async (dir, publish) => {
      await publish({}, ({ signal }) => {
        first.abort(Error('stop first'))
        finish.resolve()
        expect(signal.aborted).toBe(false)
        return { signal: second.signal }
      })
      expect(await Bun.file(join(dir, 'evidence/latest/experience.json')).exists()).toBe(true)
      second.abort(Error('stop second'))
      await rejects(publish({}, () => ({ signal: second.signal })), /stop second/)
    })
    await Promise.all([a, b])
    expect(['SIGINT', 'SIGTERM'].map(name => process.listeners(name))).toEqual(before)
  } finally {
    process.off('SIGINT', host)
    process.off('SIGTERM', host)
  }
}, 30000)

// Only the directly spawned Vite process receives a signal. The reviewer's
// process and child are checked with signal 0, and have a short self-timeout.
function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
    return false
  }
}

async function waitFor(check, message, time = 10000) {
  const deadline = performance.now() + time
  while (!await check()) {
    if (performance.now() > deadline) throw Error(message)
    await Bun.sleep(15)
  }
}

test('real Vite CLI interrupts a live browser or detached reviewer and can immediately rebuild', () =>
  project(async dir => {
    await mkdir(join(dir, 'node_modules/@visual-atlas'), { recursive: true })
    await symlink(core, join(dir, 'node_modules/@visual-atlas/core'))
    const root = join(dir, 'evidence')
    const latest = join(root, 'latest')
    const marker = join(dir, 'ready.json')
    const userLog = join(dir, 'received.txt')
    const disposed = join(dir, 'disposed.txt')
    const reviewer = join(dir, 'review.js')
    await Bun.write(reviewer, `
      await Bun.stdin.text()
      const child = Bun.spawn([process.execPath, '-e', 'await Bun.sleep(8000)'])
      await Bun.write(${JSON.stringify(marker)}, JSON.stringify({
        reviewer: process.pid, worker: child.pid, cwd: process.cwd(),
      }))
      await child.exited
      console.log('[]')
    `)
    await Bun.write(join(dir, 'vite.config.mjs'), `
      import { appendFileSync } from 'node:fs'
      import { viteAtlas } from '@visual-atlas/core/hosts'
      import { commandReviewer } from '@visual-atlas/core/reviewers'
      const { STAGE, OBSERVE } = process.env
      if (OBSERVE) process.on(OBSERVE, () => appendFileSync(${JSON.stringify(userLog)}, OBSERVE))
      export default {
        plugins: [viteAtlas({
          ...${JSON.stringify(options)},
          dispose: () => appendFileSync(${JSON.stringify(disposed)}, 'x'),
          reviewer: STAGE === 'review' ? commandReviewer({
            command: process.execPath, args: [${JSON.stringify(reviewer)}], version: 'interrupt',
          }) : undefined,
          reset: STAGE === 'capture' ? async ({ signal }) => {
            await Bun.write(${JSON.stringify(marker)}, '{}')
            await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
          } : undefined,
        })],
      }
    `)
    async function run(stage, signal, observe = false) {
      for (const path of [marker, userLog, disposed]) await rm(path, { force: true })
      const child = Bun.spawn([process.execPath, '--bun', vite, 'build', '--logLevel', 'silent'], {
        cwd: dir, env: { ...process.env, STAGE: stage, OBSERVE: observe ? signal : '' },
        stdout: 'ignore', stderr: 'pipe',
      })
      const stderr = new Response(child.stderr).text()
      let info
      try {
        if (signal) {
          await waitFor(async () => child.exitCode != null || Bun.file(marker).size, 'Vite did not reach ' + stage)
          if (child.exitCode != null) throw Error('Vite exited too early: ' + await stderr)
          info = await Bun.file(marker).json()
          if (stage === 'review') {
            expect(alive(info.reviewer)).toBe(true)
            expect(alive(info.worker)).toBe(true)
          }
          child.kill(signal)
        }
        await waitFor(() => child.exitCode != null || child.signalCode != null, 'Vite did not exit')
        const code = await child.exited
        if (!signal && code !== 0) throw Error('Vite failed: ' + await stderr)
        if (signal) expect(code).not.toBe(0)
        expect(await Bun.file(disposed).text()).toBe('x')
        if (observe) expect(await Bun.file(userLog).text()).toContain(signal)
        if (stage === 'review') {
          await waitFor(() => !alive(info.reviewer) && !alive(info.worker), 'Reviewer processes survived', 2000)
          expect(await stat(info.cwd, { throwIfNoEntry: false })).toBeUndefined()
        }
      } finally {
        if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL')
        await child.exited
        await stderr
      }
    }
    await run('publish')
    const old = await readlink(latest)
    for (const stage of ['capture', 'review']) {
      for (const signal of ['SIGINT', 'SIGTERM']) {
        await run(stage, signal, signal === 'SIGTERM')
        expect(await readlink(latest)).toBe(old)
        expect((await readdir(root)).sort()).toEqual(['latest', old])
      }
    }
    await run('publish')
    expect(await readlink(latest)).not.toBe(old)
  }), 90000)
