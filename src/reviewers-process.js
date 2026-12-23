import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Only framework-generated diagnostics cross this boundary. OS errors, child
// output and arbitrary exceptions from other adapters may contain private data.
export class ReviewError extends Error {}

export async function withReviewerDirectory(timeoutMs, signal, work) {
  const deadline = timeoutMs === 0 ? new AbortController().signal : AbortSignal.timeout(timeoutMs)
  const active = signal ? AbortSignal.any([signal, deadline]) : deadline
  let cwd
  try {
    active.throwIfAborted()
    cwd = await mkdtemp(join(tmpdir(), 'atlas-review-'))
    const result = await work(cwd, active)
    active.throwIfAborted()
    return result
  } catch (error) {
    if (signal?.aborted) throw new ReviewError('Reviewer cancelled')
    if (deadline.aborted) throw new ReviewError('Reviewer timed out')
    if (error instanceof ReviewError) throw error
    throw new ReviewError('Reviewer preparation or execution failed')
  } finally {
    if (cwd) await rm(cwd, { recursive: true, force: true }).catch(() => {
      throw new ReviewError('Reviewer cleanup failed')
    })
  }
}

export async function runReviewerProcess(argv, { cwd, signal, env, stdin = 'ignore', maxOutputBytes = 1048576 }) {
  signal.throwIfAborted()
  const child = Bun.spawn(argv, {
    cwd,
    ...(env ? { env } : {}),
    stdin,
    stdout: 'pipe',
    stderr: 'pipe',
    detached: true,
    windowsHide: true,
  })
  const readers = [child.stdout.getReader(), child.stderr.getReader()]
  let failure
  function stop(error) {
    if (failure) return
    failure = error
    // A subprocess may itself be a worker launcher. Terminate the POSIX
    // process group and close both pipes even if a descendant inherited one.
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      child.kill('SIGKILL')
    }
    for (const reader of readers) reader.cancel().catch(() => {})
  }
  const abort = () => stop(new ReviewError('Reviewer cancelled'))
  const chunks = []
  let size = 0
  async function drain(reader, index) {
    try {
      while (!failure) {
        const { done, value } = await reader.read()
        if (done) return
        size += value.byteLength
        if (size > maxOutputBytes) return stop(new ReviewError('Reviewer output limit exceeded'))
        if (index === 0) chunks.push(value)
      }
    } catch {
      stop(new ReviewError('Reviewer pipe failed'))
    }
  }
  signal.addEventListener('abort', abort, { once: true })
  try {
    if (signal.aborted) abort()
    const [code] = await Promise.all([child.exited, ...readers.map(drain)])
    if (failure) throw failure
    if (code !== 0) throw new ReviewError('Reviewer exited unsuccessfully')
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
    } catch {
      throw new ReviewError('Invalid reviewer output encoding')
    }
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

export const processIdentity = createHash('sha256')
  .update(JSON.stringify([String(withReviewerDirectory), String(runReviewerProcess)]))
  .digest('hex')
