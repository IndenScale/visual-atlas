#!/usr/bin/env bun
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
const defaultConfig = 'visual-atlas.config.ts'
const args = process.argv.slice(2)
const [command, filename = defaultConfig, ...extra] = args
function fail(error, code = 1) {
  console.error(JSON.stringify({ error: String(error?.message ?? error),
    ...(error?.atlasCode && { code: error.atlasCode }) }))
  process.exitCode = code
}
if (command === 'plan' && !extra.length) {
  try {
    const { planAtlas } = await import('../src/planning.js')
    const { default: config } = await import(pathToFileURL(resolve(filename)).href)
    const options = typeof config === 'function' ? await config() : config
    let result
    try { result = planAtlas(options) } finally { await options?.dispose?.() }
    console.log(JSON.stringify(result))
  } catch (error) { fail(error) }
} else if ((command === 'capture' || (command === 'observe' && args.length === 2)) && !extra.length) {
  const { withCaptureSignals } = await import('../src/signals.js')
  await withCaptureSignals(async (shutdown) => {
    const { buildAtlas } = await import('../src/build.js')
    const file = resolve(filename)
    const { default: config } = await import(pathToFileURL(file).href)
    const options = typeof config === 'function' ? await config() : config
    const build = command === 'observe' ? (await import('../src/runner.js')).observeDeployment : buildAtlas
    const result = await build({
      ...options,
      signal: options.signal ? AbortSignal.any([options.signal, shutdown]) : shutdown,
      inputs: [file, ...(options.inputs ?? [])],
    })
    console.log(result.path)
  }).catch(fail)
} else if (command === 'performance') {
  try {
    const { queryPerformance } = await import('../src/performance-query.js')
    console.log(JSON.stringify(await queryPerformance(args.slice(1))))
  } catch (error) {
    fail(error)
  }
} else if (command === 'mcp') {
  let root
  if (args.length === 3 && args[1] === '--root') root = args[2]
  if (args.length === 2 && args[1].startsWith('--root=')) root = args[1].slice('--root='.length)
  if (args.length > 1 && (!root || root.startsWith('--'))) {
    fail('Invalid MCP arguments', 2)
  } else {
    try {
      const { serve } = await import('../src/mcp.js')
      await serve(root)
    } catch {
      fail('Cannot start Visual Atlas MCP')
    }
  }
} else if (!command || command === '--help' || command === '-h') {
  const { commands } = await import('../src/query.js')
  console.log(JSON.stringify({
    name: 'visual-atlas',
    version: (await import('../package.json')).default.version,
    plan: { defaultConfig, result: 'json' },
    capture: { defaultConfig, result: 'directory', evidence: 'experience.json' },
    observe: { configRequired: true, result: 'observation.json' },
    defaultRoot: '.local/visual-atlas', queryArguments: commands,
    performance: ['summary', 'slowest', 'coverage', 'budgets', 'environment', 'inspect', 'compare', 'trace', 'reference'],
    mcp: { transport: 'stdio', readOnly: true },
  }))
} else {
  const { queryArguments, queryExperience } = await import('../src/query.js')
  let options
  try {
    options = queryArguments(args)
    console.log(JSON.stringify(await queryExperience(options)))
  } catch (error) {
    fail(error, options ? 1 : 2)
  }
}
