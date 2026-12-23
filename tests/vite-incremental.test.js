import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readlink, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { build } from 'vite'
import { build as vite7 } from 'vite7'
import react from '@vitejs/plugin-react'
import vue from '@vitejs/plugin-vue'
import { viteAtlas } from '@visual-atlas/core/hosts'

const frameworks = [
  {
    name: 'React', build, plugin: react, extension: 'jsx',
    mount: `import {createRoot} from 'react-dom/client'
      import {flushSync} from 'react-dom'
      const root = createRoot(document.querySelector('#app'))
      function mount(Component) { flushSync(() => root.render(<Component/>)) }`,
    view: (id, text) => `import './${id}.css'
      export default function View() {return <h1 data-state="${id}">${text}</h1>}`,
  },
  {
    name: 'Vue', build, plugin: vue, extension: 'vue',
    mount: `import {createApp} from 'vue'
      let app
      function mount(Component) { app?.unmount(); app = createApp(Component); app.mount('#app') }`,
    view: (id, text) => `<template><h1 data-state="${id}">${text}</h1></template><style src="./${id}.css"></style>`,
  },
  {
    name: 'Preact (Vite 7)', build: vite7, extension: 'js',
    mount: `import {h, render} from 'preact'
      function mount(Component) { render(h(Component), document.querySelector('#app')) }`,
    view: (id, text) => `import './${id}.css'
      import {h} from 'preact'
      export default function View() {return h("h1", {"data-state":"${id}"}, "${text}")}`,
  },
]

async function project(framework, run) {
  // Keep module resolution in the framework repository, outside all published files.
  const temporary = join(import.meta.dir, '../.local')
  await mkdir(temporary, { recursive: true })
  const root = await mkdtemp(join(temporary, 'vite-project-'))
  const write = (file, value) => Bun.write(join(root, file), value)
  const latest = join(root, '.local/visual-atlas/latest')
  const { mount, view, extension } = framework
  const component = (id, text) => write(id + '.' + extension, view(id, text))
  try {
    await write('index.html', '<!doctype html><meta charset="utf-8"><div id="app"></div><button>Next</button><script type="module" src="/main.jsx"></script>')
    await write('atlas.js', `
      window.atlasPrepare = window.atlasWait = () => window.ready
      window.atlasIdentify = () => document.querySelector('h1').dataset.state
    `)
    await write('main.jsx', `${mount}
      import './theme.css'
      const routes = { A: () => import('./A.${extension}'), B: () => import('./B.${extension}') }
      const load = id => routes[id]().then(m => mount(m.default))
      window.ready = load(location.pathname.endsWith('A') ? 'A' : 'B')
      document.querySelector('button').onclick = () => { window.ready = load('B') }
    `)
    await write('theme.css', 'body {background: ivory}')
    for (const id of ['A', 'B']) {
      await component(id, '页面 ' + id)
      await write(id + '.css', `h1[data-state="${id}"] { color: ${id === 'A' ? 'blue' : 'red'} }`)
    }
    await write('A-data.json', '1')
    const config = {
      adapter: 'atlas.js', dataRevision: 'fixed', viteAssetNames: 'opaque',
      stateInputs: { A: ['A-data.json'] },
      scenarios: ['A', 'B'].map(id => ({
        id, entry: id === 'A', route: '/app/' + id, width: 240, height: 150, pixelRatio: 1,
      })),
      transitions: [{
        from: 'A', to: 'B', action: 'open', label: 'Next', safe: true, settleMs: 0,
        input: { type: 'click', selector: 'button' },
      }],
      journeys: [{ id: 'open', entry: 'A', actions: ['open'] }],
    }
    async function capture(overrides = {}, plugins = []) {
      await framework.build({
        root, base: '/app/', configFile: false, logLevel: 'silent',
        plugins: [framework.plugin?.(), ...plugins, viteAtlas({ ...config, ...overrides })],
      })
      return Bun.file(join(latest, 'manifest.json')).json()
    }
    await run({ capture, write, component, root, latest })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

for (const framework of frameworks) {
  test(framework.name + ' uses real module boundaries for lazy pages, local CSS and shared dependencies', () =>
    project(framework, async ({ capture, write, component }) => {
      const first = await capture()
      expect(first.capture.incremental).toEqual({ mode: 'resources', wholeBuildRecords: 0, viteGraph: true })
      expect((await capture()).capture).toMatchObject({ reusedStates: 2, reusedEdges: 1, reusedJourneys: 1 })
      await component('B', '更新后的页面')
      const update = await capture()
      expect(update.states.map(s => s.cached)).toEqual([true, false])
      expect(update.states[0].image).toBe(first.states[0].image)
      expect(update.states[1].image).not.toBe(first.states[1].image)
      expect(update.capture).toMatchObject({ reusedEdges: 0, reusedJourneys: 0 })
      await write('B.css', 'h1[data-state="B"] { color: green }')
      const style = await capture()
      expect(style.states.map(s => s.cached)).toEqual([true, false])
      expect(style.states[1].image).not.toBe(update.states[1].image)
      await write('A-data.json', '2')
      expect((await capture()).states.map(s => s.cached)).toEqual([false, true])
      await write('theme.css', 'body {background: pink}')
      expect((await capture()).capture.reusedStates).toBe(0)
    }), 60000)
}

test('default exact filenames and post-write changes cannot masquerade as an opaque import update', () =>
  project(frameworks[2], async ({ capture, component, root, latest }) => {
    expect(() => viteAtlas({ viteAssetNames: true })).toThrow('viteAssetNames')
    const exact = { viteAssetNames: 'exact' }
    expect((await capture(exact)).capture.incremental.viteGraph).toBe(false)
    await component('B', 'Changed')
    expect((await capture(exact)).capture.reusedStates).toBe(0)
    await capture()
    const current = await readlink(latest)
    const late = {
      name: 'postprocess',
      async closeBundle() {
        const file = join(root, 'dist/index.html')
        await Bun.write(file, await Bun.file(file).text() + '<footer>Updated</footer>')
      },
    }
    const changed = await capture({}, [late])
    expect(await readlink(latest)).not.toBe(current)
    expect(changed.capture.incremental.viteGraph).toBe(false)
    expect(changed.capture.reusedStates).toBe(0)
  }), 60000)

test('an explicitly preloaded route is a runtime dependency even when its component stays unmounted', () =>
  project(frameworks[2], async ({ capture, component, root, write }) => {
    const source = await Bun.file(join(root, 'main.jsx')).text()
    await write('main.jsx', source + '\nwindow.ready = Promise.all([window.ready, routes.B()])')
    await capture()
    await component('B', 'new preloaded route')
    const updated = await capture()
    expect(updated.capture.incremental.viteGraph).toBe(true)
    expect(updated.capture.reusedStates).toBe(0)
  }), 30000)

test('changing shared executable code or an import target invalidates all its dependents', () =>
  project(frameworks[1], async ({ capture, root, write }) => {
    const source = await Bun.file(join(root, 'main.jsx')).text()
    await write('main.jsx', "import './shared.js'\n" + source)
    await write('shared.js', 'document.body.style.color = "blue"')
    await capture()
    await write('shared.js', 'document.body.style.backgroundColor = "navy"')
    expect((await capture()).capture.reusedStates).toBe(0)
    const oldB = await Bun.file(join(root, 'B.vue')).text()
    await write('Other.vue', oldB.replace('页面 B', 'different'))
    await write('main.jsx', "import './shared.js'\n" + source.replace('./B.vue', './Other.vue'))
    const changed = await capture()
    expect(changed.capture.reusedStates).toBe(0)
    expect(changed.capture.incremental.viteGraph).toBe(true)
  }), 30000)
