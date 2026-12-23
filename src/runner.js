import { deploymentTarget, publishObservation } from './deployment.js'
import { setTimeout as delay } from 'node:timers/promises'
import { measurePerformance } from './performance.js'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { readFile, mkdir, rm } from 'node:fs/promises'
import { release } from 'node:os'
import { captureArchive } from './archive.js'
import { fingerprint, hashInputs, contract } from './contract.js'
import { resolveScenarios } from './scenarios.js'
import { identityPolicy } from './identity.js'
import { outputScope, outputSnapshot, stateVersions } from './dependencies.js'
import { endpointSnapshot } from './endpoints.js'
import { resolveShell } from './engine.js'
import { captureJob } from './session.js'
import { explore, explorationMode } from './explore.js'
import { withCaptureSignals } from './signals.js'
import { applyPlan } from './planning.js'
import { priorPlan } from './priors.js'
import { geometryConfig } from './geometry.js'

const dir = fileURLToPath(new URL('.', import.meta.url))
const method = 'chrome-headless-shell'
const flags = [
  '--mute-audio',
  '--disable-notifications',
  '--disable-extensions',
  '--disable-background-networking',
  '--no-first-run',
  '--force-color-profile=srgb',
  '--disable-print-preview',
  '--disable-sync',
]

export function assertSilent(config) {
  for (const key of [
    'browser',
    'browserType',
    'browserURL',
    'wsEndpoint',
    'open',
    'capture',
    'channel',
    'executablePath',
    'headless',
    'userDataDir',
    'launchOptions',
    'connect',
    'args',
    'cdpEndpoint',
  ])
    if (key in config) throw Error('Visual Atlas does not accept browser overrides: ' + key)
  if (config.method && config.method !== method)
    throw Error('Only Chrome Headless Shell capture is available')
  for (const name of [
    'PWDEBUG',
    'PW_DEBUG_CONTROLLER_HEADLESS',
    'PW_TEST_CONNECT_WS_ENDPOINT',
    'SELENIUM_REMOTE_URL',
    'PW_CHROMIUM_ATTACH_TO_OTHER',
    'PLAYWRIGHT_WS_ENDPOINT',
    'PW_TEST_REUSE_CONTEXT',
    'npm_config_pwdebug',
    'npm_package_config_pwdebug',
  ])
    if (process.env[name])
      throw Error('Interactive or remote browser setting is incompatible with silent capture: ' + name)
}
async function launch(ratio, shell) {
  const { chromium } = await import('playwright-core')
  // Private pipe, disposable profile and only the shell resolved by the pinned registry.
  return chromium.launch({
    executablePath: shell.path,
    headless: true,
    // The capture scope handles interruption. Playwright's SIGINT handler
    // would otherwise exit the host process before lock and asset cleanup.
    handleSIGINT: false,
    handleSIGTERM: false,
    chromiumSandbox: true,
    ignoreDefaultArgs: ['--hide-scrollbars'],
    timeout: 15000,
    args: [...flags, '--force-device-scale-factor=' + ratio],
  })
}

function deterministicSettings({ fixedTime, randomSeed }) {
  const settings = {}
  if (fixedTime !== undefined) {
    if (
      typeof fixedTime !== 'string' ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(fixedTime) ||
      !Number.isFinite(Date.parse(fixedTime)) ||
      new Date(fixedTime.slice(0, 10) + 'T00:00:00Z').toISOString().slice(0, 10) !== fixedTime.slice(0, 10)
    )
      throw Error('Expected fixedTime as an ISO 8601 timestamp with a time zone')
    settings.fixedTime = new Date(fixedTime).toISOString()
  }
  if (randomSeed !== undefined) {
    if (!Number.isInteger(randomSeed) || randomSeed < 0 || randomSeed > 0xffffffff)
      throw Error('Expected randomSeed as an unsigned 32-bit integer')
    settings.randomSeed = randomSeed
  }
  return settings
}

// Reset this optional UI-only sequence on document creation, before the adapter.
// Timers, browser cryptography and the host process retain their original behavior.
function seedRandom(seed) {
  Math.random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 4294967296
  }
}

export async function runCapture(options, releaseApplication) {
  if ('deployment' in options) throw Error('Use observeDeployment for read-only observations')
  return withCaptureSignals(shutdown => capture(applyPlan(options), releaseApplication, shutdown))
}

export async function observeDeployment(options) {
  const target = deploymentTarget(options)
  return withCaptureSignals(shutdown => capture({
    ...options, application: target.application, root: options.root ?? '.local/visual-atlas-observe', cache: false,
  }, undefined, shutdown, target))
}

async function capture(options, releaseApplication, shutdown, deployment) {
  assertSilent(options)
  const {
    adapter,
    application,
    transitions = [],
    root,
    inputs = [],
    dataRevision,
    timeoutMs = 20 * 60_000,
    pixelRatio = 2,
    locale = 'zh-CN',
    timezoneId = 'Asia/Shanghai',
    reducedMotion = false,
    exploration,
    reset,
  } = options
  if (
    ['skipped', 'explorationSummary', 'discovered', 'discoveryEntry', 'prefixes'].some((key) => key in options) ||
    [options.scenarios, options.states, transitions].some(
      (list) => Array.isArray(list) && list.some((item) =>
        'discovered' in Object(item) || 'discoveryEntry' in Object(item),
      ),
    )
  )
    throw Error('Discovery metadata is assigned by the runner')
  const provenance = ['schemaVersion', 'scenarioId', 'batchId', 'transitionId', 'observationId',
    'observedId', 'observedFrom', 'observedTo', 'observedAppTheme', 'executionId', 'observations',
    'revalidations', 'injected', 'observed', 'signature', 'variantId', 'unresolved',
    'beforeSignature', 'afterSignature', 'arrivals', 'conflicts']
  for (const item of [options, exploration,
    ...[options.scenarios, options.states, transitions, options.journeys, exploration?.actions].filter(Array.isArray).flat()])
    if (provenance.some(key => key in Object(item))) throw Error('Evidence provenance is assigned by the runner')
  if (reset !== undefined && typeof reset !== 'function') throw Error('Expected reset to be a function')
  const settings = deterministicSettings(options)
  const geometry = geometryConfig(options.geometry)
  const mode = explorationMode(exploration)
  const identity = identityPolicy(exploration?.identity)
  if (mode === 'declared' && exploration?.identity !== undefined)
    throw Error('Exploration identity requires discovered or hybrid mode')
  const scenarios = resolveScenarios(options)
  // A journey can reference discovered edges. Validate it after planning, before capture.
  let states = contract(scenarios, transitions, mode === 'declared' ? options : {})
  if (!root || !adapter || typeof application !== 'function')
    throw Error('Missing root, adapter or application')
  const cache = options.cache ?? Boolean(dataRevision && inputs.length)
  if (cache && (!dataRevision || !inputs.length)) throw Error('Cache requires dataRevision and build inputs')
  const signal = AbortSignal.any([
    shutdown,
    AbortSignal.timeout(timeoutMs),
    ...(options.signal ? [options.signal] : []),
  ])
  signal.throwIfAborted()
  const lock = join(root, '.capturing')
  await mkdir(root, { recursive: true })
  await mkdir(lock)
  let browser, archive, ratio
  const onAbort = () => browser?.close().catch(() => {})
  signal.addEventListener('abort', onAbort)
  try {
    const shell = await resolveShell()
    const build = await Bun.build({
      entrypoints: [join(dir, 'collector.js')],
      target: 'browser',
      format: 'iife',
    })
    if (!build.success) throw new AggregateError(build.logs)
    const seedScript = settings.randomSeed === undefined
      ? ''
      : '(' + String(seedRandom) + ')(' + settings.randomSeed + ');\n'
    const driver =
      seedScript +
      'if(window===window.top){\n' +
      (await build.outputs[0].text()) +
      '\n;\n' +
      (await readFile(adapter, 'utf8')) +
      '\n}'
    const { site, policy, globalInputs } = await outputScope(application, inputs, cache, options.incremental)
    const sources = [
      ...globalInputs,
      adapter,
      ...[
        'engine', 'build', 'dependencies', 'endpoints', 'runner', 'session', 'collector', 'contract', 'archive',
        'capture', 'motion', 'input', 'explore', 'identity', 'exploration-evidence',
        'references', 'evidence', 'experience', 'scenarios', 'paths', 'geometry', 'planning', 'scope', 'media-cache',
        'priors', 'catalog',
      ].map((n) => join(dir, n + '.js')),
    ]
    const engine = { revision: shell.revision, browserVersion: shell.browserVersion }
    const versions = await stateVersions(options.stateInputs, scenarios)
    if (options[priorPlan]) {
      const priors = options[priorPlan]
      options[priorPlan] = { report: priors.report, async check() {
        const current = await stateVersions(options.stateInputs, scenarios)
        if (fingerprint([...current]) !== fingerprint([...versions]))
          throw Error('Rendering inputs changed during publication')
        priors.check()
      } }
    }
    const endpoints = await endpointSnapshot(options.endpoints)
    const output = site && await outputSnapshot(site, endpoints)
    const inputHash = await hashInputs(sources)
    const environment = {
      ...settings,
      devicePixelRatio: pixelRatio,
      locale,
      zone: timezoneId,
      reducedMotion,
      platform: process.platform,
      os: release(),
      arch: process.arch,
    }
    environment.browser = 'Chrome Headless Shell ' + engine.browserVersion
    let observed = false
    async function run(job) {
      if (deployment) {
        if (observed) await delay(deployment.intervalMs, undefined, { signal })
        observed = true
      }
      signal.throwIfAborted()
      const next = job.scenario.pixelRatio ?? pixelRatio
      if (next !== ratio) {
        await browser?.close()
        assertSilent(options)
        browser = await launch(next, shell)
        signal.throwIfAborted()
        if (browser.version() !== engine.browserVersion)
          throw Error('Unexpected Chrome Headless Shell version')
        ratio = next
      }
      try {
        const steps = await captureJob({
          browser, job, archive, application, driver, environment, identity, states: job.states ?? states, signal, reset,
          output: job.measuring ? undefined : output, endpoints, geometry,
        })
        if (job.measuring) return { steps, status: steps.find(s => s.status !== 'ok')?.status ?? 'ok' }
        return steps
      } catch (err) {
        signal.throwIfAborted()
        if (job.measuring && browser.isConnected() && err.measurementFailure)
          return { status: err.name === 'TimeoutError' ? 'timeout' : 'failed', failedStep: job.step, steps: [] }
        if (deployment) throw Error('Read-only deployment capture blocked. Check the allowed paths, redirects and page execution.')
        throw Error(
          (job.probe ? 'Explore ' : 'Capture ') +
            job.scenario.id +
            (job.edge ? ' / ' + job.edge.action : '') +
            ' failed: ' +
            err.message,
          { cause: err },
        )
      }
    }
    const { prefixes, ...plan } = await explore({
      scenarios, transitions, exploration, pixelRatio, signal,
      probe: (job) => run({ ...job, probe: true }),
    })
    states = new Map(plan.scenarios.map(s => [s.id, s]))
    const revision = fingerprint({
      inputHash,
      policy,
      geometry: options.geometry,
      fonts: options.fontRevision,
      endpoints: site ? endpoints.policy : endpoints.revision,
      dataRevision,
      driver,
      application: String(application),
      reset: reset && String(reset),
      flags,
      engine,
      exploration,
    })
    signal.throwIfAborted()
    const scoped = new Map(versions)
    for (const [id, { scenario, steps }] of prefixes) {
      const relevant = [scenario.id, ...steps.map(edge => edge.to)].filter(key => versions.has(key))
      if (relevant.length) scoped.set(id, fingerprint(relevant.map(key => [key, versions.get(key)])))
    }
    if (!deployment) archive = await captureArchive(
      { ...options, ...plan, method, environment, revision, cache, signal,
        dependencyStamp: {
          injection: endpoints.revision, data: fingerprint(dataRevision ?? null),
          collector: inputHash, fonts: fingerprint(options.fontRevision ?? null),
        },
      },
      { output, versions: scoped, prefixes },
    )
    for (const job of archive?.jobs ?? []) {
      if (job.scenario.discovered || job.edge?.discovered) {
        const prefix = prefixes.get(job.scenario.id)
        if (!prefix) throw Error('Missing discovery prefix: ' + job.scenario.id)
        job.prefix = prefix
      }
      await run(job)
    }
    const meterFiles = ['meter','waterfall','measurement','performance','session','input','runner','endpoints','scenarios','contract']
      .map(name => join(dir,name+'.js'))
    const collector = options.performance === undefined ? undefined : await hashInputs(meterFiles)
    const performanceReport = options.performance === undefined ? undefined : await measurePerformance({
      options, plan, environment, collector, run, signal, batchId: archive?.batchId,
      injection: endpoints.revision,
      revision: archive?.revision ?? fingerprint([revision, deployment.identity]),
      mode: deployment ? 'deployment' : 'build', deploymentBuild: deployment?.build,
    })
    await browser?.close()
    browser = undefined
    signal.throwIfAborted()
    // Release host resources before accepting the final inputs or publishing.
    // This also runs on a full cache hit, when no browser was needed.
    await releaseApplication?.(signal)
    signal.throwIfAborted()
    const finalHash = await hashInputs(sources)
    signal.throwIfAborted()
    if (finalHash !== inputHash || (collector && collector !== await hashInputs(meterFiles)) ||
        (site && await hashInputs([site.directory]) !== output.build) ||
        (await endpointSnapshot(options.endpoints)).revision !== endpoints.revision ||
        fingerprint([...await stateVersions(options.stateInputs, scenarios)]) !== fingerprint([...versions]))
      throw Error('Build inputs changed during capture')
    if (deployment) return await publishObservation(root, performanceReport, signal)
    return await archive.finish(performanceReport)
  } finally {
    signal.removeEventListener('abort', onAbort)
    try {
      await browser?.close()
    } finally {
      try {
        await archive?.dispose()
      } finally {
        await rm(lock, { recursive: true, force: true })
      }
    }
  }
}
