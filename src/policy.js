import { z } from 'zod'
import { join } from 'node:path'
import { generation, regularFile } from './evidence-files.js'
import { fingerprint, hashInputs } from './contract.js'
import { keyOf, sliceFor, policyTarget, digestID, framePage, id, mediaRef } from './slices.js'

const settings = z.strictObject({
  task: id, rules: id, model: id, version: id, context: z.json().optional(),
  targets: z.array(policyTarget).min(1), inputs: z.array(z.string().min(1)).optional(),
  inspect: z.custom(fn => typeof fn === 'function'),
})
const citation = z.strictObject({ observationId: digestID, evidence: z.array(mediaRef).min(1) })
const finding = z.strictObject({
  severity: z.enum(['critical','high','medium','low','info']), title: z.string().regex(/\S/),
  status: z.enum(['unverified','verified']).default('unverified'), detail: z.string().optional(),
  acceptance: z.string().optional(), reproduce: z.array(z.string()).optional(), confidence: z.number().min(0).max(1).optional(),
  evidence: z.array(mediaRef).optional(), members: z.array(citation).optional(),
})
const notes = z.array(z.union([z.string(),finding]))

// A matching screenshot alone cannot turn an independent edge into the
// continuous step. Multi-target findings bind each citation to its observation.
function scopeOf(slice, rows) {
  const multi = slice.kind === 'journey' || slice.kind === 'group'
  const targets = slice.kind === 'journey' ? slice.steps :
    slice.kind === 'group' ? slice.members.flatMap(m => m.slice ?? []) : [slice]
  const scoped = new Map(), files = new Set()
  for (const { record, observation } of targets) {
    const refs = new Set(observation.media)
    const frames = []
    for (let i = 0; i < (record.frameCount ?? 0); i += framePage) {
      const page = rows.get(JSON.stringify(['frames', observation.id, i]))
      for (const frame of page.frames) {
        frames.push(frame)
        refs.add(frame.src)
      }
    }
    for (const name of refs) files.add(name)
    scoped.set(observation.id, { verified: record.verified, refs, frames })
  }
  function check(items) {
    const findings = notes.parse(items)
    for (const item of findings) {
      if (typeof item === 'string') continue
      const verified = item.status === 'verified'
      if ((multi && item.evidence) || (!multi && item.members))
        throw Error('Use observation-bound citations for multi-target findings')
      const sources = multi ? item.members ?? [] :
        [{ observationId: slice.observation.id, evidence: item.evidence ?? [] }]
      const distinct = new Set()
      for (const { observationId, evidence } of sources) {
        const target = scoped.get(observationId)
        if (!target || distinct.has(observationId) || evidence.some(ref => !target.refs.has(ref)) ||
            (verified && (!target.verified || !evidence.length))) throw Error('Unrelated policy evidence')
        distinct.add(observationId)
      }
      if (verified && distinct.size < (slice.kind === 'group' ? 2 : 1))
        throw Error('Insufficient independently observed targets')
    }
    return findings
  }
  return { check, files, scoped }
}

async function previousResults(latest) {
  try {
    const data = JSON.parse(await regularFile(await generation(latest), 'manifest.json', 128 * 1024 * 1024))
    return new Map(data.policyReviews.filter(r => r.cacheKey &&
      r.checksum === fingerprint([r.cacheKey, r.findings])).map(r => [r.cacheKey, r.findings]))
  } catch {
    // Old, absent and incomplete manifests are not usable policy inputs.
    return new Map()
  }
}

// A receipt only attests that the original observation was rechecked.
// Keep its source batch, timestamp, execution, geometry and media in the key.
function evidenceIdentity(slice) {
  return JSON.parse(JSON.stringify(slice, (key, value) => key === 'revalidation' ? undefined : value))
}

async function identity(config) {
  const { task, rules, model, version, context, inspect, inputs } = settings.parse(config)
  return fingerprint([task, rules, model, version, context, String(inspect),
    String(scopeOf), String(sliceFor), inputs, inputs?.length ? await hashInputs(inputs) : null])
}

export async function runPolicy({ dir, latest, rows, policy, signal, cache, batchId }) {
  const key = await identity(policy)
  const { task, rules, model, context, targets, inspect } = settings.parse(policy)
  const previous = cache ? await previousResults(latest) : new Map()
  const seen = new Set(), results = []
  for (const target of targets) {
    signal?.throwIfAborted()
    const handle = JSON.stringify(keyOf(target))
    if (seen.has(handle)) throw Error('Duplicate policy target')
    seen.add(handle)
    const slice = await sliceFor(target, key => rows.get(JSON.stringify(key)))
    if (!slice) throw Error('Unknown policy target')
    const { check, files, scoped } = scopeOf(slice, rows)
    const cacheKey = fingerprint([key, target, evidenceIdentity(slice)])
    let findings
    if (previous.has(cacheKey)) {
      try { findings = check(previous.get(cacheKey)) } catch {}
    }
    const cached = findings !== undefined
    if (!cached) {
      const value = await inspect(structuredClone({ ...slice, batchId }), {
        signal, task, rules, model, context: structuredClone(context),
        asset(ref) {
          if (!files.has(ref)) throw Error('Asset outside policy target')
          return join(dir, ref)
        },
        frames(observationId) {
          if (!scoped.has(observationId)) throw Error('Observation outside policy target')
          return structuredClone(scoped.get(observationId).frames)
        },
      })
      signal?.throwIfAborted()
      findings = check(value)
    }
    results.push({ target, findings, cached, ...(cache && { cacheKey, checksum: fingerprint([cacheKey, findings]) }) })
  }
  if (key !== await identity(policy)) throw Error('Review policy changed during evaluation')
  return results
}
