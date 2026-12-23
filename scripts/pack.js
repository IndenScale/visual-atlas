import { copyFile, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import metadata from '../package.json' with { type: 'json' }

const root = resolve(import.meta.dir, '..')
const output = join(root, '.local')
const args = process.argv.slice(2)
const snapshot = args.includes('--snapshot') ? args[args.indexOf('--snapshot') + 1] : null
if (snapshot !== null && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(snapshot))
  throw Error('Expected a full Git object ID after --snapshot')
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
  if (snapshot) {
    // Archive a tree, not a commit. Do not embed a local history identifier or
    // include a draft that happens to match the package's documentation globs.
    const tree = snapshot + '^{tree}'
    // Only the packer and its dependency environment come from this checkout.
    // The runtime, guide, Skill and test harness all come from the same tree.
    run(['git', 'diff', '--exit-code', '--quiet', tree, '--',
      'package.json', 'bun.lock', 'scripts/pack.js', 'tests/release.sh'], root)
    run(['git', 'archive', '--format=tar.gz', '--prefix=package/', '--output=' + join(temp, archive),
      tree, '--', 'package.json', 'README.md', ...metadata.files], root)
  } else {
    run([process.execPath, 'pm', 'pack', '--quiet', '--filename', join(temp, archive)], root)
  }
  await mkdir(join(temp, 'visual-atlas'))
  for (const [input, name] of [['skills/visual-atlas/SKILL.md', 'SKILL.md'], ['LICENSE', 'LICENSE']]) {
    const path = join(temp, 'visual-atlas', name)
    if (snapshot) {
      const result = Bun.spawnSync(['git', 'show', snapshot + ':' + input], { cwd: root })
      if (!result.success) throw Error('Missing Skill file in release snapshot')
      await writeFile(path, result.stdout)
    } else await copyFile(join(root, input), path)
  }
  run(['zip', '-Xq', skill, 'visual-atlas/SKILL.md', 'visual-atlas/LICENSE'], temp)
  const assets = []
  for (const name of [archive, skill]) {
    const bytes = await Bun.file(join(temp, name)).bytes()
    assets.push({ name, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') })
  }
  await writeFile(join(temp, manifest), JSON.stringify({
    name: metadata.name, version: metadata.version, license: 'LicenseRef-MITNC-1.0', assets,
  }, null, 2) + '\n')
  if (args.includes('--verify')) {
    let cwd = root
    if (snapshot) {
      // Test the actual tarball in place. Add only its matching test inputs
      // after extraction, never to the package users download.
      cwd = join(temp, 'package')
      run(['tar', '-xzf', archive], temp)
      run(['git', 'archive', '--format=tar', '--output=' + join(temp, 'tests.tar'),
        snapshot + '^{tree}', '--', 'tests'], root)
      run(['tar', '-xf', join(temp, 'tests.tar')], cwd)
      await symlink(join(root, 'node_modules'), join(cwd, 'node_modules'), 'dir')
      if (args.includes('--acceptance')) run(['sh', 'tests/acceptance.sh'], cwd)
    }
    run([process.execPath, 'tests/release.js', temp, ...(snapshot ? ['--snapshot',snapshot] : [])], cwd)
  }
  if (!args.includes('--dry-run'))
    for (const name of [archive, skill, manifest]) await rename(join(temp, name), join(output, name))
} finally {
  await rm(temp, { recursive: true, force: true })
}
