import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { rename, rm, writeFile } from 'node:fs/promises'
import { z } from 'zod'
import { fingerprint } from './contract.js'
import { encodePerformance, summarize } from './performance.js'

const policy = z.strictObject({
  origin: z.string(),
  paths: z.array(z.string()).min(1),
  readOnly: z.literal(true),
  build: z.string().trim().min(1).max(128).optional(),
  maxRequests: z.int().min(1).max(5000).default(250),
  intervalMs: z.int().min(500).max(60000).default(1000),
})

// The browser still has only the local virtual origin. Never use a page URL,
// method override, cookie, request headers or a redirect as a fetch destination.
export function deploymentTarget(options) {
  const parsed = policy.safeParse(options.deployment)
  if (!parsed.success || !options.performance ||
      ['application','dist','reset','endpoints','exploration','reviewer','dispose','publishOptions','stateInputs'].some(k => k in options))
    throw Error('Observation requires a read-only deployment and performance targets without build hooks')
  const { origin, paths, build, intervalMs, maxRequests } = parsed.data
  const url = URL.parse(origin)
  if (!url || url.origin !== origin || !(url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['127.0.0.1','[::1]'].includes(url.hostname))))
    throw Error('Expected a canonical HTTPS origin or HTTP loopback origin')
  const approved = new Map()
  for (const path of paths) {
    const target = URL.parse(path,origin)
    if (!target || target.origin !== origin || !path.startsWith('/') || path.startsWith('//') ||
        path !== target.pathname + target.search || target.href !== origin + path)
      throw Error('Expected exact same-origin observation paths')
    approved.set(path,target.href)
  }
  let remaining = maxRequests
  async function application(request) {
    const { pathname, search } = new URL(request.url)
    const address = approved.get(pathname + search)
    if (!address || !['GET','HEAD'].includes(request.method) || --remaining < 0)
      throw Error('Deployment request outside the read-only allowance')
    try {
      const response = await fetch(address, {
        method: request.method, redirect: 'manual', signal: request.signal,
        credentials: 'omit',
      })
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel()
        throw Error()
      }
      const headers = new Headers()
      for (const name of ['content-type','content-language','content-security-policy','x-content-type-options'])
        if (response.headers.has(name)) headers.set(name,response.headers.get(name))
      return new Response(response.body, { status: response.status, headers })
    } catch {
      throw Error('Deployment read failed or returned a redirect')
    }
  }
  return { application, intervalMs, build, identity: fingerprint(parsed.data) }
}

export async function publishObservation(root, data, signal) {
  const path = join(root,'observation.json')
  const temp = join(root,'.observation-'+randomUUID())
  try {
    const performance = data.results.map(r => summarize(data,r))
    await writeFile(temp, encodePerformance(data,null), { flag:'wx', mode:0o600, signal })
    signal.throwIfAborted()
    await rename(temp,path)
    return { path, performance }
  } finally {
    await rm(temp,{force:true})
  }
}
