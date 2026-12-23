import { createHash } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { access, lstat, open, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { reviewPacket } from './experience.js'
import { checkedFindings, reviewAssets } from './findings.js'
import { reviewerIdentity, reviewInputs } from './reviewers-cache.js'
import { processIdentity, ReviewError, runReviewerProcess, withReviewerDirectory } from './reviewers-process.js'

const digest = (value) => createHash('sha256').update(value).digest('hex')
const fingerprint = (value) => digest(JSON.stringify(value))
const absolute = (value) => typeof value === 'string' && isAbsolute(value) && !value.includes('\0')
const options = ['command', 'args', 'version', 'inputs', 'timeoutMs', 'maxOutputBytes']

async function sourceDigest(path, signal, executable) {
  try {
    if (!(await stat(path)).isFile()) throw Error()
    if (executable) await access(path, constants.X_OK)
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(path, { signal })) hash.update(chunk)
    return hash.digest('hex')
  } catch {
    signal?.throwIfAborted()
    throw new ReviewError('Reviewer input is missing or unreadable')
  }
}

async function stage(packet, asset, cwd, signal) {
  for (const name of reviewAssets(packet)) {
    signal.throwIfAborted()
    if (typeof name !== 'string' || !/^[a-f0-9]{64}\.(png|mp4|webm)$/.test(name))
      throw new ReviewError('Invalid reviewer media reference')
    const path = asset(name)
    if (!(await lstat(path)).isFile()) throw new ReviewError('Invalid reviewer media file')
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      if (!(await handle.stat()).isFile()) throw new ReviewError('Invalid reviewer media file')
      const bytes = await handle.readFile({ signal })
      if (!bytes.length || digest(bytes) !== name.slice(0, 64)) throw new ReviewError('Reviewer media digest mismatch')
      await writeFile(join(cwd, name), bytes, { flag: 'wx', mode: 0o400, signal })
    } finally {
      await handle.close()
    }
  }
}

export function commandReviewer(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config) ||
      Object.keys(config).some((key) => !options.includes(key)))
    throw new ReviewError('Invalid reviewer configuration')
  const { command, args = [], version, inputs = [], timeoutMs = 180000, maxOutputBytes = 1048576 } = config
  if (!absolute(command) || typeof version !== 'string' || !version.trim() ||
      !Array.isArray(args) || !Array.from(args).every((arg) => typeof arg === 'string' && !arg.includes('\0')) ||
      !Array.isArray(inputs) || !Array.from(inputs).every(absolute) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647 ||
      !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > 64 * 1024 * 1024)
    throw new ReviewError('Invalid reviewer command, version, inputs or limits')
  const argv = [command, ...args]
  const sources = [...new Set([...argv.filter(absolute), ...inputs])]
  const key = fingerprint([
    version, argv, sources, timeoutMs, maxOutputBytes, String(reviewPacket), String(stage), processIdentity,
  ])
  return Object.freeze({
    version: 'command-v1-' + key,
    async [reviewInputs](signal) {
      const hashes = []
      for (const path of sources) hashes.push(await sourceDigest(path, signal, path === command))
      return hashes
    },
    async inspect(evidence, { asset, signal } = {}) {
      return withReviewerDirectory(timeoutMs, signal, async (cwd, active) => {
        const packet = reviewPacket(evidence)
        await stage(packet, asset, cwd, active)
        const output = await runReviewerProcess(argv, {
          cwd, signal: active, maxOutputBytes,
          env: { HOME: cwd, TMPDIR: cwd, PATH: '/usr/bin:/bin', LANG: 'C' },
          stdin: Buffer.from(JSON.stringify(packet) + '\n'),
        })
        try {
          return checkedFindings(JSON.parse(output), packet)
        } catch {
          throw new ReviewError('Invalid reviewer JSON or finding evidence')
        }
      })
    },
  })
}

export function combineReviewers(reviewers) {
  if (!Array.isArray(reviewers) || !reviewers.length) throw new ReviewError('Expected at least one reviewer')
  const members = [...reviewers]
  function failed(index, error) {
    const reason = error instanceof ReviewError ? error.message.replace(/^Reviewer /, '') : 'failed'
    throw new ReviewError('Reviewer #' + (index + 1) + ' ' + reason)
  }
  function version(member, index) {
    try {
      const value = member?.version
      if (!value || typeof member.inspect !== 'function') throw Error()
      return fingerprint(value)
    } catch {
      failed(index)
    }
  }
  members.forEach(version)
  return Object.freeze({
    get version() {
      return 'combined-v1-' + fingerprint(members.map(version))
    },
    async [reviewInputs](signal) {
      const identities = []
      for (const [index, member] of members.entries()) {
        try {
          identities.push(await reviewerIdentity(member, signal))
        } catch (error) {
          failed(index, error)
        }
      }
      return fingerprint(identities)
    },
    async inspect(evidence, context = {}) {
      const packet = reviewPacket(evidence)
      const files = reviewAssets(packet)
      const { signal, asset } = context
      const scoped = asset && ((name) => {
        if (!files.has(name)) throw new ReviewError('Reviewer requested unrelated media')
        return asset(name)
      })
      const findings = []
      for (const [index, member] of members.entries()) {
        signal?.throwIfAborted()
        try {
          const items = await member.inspect(structuredClone(packet), { signal, asset: scoped })
          for (const finding of checkedFindings(items, packet)) findings.push(finding)
        } catch (error) {
          failed(index, error)
        }
      }
      signal?.throwIfAborted()
      return findings
    },
  })
}
