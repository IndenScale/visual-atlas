import { constants } from 'node:fs'
import { copyFile, lstat, rename, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { digest } from './contract.js'
import { generation, regularFile } from './evidence-files.js'

// Internal handoff, never a host-configurable path or media callback.
export const verifiedStage = Symbol('verified capture media')
const name = /^[a-f0-9]{64}\.(png|mp4|webm)$/

// Pin a single previous generation. A readable manifest is a cache candidate,
// never an authority for filesystem paths or bytes.
export async function mediaCache(root, cache, signal) {
  let base, previous
  if (cache) {
    try {
      base = await generation(join(root, 'latest'))
      if (basename(base) === 'latest') throw Error('Expected a local latest generation')
      if ((await lstat(join(base, 'manifest.json'))).isFile()) {
        const data = JSON.parse(await regularFile(base, 'manifest.json', 512 * 1024 * 1024, signal))
        if (data?.schemaVersion === 2 && basename(base) === 'run-' + data.batchId) previous = data
      }
    } catch (e) {
      if (e.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e
    }
  }
  const bytes = { read: 0, written: 0, reused: 0 }
  const retained = new Set(), written = new Set()
  const prior = new Set(Array.isArray(previous?.media) ? previous.media.map(m => m?.ref) : [])
  async function valid(dir, file) {
    const contents = await regularFile(dir, file, Infinity, signal)
    bytes.read += contents.length
    return contents.length > 0 && digest(contents) === file.slice(0, 64)
  }
  async function reusable(file) {
    if (retained.has(file)) return true
    if (typeof file !== 'string' || !name.test(file) || !prior.has(file)) return false
    try {
      if (!(await lstat(join(base, file))).isFile() || !await valid(base, file)) return false
      retained.add(file)
      return true
    } catch (e) {
      if (e.code === 'ENOENT') return false
      throw e
    }
  }
  async function put(temp, data, ext) {
    const file = digest(data) + '.' + ext
    if (!written.has(file) && !await reusable(file)) {
      await writeFile(join(temp, file), data, { flag: 'wx', signal })
      written.add(file)
      bytes.written += data.length
    }
    return file
  }

  // Move new bytes once. Existing bytes require a private copy-on-write clone:
  // a hard link would allow a reviewer to damage the previous generation.
  function stage(temp) {
    return {
      bytes,
      async place(dir, file, ext) {
        signal?.throwIfAborted()
        if (!name.test(file) || !file.endsWith('.' + ext)) throw Error('Unknown capture file')
        const dest = join(dir, file)
        if (written.has(file)) {
          await rename(join(temp, file), dest)
        } else if (retained.has(file)) {
          const source = join(base, file)
          const info = await lstat(source)
          if (!info.isFile()) throw Error('Invalid cached media')
          await copyFile(source, dest, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE)
          const clone = await lstat(dest)
          if (clone.ino === info.ino || clone.size !== info.size) throw Error('Unsafe media clone')
          bytes.reused += info.size
        } else throw Error('Unknown capture file')
        if (!await valid(dir, file)) throw Error('Evidence changed during publication')
      },
    }
  }
  return { previous, reusable, put, stage, bytes }
}
