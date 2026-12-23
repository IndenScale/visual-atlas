// Run only against a stable checkout. Capture intentionally fails if a collector
// source, endpoint or host output changes before the publication switches.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readlink, rename, rm, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { cpus } from 'node:os'
import { build } from 'vite'
import { viteAtlas } from '../src/hosts.js'
import { distribution } from '../src/performance.js'
import { readPerformance, verifyExperience, readExperience } from '../src/verify.js'
import { orderConfig, writeHost, previewStyle, sharedStyle } from './benchmark-host.js'
import { action } from './orders.js'

const local = resolve(import.meta.dir,'../.local')
const cli = resolve(import.meta.dir,'../scripts/cli.js')
await mkdir(local,{recursive:true})
const workspace = await mkdtemp(join(local,'orders-'))
const output = join(local,'benchmark.json')
const rows = []
const report = {
  runtime: { bun:Bun.version, platform:process.platform, arch:process.arch, cpu:cpus()[0].model },
  builds:rows, limits:[
    'Only local routed responses. No production network or backend is measured.',
    'File byte counters are logical, not hardware I/O. Wall time includes host build or CLI startup.',
    'Full-capture comparisons use stable pixels and graph records, not video sampling time or physical FPS.',
    'Journeys count distinct configured tasks separately from repeated observations.',
  ],
}
const json = path => Bun.file(path).json()
const bytes = value => Buffer.byteLength(JSON.stringify(value))
const elapsed = t => Math.round((performance.now()-t)*100)/100
const latest = dir => join(dir,'.local/visual-atlas/latest')
async function collect(dir, tag, start, root) {
  const path = root ? join(dir,root,'latest') : latest(dir)
  const ms = elapsed(start)
  const packet = await readExperience(path)
  const {capture, policyReviews} = await json(join(path,'manifest.json'))
  const media = packet.media.map(m => Bun.file(join(path,m.ref)).size)
  assert.equal((await verifyExperience(path)).batchId,packet.batchId)
  rows.push({
    tag, ms, batchId:packet.batchId, environment:packet.environment,
    targets: {states:packet.states.map(s=>s.id), edges:packet.edges.map(e=>[e.from,e.action,e.to]),
      journeys:packet.journeys.map(j=>j.id)},
    executions:capture.executions, mediaBytes:capture.mediaBytes, referencedBytes:media.reduce((a,b)=>a+b,0),
    packetBytes:bytes(packet), indexBytes:Bun.file(join(path,'index.json')).size,
    recordsBytes:Bun.file(join(path,'records.json')).size,
  })
  return {packet,capture,policyReviews}
}

function command(dir, stage, name='capture', args=[], env={}) {
  return Bun.spawnSync([process.execPath, cli, name, ...args], {
    cwd:dir, env:{...process.env, ...env, ATLAS_STAGE:stage}, stdin:'ignore', timeout:240000,
  })
}
function success(...args) {
  const result=command(...args)
  if (!result.success) throw Error(result.stderr.toString())
  return result.stdout.toString().trim()
}
async function matrix() {
  const dir=join(workspace,'cli')
  await writeHost(dir)
  const config=orderConfig()
  // Bind one real motion recording and require the same evidence on repeats.
  config.transitions.find(e=>e.from==='desktop-normal/selected-page' && e.action==='preview').motion=true
  config.planning.cases.find(c=>c.id==='page-desktop-normal').motionSteps=[2]
  config.groups=[{id:'previews',task:'orders',fixed:['role'],varying:['width','theme','locale','businessId'],
    members:[{journey:'page-desktop-normal',step:2},{journey:'all-narrow-normal',step:2}]}]
  await Bun.write(join(dir,'visual-atlas.config.ts'), `
    const cfg=${JSON.stringify(config)}
    const stage=process.env.ATLAS_STAGE
    const id='all-narrow-retry'
    if (['add','budget'].includes(stage)) cfg.planning.required=[id]
    if (stage==='budget') { cfg.planning.required=[...cfg.planning.select,id]; cfg.planning.maxCases=4 }
    if (stage==='add') {
      cfg.performance={repeats:2,trace:true,targets:[{id:'retry',journey:id,readyDefinition:'order-result-visible'}]}
      cfg.planning.cases.find(row=>row.id===id).measurements=['retry']
    }
    if (stage==='no-video') cfg.transitions.forEach(e=>delete e.motion)
    if (stage==='abort') {
      const control=new AbortController()
      cfg.signal=control.signal
      cfg.cache=false
      let sessions=0
      cfg.reset=()=>{ if (++sessions===2) control.abort(Error('host-abort')) }
    }
    if (stage==='tamper') cfg.reviewer={version:'bad',inspect:async ({state},{asset})=>{
      await Bun.write(asset(state.image),'changed')
      return []
    }}
    export default cfg
  `)
  const buildStage=async stage=>{
    const start=performance.now()
    assert.equal(resolve(dir,success(dir,stage)),latest(dir))
    const snapshot=await collect(dir,'cli-'+stage,start)
    const {scope}=JSON.parse(success(dir,stage,'coverage'))
    rows.at(-1).coverage={plan:scope.plan, combinations:scope.combinations, pairwise:scope.pairwise,
      executed:scope.executed, fresh:scope.freshExecutions, executions:scope.executions}
    return {...snapshot,scope}
  }
  async function fails(stage, match, env) {
    const before=await readlink(latest(dir))
    const result=command(dir,stage,'capture',[],env)
    assert.equal(result.exitCode,1)
    assert.match(result.stderr.toString(),match)
    assert.equal(result.stdout.length,0)
    assert.equal(await readlink(latest(dir)),before)
    assert.deepEqual((await readdir(join(dir,'.local/visual-atlas'))).sort(),['latest',before])
    assert.equal('run-'+(await verifyExperience(latest(dir))).batchId,before)
  }
  const cold=await buildStage('first')
  const warm=await buildStage('warm')
  for (const {scope,packet} of [cold,warm]) {
    assert.equal(scope.executed,4)
    assert.equal(scope.executions,8)
    assert.deepEqual(scope.combinations,{covered:4,total:8,rate:0.5})
    assert.deepEqual(scope.pairwise,{covered:12,total:12,rate:1})
    assert.equal(scope.plan.rate,1)
    for (const j of packet.journeys) {
      const scope=j.actions[0]
      assert.deepEqual(j.steps.slice(-3).map(s=>s.observedTo),['preview-'+scope,'selected-'+scope,'orders'])
      assert(j.steps.every(s=>s.actionSource==='browser' && s.after && s.before))
      assert.equal(new Set(packet.observations.filter(o=>o.journeyId===j.id).map(o=>o.executionId)).size,1)
    }
  }
  assert.equal(warm.scope.freshExecutions,0)
  assert.equal(warm.capture.executions.captures,0)
  assert.equal(warm.capture.mediaBytes.written,0)
  assert(warm.capture.mediaBytes.reused>0)
  await fails('budget',/required-over-budget/)
  await fails('abort',/host-abort/)
  await fails('no-engine',/requires Google Chrome Headless Shell/,{PLAYWRIGHT_BROWSERS_PATH:join(dir,'missing')})
  await fails('no-video',/required scenario evidence/)
  await fails('tamper',/changed|digest|integrity|invalid/i)
  const {scope,packet}=await buildStage('add')
  assert.deepEqual(scope.combinations,{covered:5,total:8,rate:5/8})
  const retry=packet.journeys.find(j=>j.id==='all-narrow-retry')
  assert.deepEqual(retry.steps.map(s=>s.observedTo),['selected-all','error-all','preview-all','selected-all','orders'])
  const environment=packet.scenarios.find(s=>s.id===retry.scenarioId).observed
  assert.equal(environment.locale,'de-DE')
  assert.equal(environment.theme,'dark')
  assert.equal(environment.width,390)
  const timed=await readPerformance(latest(dir))
  for (const sample of timed.results[0].samples) {
    assert.equal(sample.status,'ok')
    assert.equal(sample.steps[1].network.errors,1)
    assert.equal(sample.steps[2].network.errors,0)
    assert(sample.steps[2].readyMs >= 40 && sample.steps[2].feedbackMs < sample.steps[2].readyMs)
  }
  report.retryMs=distribution(timed.results[0].samples.map(s=>s.steps[2].readyMs))
  const group=JSON.parse(success(dir,'read','group',['previews']))
  assert.equal(group.members.length,2)
  assert.equal(group.missing.length,0)
  assert.equal(group.batchId,packet.batchId)
  assert.equal(packet.edges.some(e=>e.from.startsWith('desktop') && e.to.startsWith('narrow')),false)
}

async function frontier() {
  const dir=join(workspace,'frontier')
  await writeHost(dir)
  const cfg=orderConfig(false)
  cfg.states=cfg.states.filter(s=>s.businessId==='orders')
  cfg.transitions=[]
  cfg.journeys=[]
  cfg.requireInteractions=false
  cfg.exploration={mode:'discovered',maxActions:0,actions:[action('page'),action('all')]}
  const config=join(dir,'visual-atlas.config.ts')
  await Bun.write(config,'export default '+JSON.stringify(cfg))
  const start=performance.now()
  success(dir,'limits')
  const {packet}=await collect(dir,'cli-frontier',start)
  assert.equal(packet.exploration.complete,false)
  assert(packet.skipped.some(s=>s.reason==='action-limit'))
  cfg.requirements={reachable:['preview-all']}
  await Bun.write(config,'export default '+JSON.stringify(cfg))
  const result=command(dir,'limits')
  assert.equal(result.exitCode,1)
  assert.match(result.stderr.toString(),/missingReachable/)
  assert.equal((await verifyExperience(latest(dir))).batchId,packet.batchId)
}

// Controller time and visual observations are separate. Only controlled
// stills and the actual visited identities participate in the equality check.
function staticGraph(packet) {
  const step=({from,to,action,observedFrom,observedTo,before,after}) =>
    [from,action,to,observedFrom,observedTo,before,after]
  return {
    points:packet.states.map(s=>[s.id,s.businessId,s.scenarioId,s.path,s.reachability,s.image]),
    links:packet.edges.map(step),
    paths:packet.journeys.map(j=>[j.id,j.steps.map(step)]),
  }
}
async function incremental() {
  const {openReader} = await import('../src/query.js')
  const dir=join(workspace,'vite')
  await writeHost(dir,true)
  const config=orderConfig(false)
  config.endpoints["/api/preview"].delayMs=125
  const point='desktop-normal/preview-page'
  const reports='desktop-normal/reports'
  const perf=performanceOptions()
  let reviews=0
  async function capture(tag, options={}) {
    const start=performance.now()
    const policy={task:'verify-order', model:'local', version:'1', rules:options.rules ?? 'a',
      targets:[{journey:'twenty',step:8}], inspect(slice) {
        assert.equal(slice.step,8)
        reviews++
        return []
      }}
    const {rules, ...overrides}=options
    await build({root:dir, configFile:false, logLevel:'silent',
      plugins:[viteAtlas({...config,index:true,policy,...overrides})]})
    return collect(dir, 'vite-'+tag, start, overrides.root)
  }
  const initial=await capture('first')
  assert.equal(initial.packet.journeys.find(j=>j.id==='twenty').steps.length,20)
  const warm=await capture('hit',{performance:perf})
  assert.equal(warm.capture.mediaBytes.written,0)
  assert.equal(warm.capture.executions.captures,0)
  assert.equal(reviews,1)
  const timed=await readPerformance(latest(dir))
  assert.equal(timed.results[0].samples.length,5)
  const reader=await openReader(latest(dir))
  try {
    const times=[]
    const results=await Promise.all(Array.from({length:100},async()=>{
      const start=performance.now()
      const result=await reader.query('step',['twenty',8])
      times.push(elapsed(start))
      assert.equal(result.step,8)
      assert.equal(result.record.action,'back')
      assert.equal(result.batchId,warm.packet.batchId)
      assert.equal(result.steps,undefined)
      return result
    }))
    report.reads={logical:results.length, ms:distribution(times), stepBytes:bytes(results[0]),
      fullJourneyBytes:bytes(warm.packet.journeys.find(j=>j.id==='twenty'))}
    // Start a second queue at the last host hook before the atomic switch.
    // A task may finish on the pinned batch or see STALE, never the new batch.
    let duringSwitch
    const changed=await capture('rules',{rules:'b',performance:perf,dispose(){
      duringSwitch=Promise.allSettled(Array.from({length:100},()=>reader.query('step',['twenty',8])))
    }})
    const completed=await duringSwitch
    assert.equal(completed.length,100)
    for (const response of completed) {
      if (response.status==='fulfilled') assert.deepEqual(response.value,results[0])
      else assert.equal(response.reason.code,'STALE')
    }
    report.reads.duringSwitch={logical:completed.length,
      stale:completed.filter(r=>r.status==='rejected').length}
    assert.equal(reviews,2)
    assert.equal(changed.capture.executions.captures,0)
    assert.notEqual((await readPerformance(latest(dir))).results[0].samples[0].at,timed.results[0].samples[0].at)
    await assert.rejects(reader.query('step',['twenty',8]),{code:'STALE'})
  } finally { reader.close() }
  for (const [file,contents,affected] of [
    ['preview.css',previewStyle.replace('#def','#abc'),false],
    ['shared.css',sharedStyle+'body{background:#fbfdfe}',true],
  ]) {
    await Bun.write(join(dir,'public',file),contents)
    const current=await capture(file)
    const manifest=await json(join(latest(dir),'manifest.json'))
    assert.equal(manifest.states.find(s=>s.id===point).cached,false)
    assert.equal(manifest.states.find(s=>s.id===reports).cached,!affected)
    assert.equal(manifest.journeys.find(j=>j.id==='twenty').cached,false)
    const fresh=await capture(file+'-full',{cache:false,root:'.local/full'})
    assert.deepEqual(staticGraph(current.packet),staticGraph(fresh.packet))
  }
}

function performanceOptions() {
  return {repeats:5,server:'local',cacheState:'isolated',
    targets:[{id:'preview',from:'desktop-normal/selected-page',action:'preview',readyDefinition:'preview-visible',
      workload:{revision:'orders',layout:'list',records:50}, budgetMs:2500, enforce:true}]}
}

try {
  await rm(output,{force:true})
  await matrix()
  await frontier()
  await incremental()
  report.buildMs=distribution(rows.map(r=>r.ms))
  report.at=new Date().toISOString()
  const pending=join(workspace,'benchmark.json')
  await Bun.write(pending,JSON.stringify(report,null,2)+'\n')
  await rename(pending,output)
  console.log(output)
} finally { await rm(workspace,{recursive:true,force:true}) }
