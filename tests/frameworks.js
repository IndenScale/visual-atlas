// Opt-in integration builds. Keep large host SDKs out of the core package and
// normal test environment. Fixtures and their dependencies live only for this run.
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { strict as assert } from 'node:assert'
import { evidenceFiles } from './files.js'

const repo = join(import.meta.dir, '..')
const cli = join(repo, 'scripts/cli.js')
const root = join(repo, '.local')
await mkdir(root, { recursive: true })
const base = await mkdtemp(join(root, 'frameworks-'))
const packages = {
  vite: '8.4.4', void: '1.19.1',
  '@void/react': '1.19.1', react: '19.3.1', 'react-dom': '19.3.1',
  '@void/vue': '1.19.1', vue: '3.5.45',
  '@void/svelte': '1.19.1', svelte: '5.63.0',
  '@void/solid': '1.19.1', 'solid-js': '1.9.21',
  '@angular/core': '22.3.4', '@angular/common': '22.3.4', '@angular/compiler': '22.3.4',
  '@angular/platform-browser': '22.3.4', rxjs: '7.8.2',
}
function run(cwd, ...args) {
  const result = Bun.spawnSync([process.execPath, ...args], {
    cwd, env: { ...process.env, CI: '1' }, timeout: 120000, stdin: 'ignore',
  })
  if (!result.success) throw Error(result.stdout.toString() + result.stderr.toString())
}
const markup = (title, path) => `<main><h1>${title}</h1><a href="${path}">Next</a></main>`

async function capture(dir, host) {
  await Bun.write(join(dir, 'atlas.js'), `
    window.atlasPrepare = async () => {
      await window.ready
      const heading = document.querySelector('main h1')
      if (heading?.textContent === 'home' && heading.checkVisibility()) performance.mark('atlas:ready')
    }
    window.atlasIdentify = () => document.querySelector('main h1')?.textContent
  `)
  await Bun.write(join(dir, 'visual-atlas.config.ts'), `
    import { voidApp, singlePage } from '../../../src/hosts.js'
    const config = {
      performance: {
        repeats: 1,
        targets: [{ id: 'home-ready', state: 'home', readyDefinition: 'home-heading-visible' }],
      },
      adapter: 'atlas.js', dataRevision: 'fixed', pixelRatio: 1,
      scenarios: [
        { id: 'home', entry: true, route: '/', width: 320, height: 180 },
        { id: 'orders', route: '/orders', width: 320, height: 180 },
      ],
      transitions: [
        { from: 'home', to: 'orders', action: 'open', safe: true, label: 'Open', input: { type: 'click', selector: 'a' } },
        { from: 'orders', to: 'home', action: 'back', safe: true, label: 'Back', input: { type: 'click', selector: 'a' } },
      ],
      journeys: [{ id: 'round-trip', entry: 'home', actions: ['open', 'back'] }],
      requirements: { reachable: ['orders'], journeys: ['round-trip'] },
    }
    export default async () => ${host}
  `)
  run(dir, cli, 'capture')
  run(dir, cli, 'verify')
  const latest = join(dir, '.local/visual-atlas/latest')
  await evidenceFiles(latest, ['performance.json'])
  const manifest = join(latest, 'manifest.json')
  const report = join(latest, 'performance.json')
  const first = await Bun.file(report).json()
  assert.equal(first.data.results[0].samples[0].status, 'ok')
  run(dir, cli, 'performance', 'coverage')
  const { journeys, capture } = await Bun.file(manifest).json()
  assert.equal(capture.reusedStates, 0)
  assert.deepEqual(journeys[0].steps.map(s => [s.actionSource, s.observedTo]),
    [['browser', 'orders'], ['browser', 'home']])
  run(dir, cli, 'capture')
  await evidenceFiles(latest, ['performance.json'])
  const next = await Bun.file(manifest).json()
  assert.equal(next.capture.reusedJourneys, 1)
  const second = await Bun.file(report).json()
  assert.equal(second.data.results[0].samples[0].status, 'ok')
  assert.notEqual(second.data.results[0].samples[0].at, first.data.results[0].samples[0].at)
}

async function pages(framework, ext) {
  const dir = join(base, framework)
  await Bun.write(join(dir, 'package.json'), JSON.stringify({
    type: 'module', private: true, name: 'atlas-' + framework.toLowerCase(), dependencies: packages,
  }))
  await Bun.write(join(dir, 'vite.config.ts'), `
    import { void${framework} } from '@void/${framework.toLowerCase()}/plugin'
    import { voidPlugin } from 'void'
    export default { plugins: [voidPlugin({ remoteBindings: false }), void${framework}()] }
  `)
  for (const [name, body] of [['index', markup('home', '/orders')], ['orders', markup('orders', '/')]]) {
    const view = ext === 'tsx' ? `export default function Page(){return ${body}}`
      : ext === 'vue' ? `<template>${body}</template>` : body
    await Bun.write(join(dir, 'pages', name + '.' + ext), view)
  }
  for (const mode of ['static', 'server']) {
    console.log('Void', framework, mode)
    await Bun.write(join(dir, 'void.config.ts'),
      `export default {target:'bun', precompress:false, ${mode === 'static' ? "output:'static'" : ''}}`)
    run(dir, '--bun', join(base, 'node_modules/vite/bin/vite.js'), 'build')
    await capture(dir, mode === 'static' ? 'voidApp(config)'
      : "voidApp({ ...config, mode: 'server', app: (await import('./dist/ssr/app.js')).default })")
  }
}

async function angular() {
  console.log('Angular client')
  const dir = join(base, 'angular')
  await Bun.write(join(dir, 'app.js'), `
    import '@angular/compiler'
    import { Component } from '@angular/core'
    import { bootstrapApplication } from '@angular/platform-browser'
    class App {}
    Component({
      selector: 'atlas-root',
      template: location.pathname === '/' ? '${markup('home', '/orders')}' : '${markup('orders', '/')}',
    })(App)
    window.ready = bootstrapApplication(App)
  `)
  await Bun.write(join(dir, 'dist/browser/index.html'),
    '<!doctype html><atlas-root></atlas-root><script type="module" src="/app.js"></script>')
  run(dir, 'build', 'app.js', '--target=browser', '--outdir=dist/browser', '--minify')
  await capture(dir, "singlePage({ ...config, dist: 'dist/browser' })")
}

try {
  await Bun.write(join(base, 'package.json'), JSON.stringify({ type: 'module', private: true, dependencies: packages }))
  run(base, 'install', '--ignore-scripts')
  for (const [framework, ext] of [['React', 'tsx'], ['Vue', 'vue'], ['Svelte', 'svelte'], ['Solid', 'tsx']])
    await pages(framework, ext)
  await angular()
} finally {
  await rm(base, { recursive: true, force: true })
}
