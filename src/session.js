import { installMeter } from './meter.js'
import { recorder } from './waterfall.js'
import { motion } from './motion.js'
import { executeAction } from './input.js'
import { advertisedActions } from './explore.js'
import { browserConditions } from './contract.js'
import { assertEnvironment } from './scenarios.js'
import { identitySignature, readSignals } from './identity.js'

const origin = 'http://127.0.0.1'

// Playwright's clock also replaces performance.mark and frame scheduling.
// Freeze the application's Date surface only, even during visual capture.
function setBusinessDate(epoch) {
  const NativeDate = Date
  const fixed = new Proxy(NativeDate, {
    apply: () => new NativeDate(epoch).toString(),
    construct(target, args, newTarget) {
      return Reflect.construct(target, args.length ? args : [epoch], newTarget)
    },
  })
  fixed.now = () => epoch
  fixed.prototype.constructor = fixed
  globalThis.Date = fixed
}

// Run inside the page without disclosing the expected endpoint to the adapter.
async function readIdentity(readAppTheme) {
  const { atlasIdentify, atlasStateId } = window
  const identify = atlasIdentify ?? atlasStateId
  if (typeof identify !== 'function') throw Error('Missing atlasIdentify or atlasStateId')
  const observed = await identify.call(window)
  if (typeof observed !== 'string' || !observed.trim()) throw Error('Missing observed state ID')
  if (atlasStateId != null && atlasStateId !== identify && (await atlasStateId.call(window)) !== observed)
    throw Error('Conflicting atlasIdentify and atlasStateId observations')
  if (readAppTheme && typeof window.atlasAppTheme !== 'function') throw Error('Missing atlasAppTheme')
  return {
    id: observed,
    appTheme: readAppTheme ? await window.atlasAppTheme() : undefined,
    environment: {
      width: innerWidth, height: innerHeight, pixelRatio: devicePixelRatio,
      theme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
      touch: navigator.maxTouchPoints > 0, locale: navigator.language,
      timezoneId: new Intl.DateTimeFormat().resolvedOptions().timeZone,
      reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
    },
  }
}

async function resetSession(reset, scenario, signal) {
  signal.throwIfAborted()
  let cancel
  const aborted = new Promise((_, reject) => {
    cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
  })
  try {
    await Promise.race([reset({ scenario: structuredClone(scenario), signal }), aborted])
    signal.throwIfAborted()
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

export async function captureJob({
  browser, job, archive, application, driver, environment, identity, states, signal, reset, output, endpoints, geometry,
}) {
  const { journey, prefix, measuring } = job
  const network = measuring ? recorder(job.trace) : undefined
  const { signature, variantId, ...s } = prefix?.scenario ?? job.scenario
  if (reset) await resetSession(reset, s, signal)
  const matchEndpoint = endpoints.session(s)
  const lifetime = new AbortController()
  const requestSignal = AbortSignal.any([signal, lifetime.signal])
  const injected = browserConditions(s)
  const { width, height, pixelRatio: ratio } = injected
  const viewport = { width, height }
  const context = await browser.newContext({
    viewport,
    screen: viewport,
    deviceScaleFactor: ratio,
    locale: injected.locale,
    timezoneId: injected.timezoneId,
    colorScheme: injected.theme,
    reducedMotion: injected.reducedMotion ? 'reduce' : 'no-preference',
    acceptDownloads: false,
    serviceWorkers: 'block',
    permissions: [],
    hasTouch: injected.touch,
  })
  let failure
  const reject = (err) => {
    failure ??= err
  }
  function check() {
    signal.throwIfAborted()
    if (failure) throw failure
  }
  let measuringPage = false
  try {
    if (environment.fixedTime !== undefined)
      await context.addInitScript(setBusinessDate, Date.parse(environment.fixedTime))
    await context.routeWebSocket('**/*', (ws) => ws.close())
    // Fulfil in memory. There is no local control server and no browser access to the network.
    await context.route('**/*', async (route) => {
      const r = route.request()
      try {
        if (new URL(r.url()).origin !== origin)
          throw Error('External browser request blocked. Supply local build resources.')
        const req = new Request(r.url(), {
          method: r.method(),
          headers: r.headers(),
          body: r.postDataBuffer() ?? undefined,
          signal: requestSignal,
        })
        const observe = output?.request(job, req, r.resourceType())
        const endpoint = matchEndpoint(req, r.resourceType())
        const transfer = network?.begin(r, endpoint)
        let response
        if (endpoint) {
          observe?.endpoint(endpoint)
          response = await endpoint.response(requestSignal)
        } else response = observe ? await application(req, s, observe) : await application(req, s)
        transfer?.headers()
        // Chrome can follow a fulfilled redirect without routing the next
        // request through Playwright. Never hand it a redirect destination.
        if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.has('location'))
          throw Error('Application redirects are blocked. Use the canonical local route.')
        const headers = Object.fromEntries(response.headers)
        delete headers['content-length']
        delete headers['content-encoding']
        if (
          response.status >= 400 &&
          ['font', 'image', 'stylesheet', 'document', 'script'].includes(r.resourceType())
        )
          reject(Error('Failed ' + r.resourceType() + ' resource (' + response.status + ')'))
        const body = Buffer.from(await response.arrayBuffer())
        observe?.finish(response.status, body)
        transfer?.finish(response.status, body.length)
        await route.fulfill({
          status: response.status,
          headers,
          body,
        })
      } catch (e) {
        reject(e)
        await route.abort().catch(() => {})
      }
    })
    if (measuring) await context.addInitScript(installMeter, { trace: job.trace })
    await context.addInitScript({ content: driver })
    const page = await context.newPage()
    page.on('popup', (popup) => {
      reject(Error('Unexpected popup'))
      popup.close().catch(() => {})
    })
    page.on('dialog', (dialog) => {
      reject(Error('Unexpected browser dialog'))
      dialog.dismiss().catch(() => {})
    })
    page.on('pageerror', reject)
    page.setDefaultTimeout(15000)
    if (measuring) {
      page.on('console', message => network.note(message.type()))
      network.arm()
    }
    measuringPage = !!measuring
    await page.goto(origin + s.route, { waitUntil: 'load' })
    check()
    await page.evaluate((scenario) => window.atlasPrepare(scenario), s)
    const themed = job.probe && [...states.values()].some(state =>
      state.scenarioId === s.scenarioId && state.appTheme !== undefined)
    async function identify(expected, destination = false) {
      check()
      const state = states.get(expected)
      const businessId = state?.businessId ?? expected
      const observed = await page.evaluate(readIdentity, state ? state.appTheme !== undefined : !!themed)
      assertEnvironment(injected, observed.environment)
      if (businessId !== undefined && observed.id !== businessId)
        throw Error('Expected state ' + businessId + ' but observed ' + observed.id)
      if (state && observed.appTheme !== state.appTheme) throw Error('Application theme mismatch')
      if (!state && themed && (typeof observed.appTheme !== 'string' || !observed.appTheme.trim()))
        throw Error('Missing application theme during discovery')
      // Only a new probe destination can disagree with a previously seen
      // signature. Every intermediate replay and every formal frame is bound.
      if (destination || state?.signature) {
        observed.actions = await available()
        observed.signals = identity.fields.length || identity.structure || identity.route
          ? await page.evaluate(readSignals, identity) : {}
        observed.signature = identitySignature(observed.actions, observed.signals, identity)
        if (!destination && state.signature !== observed.signature)
          throw Error('Exploration identity changed during replay')
      }
      check()
      return observed
    }
    async function available() {
      const ids = await page.evaluate(() => {
        if (typeof window.atlasActions !== 'function') throw Error('Exploration requires atlasActions')
        return window.atlasActions()
      })
      return advertisedActions(ids)
    }
    async function execute(edge, markAction) {
      const current = await identify(edge.from)
      if (edge.discovered) {
        if (!(current.actions ?? await available()).includes(edge.action))
          throw Error('Exploration action no longer available: ' + edge.action)
        await identify(edge.from)
      }
      return executeAction(page, edge, markAction)
    }
    if (job.probe || prefix) {
      // A discovered state need not have a route or be directly preparable.
      // Replay the path that reached it. Only the last probe may lack a known target.
      let current = s.id
      const steps = job.probe ? job.steps : prefix.steps
      let actual = await identify(current, job.probe && !steps.length)
      for (const [index, edge] of steps.entries()) {
        if (edge.from !== current) throw Error('Non-contiguous exploration steps')
        await execute(edge)
        actual = await identify(edge.to, job.probe && index === steps.length - 1)
        current = edge.to
      }
      if (job.probe) {
        const confirmed = await identify(current, true)
        if (confirmed.id !== actual.id || confirmed.signature !== actual.signature || confirmed.appTheme !== actual.appTheme)
          throw Error('Exploration identity changed')
        const { id, appTheme, actions, signals } = actual
        return { id, appTheme, actions, signals }
      }
      if (current !== job.scenario.id) throw Error('Exploration prefix reached an unexpected state')
    }
    if (measuring) {
      const samples = []
      async function read(origin, source) {
        const metrics = await page.evaluate(value => window.__atlasRead(value), origin)
        check()
        samples.push({ ...source, ...metrics, network: network.snapshot() })
      }
      await identify(job.scenario.id)
      if (!job.steps.length) await read()
      for (const edge of job.steps) {
        job.step = samples.length + 1
        await identify(edge.from)
        if (edge.discovered && !(await available()).includes(edge.action))
          throw Error('Unavailable action')
        const origin = await page.evaluate(type => window.__atlasArm(type), edge.input?.type)
        network.arm()
        const source = await executeAction(page, edge, undefined, true)
        await identify(edge.to)
        await read(origin, source)
      }
      return samples
    }
    async function frame(expected) {
      check()
      await page.waitForLoadState('load')
      const meta = await page.evaluate(options => window.__atlasMeasure(options), geometry)
      if (meta.theme !== (s.theme ?? 'light')) throw Error('Browser theme mismatch')
      const observed = await identify(expected)
      const bytes = await page.screenshot({
        type: 'png',
        scale: 'device',
        fullPage: false,
        animations: 'allow',
        caret: 'initial',
      })
      // A timer or navigation can change the state while Chrome takes the screenshot.
      await identify(expected)
      return { meta, observed: observed.id, observedAppTheme: observed.appTheme,
        observedSignature: observed.signature, measured: observed.environment, injected, bytes }
    }
    async function step(edge) {
      await archive.frame(await frame(edge.from))
      const act = async (markAction) => {
        // Re-check after archiving the before frame and any recording pre-roll.
        const source = await execute(edge, markAction)
        return { ...(await frame(edge.to)), ...source }
      }
      const after = edge.motion
        ? await motion(
            page,
            {
              temp: archive.temp,
              width: Math.round(width * ratio),
              height: Math.round(height * ratio),
              signal,
            },
            act,
          )
        : await act()
      check()
      await archive.frame(after)
    }
    if (journey) {
      // Reuse this page, context and application state. Never prepare an intermediate
      // state or substitute the standalone edge's frames for a continuous execution.
      for (const [i, edge] of job.steps.entries()) {
        try {
          await step(edge)
        } catch (error) {
          throw Error(
            'Journey ' + journey.id + ' step ' + (i + 1) + ' (' + edge.action + '): ' + error.message,
            { cause: error },
          )
        }
      }
    } else if (job.edge) await step(job.edge)
    else await archive.frame(await frame(job.scenario.id))
    check()
  } catch (err) {
    // An aborted navigation may fail before page.goto returns. Prefer the
    // original routing failure without logging a potentially private URL.
    check()
    if (measuringPage && err instanceof Error && !err.environmentMismatch) err.measurementFailure = true
    throw err
  } finally {
    lifetime.abort()
    await context.close()
  }
}
