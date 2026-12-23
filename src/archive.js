import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { observedRecord, referenceTables } from './references.js'
import { linkArrivals } from './exploration-evidence.js'
import { archiveScenarios, assertEnvironment } from './scenarios.js'
import {
  fingerprint,
  inspectPng,
  inspectClip,
  contract,
  replayPaths,
  journeyPlans,
  edgeId,
  coordinate,
  transitionId,
  browserConditions,
} from './contract.js'
import { summarize } from './performance.js'
import { impactReport, reuseReport } from './reuse.js'
import { publish } from './publish.js'
import { evidenceSummary, enforceCoverage, timeline } from './evidence.js'
import { scopeFields } from './scope.js'
import { geometryFields } from './geometry.js'
import { mediaCache, verifiedStage } from './media-cache.js'
import { priorPlan, linkPriors, checkCatalogs } from './priors.js'

const mediaFields = ['image', 'before', 'after', 'clip']

// Bind observations and media references to the input key. Graph reachability
// is recalculated on each run, even when all individual captures can be reused.
function receipt({ evidenceHash, cached, reason, path, pathEntry, reachability, ...record }) {
  return fingerprint(record)
}
function captured(record, captureKey) {
  const item = { ...record, captureKey, cached: false, capturedAt: new Date().toISOString() }
  return { ...item, evidenceHash: receipt(item) }
}
function matchesAction(frame, edge) {
  return edge.input
    ? frame.actionSource === 'browser' && frame.inputType === edge.input.type
    : frame.actionSource === 'adapter' && frame.inputType === undefined
}
function completeStep(step, edge, states) {
  return (
    step?.verified === !edge.unresolved &&
    step.unresolved === edge.unresolved &&
    step.from === edge.from &&
    step.to === edge.to &&
    step.observedFrom === states.get(edge.from).businessId &&
    step.observedTo === states.get(edge.to).businessId &&
    step.beforeAppTheme === states.get(edge.from).appTheme &&
    step.afterAppTheme === states.get(edge.to).appTheme &&
    step.beforeSignature === states.get(edge.from).signature &&
    step.afterSignature === states.get(edge.to).signature &&
    step.action === edge.action &&
    step.label === edge.label &&
    matchesAction(step, edge) &&
    step.before &&
    step.after &&
    step.fidelity &&
    step.motion === !!edge.motion &&
    (!edge.motion ||
      (step.clip &&
        step.encoding?.encoder === 'libx264rgb' &&
        step.encoding.crf === 0 &&
        timeline(step) &&
        step.previewFrames.every((frame) => !!frame.src)))
  )
}

export async function captureArchive({
  root,
  scenarios,
  transitions = [],
  journeys = [],
  requirements,
  skipped,
  explorationSummary,
  method,
  environment,
  revision,
  refresh = [],
  signal,
  cache = true,
  requireInteractions = false,
  reviewer,
  reviewCache,
  publishOptions = {},
  sampling,
  [priorPlan]: priors,
  geometry,
  dependencyStamp,
  index: buildIndex,
  groups,
  policy,
}, { output, versions = new Map(), prefixes = new Map() } = {}) {
  scenarios = archiveScenarios(scenarios, environment)
  const byId = contract(scenarios, transitions, { requireInteractions, requirements })
  const plans = journeyPlans(byId, transitions, journeys)
  if (method !== 'chrome-headless-shell') throw Error('Only isolated Chrome Headless Shell is supported')
  const force = new Set(refresh)
  for (const id of force) if (!byId.has(id)) throw Error('Unknown state requested for refresh: ' + id)
  if (!revision && cache) throw Error('Caching requires a build and data revision')
  const batchId = randomUUID()
  const coordinates = new Map()
  for (const state of scenarios) {
    const context = state.discovered ? byId.get(state.discoveryEntry) : state
    const scenario = coordinate(context)
    coordinates.set(scenario.id, scenario)
  }
  const stamp = fingerprint({ version: 8, revision, environment, method, cache: !!cache })
  // A discovery pass always runs. Only invalidate points whose own entry,
  // action prefix, identity signals or supporting inputs have changed.
  const paths = new Map()
  for (const [id, { scenario, steps }] of prefixes) {
    const points = [scenario.id, ...steps.map(e => e.to)]
    paths.set(id, {
      id: fingerprint([scenario.id, steps.map(e => e.action)]),
      revision: fingerprint([scenario, steps, points.map(key => [byId.get(key), versions.get(key)])]),
      refresh: points.some(key => force.has(key)),
    })
  }
  const keyFor = (s) => fingerprint([stamp, s, versions.get(s.id), paths.get(s.id)?.revision])
  const stateKeys = new Map(scenarios.map((s) => [s.id, keyFor(s)]))
  const edgeKey = (e) => fingerprint([stateKeys.get(e.from), stateKeys.get(e.to), e])
  const journeyKey = ({ journey, steps }) => fingerprint([journey, steps.map(edgeKey)])
  const media = await mediaCache(root, cache, signal)
  const { previous } = media
  function records(items, key = (item) => item.id) {
    if (!Array.isArray(items)) return new Map()
    return new Map(items.filter(Boolean).map((item) => [key(item), item]))
  }
  const stateCache = records(previous?.states)
  const edgeCache = records(previous?.edges, edgeId)
  const journeyCache = records(previous?.journeys)
  async function validMedia(record) {
    const files = mediaFields.map((field) => record[field])
    for (const frame of record.previewFrames ?? []) files.push(frame.src)
    for (const file of files) if (file && !await media.reusable(file)) return false
    return true
  }
  const changes = new Map()
  async function miss(record, key, complete, dependency) {
    if (!cache) return 'disabled'
    if (!record) return 'new'
    if (previous.schemaVersion !== 2 || previous.capture?.context !== stamp) return 'global'
    if (dependency) return dependency
    if (record.evidenceHash !== receipt(record) || !complete()) return 'record'
    if (record.definitionKey !== key) return 'definition'
    const expected = output ? output.key(key, record.resources) : key
    if (!expected) return 'record'
    if (record.captureKey !== expected) {
      if (!output) return 'record'
      if (record.resources === 'all') return 'build'
      const prior = record.dependencies?.inputs
      const changesToInputs = output.proof(record.resources).filter((r,i) => prior?.[i]?.revision !== r.revision)
      changes.set(key, [...new Set(changesToInputs.map(r => r.kind))].sort())
      return 'resource'
    }
    if (output && fingerprint(record.dependencies?.inputs ?? null) !== fingerprint(output.proof(record.resources)))
      return 'record'
    for (const item of record.steps ?? [record]) {
      if (!item.observation || item.observationId !== item.observation.id) return 'record'
      if (!(await validMedia(item))) return 'media'
    }
  }
  const jobs = [],
    states = new Map(),
    edges = new Map(),
    sessions = new Map()
  const reuse = hit => ({ ...hit, cached: true, reason: 'reused' })
  for (const s of scenarios) {
    const hit = stateCache.get(s.id)
    const reason = await miss(hit, stateKeys.get(s.id),
      () => hit.verified === true && hit.observedId === s.businessId && hit.observedAppTheme === s.appTheme &&
        hit.signature === s.signature && hit.variantId === s.variantId &&
        hit.scenarioId === s.scenarioId && hit.image && hit.fidelity && hit.injected,
      (force.has(s.id) || paths.get(s.id)?.refresh) && 'refresh')
    if (reason) jobs.push({ scenario: s, reason })
    else states.set(s.id, reuse(hit))
  }
  for (const e of transitions) {
    const id = edgeId(e), hit = edgeCache.get(id)
    const reason = await miss(hit, edgeKey(e), () => completeStep(hit, e, byId),
      (!states.has(e.from) || !states.has(e.to)) && 'state')
    if (reason) jobs.push({ scenario: byId.get(e.from), edge: e, reason })
    else edges.set(id, reuse(hit))
  }
  for (const plan of plans) {
    const { journey, steps } = plan
    const hit = journeyCache.get(journey.id)
    const reason = await miss(hit, journeyKey(plan), () => (
      hit.verified === true &&
      hit.entry === journey.entry &&
      Array.isArray(hit.steps) &&
      hit.steps.length === steps.length &&
      steps.every((e, i) => completeStep(hit.steps[i], e, byId))
    ), steps.some(e => !edges.has(edgeId(e))) && 'edge')
    if (reason) jobs.push({ ...plan, reason })
    else sessions.set(journey.id, reuse(hit))
  }
  const reused = { reusedStates: states.size, reusedEdges: edges.size, reusedJourneys: sessions.size }
  for (const job of jobs) job.executionId = randomUUID()
  await mkdir(root, { recursive: true })
  const temp = await mkdtemp(join(root, '.capture-'))
  const put = (data, ext) => media.put(temp, data, ext)
  function save(record, key) {
    const job = jobs[index]
    const resources = output?.resources(job)
    const fallback = !cache ? 'disabled' : !output ? 'whole-build' : output.fallback(job)
    const path = paths.get(job.scenario.id)
    const refs = [job.scenario.id, ...(job.steps ?? (job.edge ? [job.edge] : [])).map(e => e.to)]
    const dependencies = {
      context: stamp, scenario: job.scenario.scenarioId,
      local: fingerprint(refs.map(id => [id, versions.get(id)])),
      ...(path && { prefix: { id: path.id, revision: path.revision } }),
      ...(fallback && { fallback }),
      ...(output && { inputs: output.proof(resources) }),
    }
    const item = { ...record, reason: job.reason, definitionKey: key, dependencies,
      ...(changes.has(key) && { changedInputs: changes.get(key) }) }
    return output ? captured({ ...item, resources }, output.key(key, resources)) : captured(item, key)
  }
  let index = 0,
    before,
    sequence = []
  return {
    batchId,
    jobs,
    temp,
    async frame({
      bytes,
      meta,
      observed,
      observedAppTheme,
      observedSignature,
      measured,
      injected,
      clip,
      durationMs,
      frameCount,
      actionAtMs,
      previewFrames,
      actionSource,
      inputType,
    }) {
      const job = jobs[index]
      if (!job) throw Error('Unexpected capture')
      const e = job.edge ?? job.steps?.[sequence.length]
      const expected = e ? (before ? e.to : e.from) : job.scenario.id
      const s = byId.get(expected)
      if (observed !== s.businessId)
        throw Error('Expected state ' + s.businessId + ' but observed ' + (observed ?? 'unknown'))
      if (observedAppTheme !== s.appTheme) throw Error('Application theme mismatch')
      if (observedSignature !== s.signature) throw Error('Exploration signature mismatch')
      assertEnvironment(s, injected)
      assertEnvironment(injected, measured)
      if (meta.width !== s.width || meta.height !== s.height) throw Error('Viewport mismatch: ' + s.id)
      if (meta.warnings?.length) throw Error('Unresolved capture resources: ' + meta.warnings.join(', '))
      const { pixelRatio } = s
      if (meta.devicePixelRatio !== pixelRatio) throw Error('Device scale mismatch: ' + s.id)
      if (meta.theme !== measured.theme) throw Error('Browser theme mismatch')
      const fidelity = {
        method,
        ...browserConditions(measured),
        devicePixelRatio: meta.devicePixelRatio,
        browser: environment.browser,
        ...inspectPng(bytes, { ...s, pixelRatio }),
      }
      const image = await put(bytes, 'png')
      const layout = geometryFields(geometry, meta)
      if (!e) {
        states.set(
          s.id,
          save(
            observedRecord({
              businessId: s.businessId, scenarioId: s.scenarioId,
              appTheme: s.appTheme, observedAppTheme,
              signature: observedSignature, variantId: s.variantId,
              injected: browserConditions(injected),
              id: s.id,
              observedId: observed,
              verified: true,
              name: s.name ?? s.id,
              group: s.group ?? s.profile ?? '',
              ...(s.discovered
                ? { discovered: true, discoveryEntry: s.discoveryEntry }
                : { route: (s.cacheRoute ?? s.route).split(/[?#]/)[0] }),
              role: s.role,
              profile: s.profile,
              theme: s.theme,
              width: s.width,
              height: s.height,
              entry: !!s.entry,
              pageOverflow: meta.pageOverflow,
              scrollAreas: meta.scrollAreas,
              ...layout,
              fidelity,
              image,
            }, batchId, job.executionId),
            stateKeys.get(s.id),
          ),
        )
      } else if (!before) {
        before = { image, observed, observedAppTheme, observedSignature, layout }
        return
      } else {
        if (!matchesAction({ actionSource, inputType }, e))
          throw Error('Unexpected action source: ' + edgeId(e))
        const edge = {
          transitionId: transitionId(e, byId),
          scenarioId: s.scenarioId,
          from: e.from,
          action: e.action,
          label: e.label,
          to: e.to,
          observedFrom: before.observed,
          observedTo: observed,
          beforeAppTheme: before.observedAppTheme,
          afterAppTheme: observedAppTheme,
          beforeSignature: before.observedSignature,
          afterSignature: observedSignature,
          actionSource,
          ...(inputType ? { inputType } : {}),
          verified: !e.unresolved,
          ...(e.unresolved && { unresolved: true }),
          ...(e.discovered ? { discovered: true, discoveryEntry: e.discoveryEntry } : {}),
          before: before.image,
          after: image,
          ...(geometry && { beforeGeometry: before.layout.geometry, afterGeometry: layout.geometry }),
          ...(geometry?.diagnostics && {
            layoutDiagnostics: { before: before.layout.layoutDiagnostics, after: layout.layoutDiagnostics },
          }),
          motion: !!e.motion,
          fidelity,
        }
        if (e.motion) {
          inspectClip(clip)
          if (!timeline({ previewFrames, frameCount, durationMs, actionAtMs }))
            throw Error('Invalid recording timeline')
          edge.clip = await put(clip, 'mp4')
          edge.encoding = { encoder: 'libx264rgb', crf: 0 }
          edge.durationMs = durationMs
          edge.frameCount = frameCount
          edge.actionAtMs = actionAtMs
          edge.previewFrames = []
          for (const frame of previewFrames) {
            signal?.throwIfAborted()
            inspectPng(frame.bytes, { ...s, pixelRatio, allowBlank: true })
            edge.previewFrames.push({ src: await put(frame.bytes, 'png'), atMs: frame.atMs })
          }
        }
        before = undefined
        if (job.journey) {
          sequence.push(observedRecord(edge, batchId, job.executionId, job.journey.id, sequence.length + 1))
          if (sequence.length < job.steps.length) return
          sessions.set(
            job.journey.id,
            save(
              {
                ...job.journey,
                scenarioId: s.scenarioId,
                executionId: job.executionId,
                steps: sequence,
                verified: true,
              },
              journeyKey(job),
            ),
          )
          sequence = []
        } else edges.set(edgeId(e), save(observedRecord(edge, batchId, job.executionId), edgeKey(e)))
      }
      index++
    },
    revision: fingerprint([stamp, output?.revision, [...versions]]),
    async finish(performanceReport) {
      if (
        index !== jobs.length ||
        before ||
        sequence.length ||
        states.size !== scenarios.length ||
        sessions.size !== plans.length ||
        edges.size !== transitions.length
      )
        throw Error('Capture incomplete')
      const ordered = transitions.map((e) => edges.get(edgeId(e)))
      const graph = {
        states: replayPaths(
          scenarios.map((s) => states.get(s.id)),
          ordered,
        ),
        edges: ordered,
        journeys: plans.map(({ journey }) => sessions.get(journey.id)),
        capture: {
          mediaBytes: media.bytes,
          dependencyStamp,
          executions: {
            probes: explorationSummary?.probes ?? 0,
            captures: jobs.length,
            states: scenarios.length - reused.reusedStates,
            edges: transitions.length - reused.reusedEdges,
            journeys: plans.length - reused.reusedJourneys,
            steps: jobs.reduce((n, job) => n + (job.steps?.length ?? 0), 0),
          },
          context: stamp,
          revision: fingerprint([stamp, output?.revision, [...versions]]),
          incremental: {
            mode: !cache ? 'off' : output ? 'resources' : 'build',
            viteGraph: output?.viteGraph ?? false,
            wholeBuildRecords: output
              ? [...states.values(), ...edges.values(), ...sessions.values()].filter(r => r.resources === 'all').length
              : cache ? states.size + edges.size + sessions.size : 0,
          },
          method,
          environment,
          ...reused,
        },
      }
      for (const state of graph.states) {
        const scenario = coordinates.get(state.scenarioId)
        scenario.injected ??= state.injected
        scenario.observed ??= browserConditions(state.fidelity)
      }
      Object.assign(graph, referenceTables(batchId, [...coordinates.values()], graph.states, graph.edges, graph.journeys))
      const exploration = linkArrivals(explorationSummary, states, ordered)
      Object.assign(graph, scopeFields(sampling, performanceReport))
      if (priors) graph.capture.priors = linkPriors(priors.report, graph)
      Object.assign(graph, evidenceSummary({ ...graph, requirements, skipped, exploration }))
      enforceCoverage(graph.coverage)
      graph.capture.impact = impactReport(graph, previous)
      const report = reuseReport(graph, graph)
      const path = await publish(root, graph, {
        ...publishOptions,
        index: buildIndex ?? publishOptions.index,
        groups: groups ?? publishOptions.groups,
        policy: policy ?? publishOptions.policy,
        performanceReport,
        signal,
        reviewer,
        cache: reviewCache,
        [verifiedStage]: media.stage(temp),
        [checkCatalogs]: priors?.check,
      })
      return {
        path,
        batchId,
        states: graph.states.length,
        edges: graph.edges.length,
        journeys: graph.journeys.length,
        reuse: report,
        ...(performanceReport && { performance: performanceReport.results.map(r => summarize(performanceReport,r)) }),
        coverage: graph.coverage,
        exploration: graph.exploration,
        ...graph.capture,
      }
    },
    dispose: () => rm(temp, { recursive: true, force: true }),
  }
}
