import schema from '../public/experience.schema.json' with { type: 'json' }
import { constants } from 'node:fs'
import { lstat, open, readlink, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'

export async function generation(dir) {
  const info = await lstat(dir)
  if (info.isDirectory()) return realpath(dir)
  if (info.isSymbolicLink() && basename(dir) === 'latest') {
    // Pin this invocation to one complete generation. Only the publisher's
    // own relative link to a real sibling directory may cross a symlink.
    const target = await readlink(dir)
    if (/^run-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(target)) {
      const path = join(await realpath(dirname(dir)), target)
      if ((await lstat(path)).isDirectory()) return path
    }
  }
  throw Error('Expected an evidence directory or local latest generation')
}

export async function locate(root) {
  const input = resolve(root ?? '.local/visual-atlas')
  if (basename(input) === 'experience.json') return generation(dirname(input))
  const base = await generation(input)
  if (basename(input) === 'latest') return base
  const latest = join(base, 'latest')
  try {
    await lstat(latest)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return base
  }
  return generation(latest)
}

export async function regularFile(dir, name, limit = Infinity, signal) {
  signal?.throwIfAborted()
  const path = join(dir, name)
  if (!(await lstat(path)).isFile()) throw Error('Evidence must be a regular file')
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw Error('Evidence must be a regular file')
    if (info.size > limit) throw Error('Evidence exceeds size limit')
    if (!Number.isFinite(limit)) return await handle.readFile()
    // A growing file must not defeat a long-lived reader's byte budget.
    const bytes = Buffer.allocUnsafe(info.size)
    for (let offset = 0; offset < info.size;) {
      signal?.throwIfAborted()
      const { bytesRead } = await handle.read(bytes, offset, info.size - offset, offset)
      if (!bytesRead) throw Error('Evidence changed while reading')
      offset += bytesRead
    }
    if ((await handle.stat()).size !== info.size) throw Error('Evidence changed while reading')
    return bytes
  } finally {
    await handle.close()
  }
}

// Records are addressed by checked offsets, never by caller-supplied paths.
export async function readRange(dir, name, offset, size, signal) {
  signal?.throwIfAborted()
  const handle = await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    if (!info.isFile() || !Number.isSafeInteger(offset) || offset < 0 ||
        !Number.isSafeInteger(size) || size < 1 || offset + size > info.size)
      throw Error('Invalid evidence range')
    const bytes = Buffer.allocUnsafe(size)
    for (let read = 0; read < size;) {
      signal?.throwIfAborted()
      const { bytesRead } = await handle.read(bytes, read, size - read, offset + read)
      if (!bytesRead) throw Error('Evidence changed while reading')
      read += bytesRead
    }
    return bytes
  } finally {
    await handle.close()
  }
}

// Check the selected, fixed schema locally. There are no remote references, executable
// validators or dynamically supplied schemas. Do not include page data in errors.
function check(value, rule, path = 'experience') {
  if (rule.$ref) return check(value, schema.$defs[rule.$ref.slice('#/$defs/'.length)], path)
  function invalid() {
    throw Error('Invalid evidence at ' + path)
  }
  if ('const' in rule && value !== rule.const) invalid()
  if (rule.enum && !rule.enum.includes(value)) invalid()
  if (!rule.type) return
  const types = Array.isArray(rule.type) ? rule.type : [rule.type]
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
  if (!types.includes(type) && !(types.includes('integer') && Number.isSafeInteger(value))) invalid()
  if (type === 'object') {
    for (const key of rule.required ?? []) if (!Object.hasOwn(value, key)) invalid()
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(rule.properties, key)) invalid()
      check(value[key], rule.properties[key], path + '.' + key)
    }
  } else if (type === 'array') {
    if (value.length < rule.minItems) invalid()
    for (let i = 0; i < value.length; i++) check(value[i], rule.items, path + '[' + i + ']')
  } else if (type === 'string') {
    if (value.length > rule.maxLength || (rule.pattern && !new RegExp(rule.pattern).test(value))) invalid()
  } else if (type === 'number') {
    if (
      !Number.isFinite(value) ||
      value < rule.minimum ||
      value <= rule.exclusiveMinimum ||
      value > rule.maximum
    )
      invalid()
  }
}

export function checkRecord(value, type) {
  check(value, schema.$defs[type], type)
}
