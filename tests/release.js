// Test the two actual downloads outside the repository's module lookup path.
// No external model, design assets, existing evidence, or browser profile.
import assert from 'node:assert/strict'
import { mkdtemp, readlink, realpath, rm, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { orderConfig, writeHost, previewStyle } from './benchmark-host.js'
import metadata from '../package.json' with { type: 'json' }

const repo = resolve(import.meta.dir, '..')
const args = process.argv.slice(2)
const out = args[0] && !args[0].startsWith('--') ? args[0] : join(repo, '.local')
const snapshot = args.includes('--snapshot') ? args[args.indexOf('--snapshot')+1] : null
if (snapshot !== null) assert.match(snapshot ?? '', /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
const code = join(out,'visual-atlas.tgz')
const skill = join(out,'visual-atlas-skill.zip')
const host = await realpath(await mkdtemp(join(tmpdir(),'atlas-installed-')))
const evidence = join(host,'.local/visual-atlas')
const latest = join(evidence,'latest')
const packet = () => Bun.file(join(latest,'experience.json')).json()
const hash = async file => createHash('sha256').update(await Bun.file(file).bytes()).digest('hex')
async function sourceHash(name) {
  if (!snapshot) return hash(join(repo,name))
  const source=Bun.spawnSync(['git','show',snapshot+':'+name],{cwd:repo})
  assert(source.success,name)
  return createHash('sha256').update(source.stdout).digest('hex')
}

function run(cmd, env, failure) {
  const r=Bun.spawnSync(cmd,{cwd:host,stdin:'ignore',timeout:120000,env:{...process.env,...env}})
  if (failure) {
    assert.equal(r.exitCode,1)
    assert.equal(r.stdout.length,0)
    assert.match(r.stderr.toString(),failure)
  } else if (!r.success) throw Error(r.stderr.toString())
  return r.stdout.toString().trim()
}
const cli=(...args)=>[process.execPath,'x','--bun','--no-install','visual-atlas',...args]
const query=(...args)=>JSON.parse(run(cli(...args)))

try {
  const release=await Bun.file(join(out,'release.json')).json()
  assert.equal(release.name,metadata.name)
  assert.equal(release.version,metadata.version)
  assert.equal(release.license,'LicenseRef-MITNC-1.0')
  assert.deepEqual(release.assets.map(a=>a.name),['visual-atlas.tgz','visual-atlas-skill.zip'])
  for (const item of release.assets) {
    const path=join(out,item.name)
    assert.equal(await hash(path),item.sha256)
    assert.equal(Bun.file(path).size,item.bytes)
  }
  const files=run(['tar','-tzf',code]).split('\n').filter(path =>
    !/^package\/(?:docs\/|docs\/adr\/|public\/|scripts\/|skills\/|skills\/visual-atlas\/|src\/)?$/.test(path))
  for (const required of ['LICENSE','README.md','docs/release.md','skills/visual-atlas/SKILL.md','scripts/cli.js'])
    assert(files.includes('package/'+required), 'Missing '+required)
  // Only the checked-in package metadata may be distributed with a snapshot.
  assert.deepEqual(JSON.parse(run(['tar','-xOf',code,'package/package.json'])),metadata)
  for (const path of files) assert.match(path,
    /^package\/(?:package\.json|LICENSE|(?:README|ROADMAP|TASKS)\.md|(?:src|scripts)\/[a-z0-9-]+\.js|docs\/(?:adr\/)?[a-z0-9-]+\.md|skills\/visual-atlas\/SKILL\.md|public\/experience\.schema\.json)$/)
  assert.deepEqual(run(['unzip','-Z1',skill]).split('\n').sort(),['visual-atlas/LICENSE','visual-atlas/SKILL.md'])
  run(['unzip','-q',skill])
  const instructions=await Bun.file(join(host,'visual-atlas/SKILL.md')).text()
  for (const term of ['plan','capture','verify','summary','step','reuse','planning.priors','Storybook'])
    assert(instructions.includes(term))
  assert.equal(await hash(join(host,'visual-atlas/SKILL.md')),await sourceHash('skills/visual-atlas/SKILL.md'))
  assert.equal(await hash(join(host,'visual-atlas/LICENSE')),await sourceHash('LICENSE'))
  await Bun.write(join(host,'package.json'),JSON.stringify({name:'atlas-consumer',private:true,type:'module'}))
  run([process.execPath,'add','--dev','--ignore-scripts',code])
  const installed=join(host,'node_modules',metadata.name)
  assert.equal((await Bun.file(join(installed,'package.json')).json()).version,metadata.version)
  for (const path of files) {
    const name=path.slice('package/'.length)
    if (name!=='package.json') assert.equal(await hash(join(installed,name)),await sourceHash(name),name)
  }
  run([process.execPath,'--no-install','-e',Object.keys(metadata.exports)
    .map(k=>'await import('+JSON.stringify(metadata.name+k.slice(1))+')').join('\n')])
  assert.equal(query('--help').version,metadata.version)
  await writeHost(host)
  const config=orderConfig(false)
  config.journeys=config.journeys.filter(j=>j.id!=='twenty')
  config.index=true
  await Bun.write(join(host,'visual-atlas.config.ts'), `
    import { singlePage } from '@visual-atlas/core/hosts'
    const options=${JSON.stringify(config)}
    if (process.env.ATLAS_FAILURE==='cancel') options.signal=AbortSignal.abort(Error('cancelled'))
    if (process.env.ATLAS_FAILURE==='missing') options.requirements={journeys:['absent']}
    export default () => singlePage(options)
  `)
  assert.equal(query('plan').estimate.journeys,2)
  assert.equal(resolve(host,run(cli('capture'))),latest)
  const first=await packet()
  assert.equal(first.schemaVersion,2)
  assert.equal(query('verify').batchId,first.batchId)
  assert.equal(query('summary').batchId,first.batchId)
  const step=query('step','all-desktop-normal','2','--batch',first.batchId)
  assert.equal(step.record.observedTo,'preview-all')
  const old=await readlink(latest)
  for (const [env,reason] of [
    [{ATLAS_FAILURE:'cancel'},/cancelled/],
    [{ATLAS_FAILURE:'missing'},/missingJourneys/],
    [{PWDEBUG:'1'},/silent capture/],
    [{PLAYWRIGHT_BROWSERS_PATH:join(host,'absent')},/Headless Shell/],
  ]) {
    run(cli('capture'),env,reason)
    assert.equal(await readlink(latest),old)
    assert.deepEqual((await readdir(evidence)).sort(),['latest',old])
    assert.equal(query('verify').batchId,first.batchId)
  }
  await Bun.write(join(host,'dist/preview.css'),previewStyle.replace('#def','#abc'))
  assert.equal(resolve(host,run(cli('capture'))),latest)
  const updated=await packet()
  assert.notEqual(updated.batchId,first.batchId)
  assert.equal(query('verify').batchId,updated.batchId)
  const reuse=query('reuse')
  assert.equal(reuse.states.reused,4)
  assert.deepEqual(reuse.states.recaptured.map(s=>s.id).sort(),['desktop-normal/preview-all','desktop-normal/preview-page'])
  assert.equal(reuse.journeys.recaptured.length,2)
  assert.deepEqual((await readdir(evidence)).sort(),['latest','run-'+updated.batchId])
  // Add the local catalogs to an installed host after its first capture.
  const choices=['all','page']
  const title='Orders/Scope'
  await Bun.write(join(host,'themes.json'),JSON.stringify({themes:['light']}))
  await Bun.write(join(host,'stories.json'),JSON.stringify({v:5,entries:Object.fromEntries(
    choices.map(name=>[name,{id:name,name,title,type:'story'}]))}))
  config.planning={priors:{
    tokens:{file:'themes.json',version:'1'},storybook:{file:'stories.json',version:'2'},
    mappings:choices.map(story=>({theme:'light',story,target:{journey:story+'-desktop-normal',step:2}})),
    groups:[{id:'scope',task:'orders',by:'variant',component:title,theme:'light'}],
    requireAll:true,
  }}
  await Bun.write(join(host,'visual-atlas.config.ts'),'export default '+JSON.stringify(config))
  assert.equal(query('plan').priors.unmapped.length,0)
  assert.equal(resolve(host,run(cli('capture'))),latest)
  const mapped=await packet()
  assert.equal(query('verify').batchId,mapped.batchId)
  assert.equal(query('verify-group','scope').complete,true)
  assert.deepEqual(query('group','scope').members.map(m=>m.slice.record.observedTo),['preview-all','preview-page'])
  await Bun.write(join(host,'stories.json'),JSON.stringify({v:5,entries:{}}))
  run(cli('capture'),{},/Storybook component/)
  assert.equal(query('verify').batchId,mapped.batchId)
  // Queries must not evaluate the host's configuration or select a browser.
  await Bun.write(join(host,'visual-atlas.config.ts'),"throw Error('unexpected capture')")
  assert.equal(query('point','desktop-normal/orders').batchId,mapped.batchId)
} finally { await rm(host,{recursive:true,force:true}) }
