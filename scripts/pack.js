import { copyFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import metadata from '../package.json' with { type: 'json' }

const root = resolve(import.meta.dir, '..')
const output = join(root, '.local')
await mkdir(output, { recursive: true })
const temp = await mkdtemp(join(output, 'pack-'))
const archive = 'visual-atlas.tgz'
const skill = 'visual-atlas-skill.zip'
const manifest = 'release.json'
function run(cmd, cwd) {
  const result = Bun.spawnSync(cmd, { cwd, stdout: 'inherit', stderr: 'inherit' })
  if (!result.success) throw Error('Cannot package Visual Atlas with ' + cmd[0])
}
try {
  run([process.execPath, 'pm', 'pack', '--quiet', '--filename', join(temp, archive)], root)
  await mkdir(join(temp, 'visual-atlas'))
  await copyFile(join(root, 'skills/visual-atlas/SKILL.md'), join(temp, 'visual-atlas/SKILL.md'))
  await copyFile(join(root, 'LICENSE'), join(temp, 'visual-atlas/LICENSE'))
  run(['zip', '-Xq', skill, 'visual-atlas/SKILL.md', 'visual-atlas/LICENSE'], temp)
  const assets = []
  for (const name of [archive, skill]) {
    const bytes = await Bun.file(join(temp, name)).bytes()
    assets.push({ name, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') })
  }
  await writeFile(join(temp, manifest), JSON.stringify({
    name: metadata.name, version: metadata.version, license: 'LicenseRef-MITNC-1.0', assets,
  }, null, 2) + '\n')
  if (process.argv.includes('--verify'))
    run([process.execPath, 'tests/release.js', temp], root)
  if (!process.argv.includes('--dry-run'))
    for (const name of [archive, skill, manifest]) await rename(join(temp, name), join(output, name))
} finally {
  await rm(temp, { recursive: true, force: true })
}
