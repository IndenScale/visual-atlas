import { z } from 'zod'
import { fingerprint } from './contract.js'

const number = z.number().nonnegative()
const count = z.int().nonnegative()
const positive = z.int().positive()
const list = entry => z.array(entry).max(128)
const mark = z.enum(['missing','invalid','recorded'])
const source = z.enum(['paint','event','long-animation-frame'])
const records = fields => z.strictObject({
  status: z.enum(['unsupported','none-observed','sampled']),
  count, dropped: count, events: list(z.strictObject({ atMs: number, ...fields })),
})

export const timeline = z.strictObject({
  clock: z.literal('document-performance'), timeOriginMs: number, startMs: number,
  marks: z.strictObject({ feedback: mark, content: mark, ready: mark }),
  frames: z.strictObject({
    method: z.literal('requestAnimationFrame'), count, dropped: count,
    status: z.enum(['sampled','insufficient','no-callback']),
    firstMs: number.nullable(), intervalsMs: list(number), estimatedHz: number.optional(),
  }),
  longTasks: records({ durationMs: number }),
  layoutShifts: records({ value: number, recentInput: z.boolean() }),
  pageCLS: z.strictObject({ status: z.enum(['unsupported','partial','observed']), value: number.nullable() }),
})

export const trace = z.strictObject({
  sources: z.array(source).max(3), dropped: count,
  events: list(z.strictObject({ atMs: number, durationMs: number, type: source })),
})

export const totals = z.strictObject({ requests: count, pending: count, errors: count, bodyBytes: count, repeated: count })
export const network = totals.extend({
  clock: z.literal('host-monotonic'), beginMs: number, observedMs: number,
  priorPending: count, pendingAtEnd: count, maxConcurrent: count, background: count, dropped: count,
  waterfall: list(z.strictObject({
    id: positive, startMs: number, endMs: number.optional(), bodyBytes: count.optional(),
    type: z.enum(['document','script','stylesheet','image','font','xhr','fetch','media','other']),
    status: z.enum(['pending','error','complete']), httpStatus: z.int().min(100).max(599).optional(),
    background: z.boolean(), injectedDelayMs: count.max(60000), sequence: positive.max(256).optional(),
    previous: positive.optional(), relation: z.enum(['repeat','after-error','concurrent']).optional(),
  })),
  console: list(z.strictObject({ type: z.enum(['error','warning']), atMs: number })), consoleDropped: count,
  events: list(z.strictObject({
    id: positive, phase: z.enum(['start','headers','body','error']), atMs: number,
  })).optional(),
  eventsDropped: count.optional(),
})

export function observationId(batchId, targetId, sample, index) {
  const { observationId, ...metrics } = sample.steps[index]
  return fingerprint([batchId, targetId, sample.executionId, sample.at, sample.phase, sample.round, index, metrics])
}

export function checkWindow(step, enabled, invalid) {
  const n = step.network
  if (n.requests !== n.waterfall.length + n.dropped || n.background > n.requests ||
      n.pendingAtEnd < n.pending || n.maxConcurrent < Math.max(n.priorPending, n.pendingAtEnd) ||
      !!n.events !== enabled || (n.eventsDropped !== undefined) !== enabled) invalid()
  let pending = 0, errors = 0, total = 0, background = 0, repeated = 0, priorId = 0
  for (const row of n.waterfall) {
    if (row.id <= priorId || row.startMs > n.observedMs || row.previous >= row.id ||
        !!row.previous !== !!row.relation || (row.injectedDelayMs && !row.sequence)) invalid()
    priorId = row.id
    if (row.background) background++
    if (row.previous) repeated++
    if (row.status === 'pending') {
      pending++
      if (row.httpStatus !== undefined || row.endMs !== undefined || row.bodyBytes !== undefined) invalid()
    } else {
      if (!row.httpStatus || (row.status === 'error') !== (row.httpStatus >= 400) ||
          row.endMs === undefined || row.endMs < row.startMs || row.endMs > n.observedMs ||
          row.bodyBytes === undefined) invalid()
      if (row.status === 'error') errors++
      total += row.bodyBytes
    }
  }
  for (const [key, value] of Object.entries({ pending, errors, bodyBytes: total, background, repeated }))
    if (n[key] < value || (!n.dropped && n[key] !== value)) invalid()
  if ([...n.console, ...(n.events ?? [])].some(e => e.atMs > n.observedMs)) invalid()

  const t = step.timeline
  if (['navigation','no-input'].includes(step.status)) {
    if (t || step.trace || step.startEpochMs !== undefined || step.observedMs !== undefined) invalid()
    return
  }
  if (!t || step.observedMs === undefined || t.timeOriginMs + t.startMs !== step.startEpochMs ||
      !!step.trace !== enabled || step.trace?.events.some(e =>
        e.atMs > step.observedMs || !step.trace.sources.includes(e.type))) invalid()
  if ((step.status === 'invalid-marks') !== Object.values(t.marks).includes('invalid')) invalid()
  for (const [field, status] of Object.entries(t.marks)) {
    const ms = step[field + 'Ms']
    if (ms === undefined || ms > step.observedMs ||
        (ms !== null) !== (status === 'recorded' && !(field === 'ready' && step.status === 'invalid-marks'))) invalid()
  }
  for (const row of [t.longTasks, t.layoutShifts])
    if (row.count !== row.events.length || !!row.count !== (row.status === 'sampled') ||
        row.events.some(e => e.atMs > step.observedMs)) invalid()
  if ((t.pageCLS.value === null) !== (t.pageCLS.status === 'unsupported') ||
      (t.layoutShifts.status === 'unsupported') !== (t.pageCLS.status === 'unsupported')) invalid()
  const f = t.frames
  const span = f.intervalsMs.reduce((sum, n) => sum+n, 0)
  const sampled = f.count >= 3 && span > 0
  if (f.count !== f.intervalsMs.length + Number(f.firstMs !== null) ||
      f.firstMs + span > step.observedMs + .001 ||
      f.status !== (sampled ? 'sampled' : f.count ? 'insufficient' : 'no-callback') ||
      (f.estimatedHz !== undefined) !== sampled ||
      (sampled && Math.abs(f.estimatedHz - 1000 * (f.count - 1) / span) > .001)) invalid()
}
