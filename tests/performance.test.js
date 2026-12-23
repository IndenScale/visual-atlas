import { rejects } from "node:assert/strict"
import { expect, test } from 'bun:test'
import { mkdtemp, rm, readlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildAtlas } from '../src/build.js'
import { evidenceFiles } from './files.js'
import { readPerformance } from '../src/verify.js'
import { distribution, performanceCoverage } from '../src/performance.js'

async function fixture(run) {
  const dir = await mkdtemp(join(tmpdir(), 'atlas-performance-'))
  try {
    const root = join(dir,'out'), dist = join(dir,'dist'), adapter = join(dir,'driver.js')
    await Bun.write(join(dist,'index.html'), `<!DOCTYPE html><button>Show</button>
    <script>
      performance.mark('atlas:ready')
      let done
      document.querySelector('button').onclick = () => {
        performance.mark('atlas:feedback')
        done = (async () => {
          await (await fetch('/data.txt?private=abc')).text()
          await new Promise(r => setTimeout(r, 35))
          document.body.classList.toggle('detail')
          performance.mark('atlas:content')
          performance.mark('atlas:ready')
        })()
      }
    </script>`)
    await Bun.write(join(dist,'data.txt'),'abc')
    await Bun.write(adapter,`
      window.atlasPrepare = s => { if(s.id === 'detail') document.body.className = 'detail' }
      window.atlasIdentify = () => document.body.className || 'home'
      window.atlasAct = () => document.querySelector('button').click()
      window.atlasWait = () => done
    `)
    const scenarios = ['home','detail'].map(id => ({ id, entry: id === 'home', width: 240, height: 160, route: '/' }))
    const transitions = [
      { from: 'home', to: 'detail', action: 'open', label:'Open', input:{ type:'click', selector:'button' }, safe:true, settleMs:300 },
      { from: 'detail', to:'home', action:'close', label:'Close', safe:true },
    ]
    const journeys = [{ id:'round', entry:'home', actions:['open','close'] }]
    const targets = [{state:'home'}, { from:'home',action:'open' }, {journey:'round'}]
      .map((t,i)=>({...t, id:'p'+i, readyDefinition:'visible-v1', budgetMs:100}))
    await run({ root, dist, adapter, scenarios, transitions, journeys, dataRevision:'v1', performance:{targets,repeats:1} })
  } finally { await rm(dir,{force:true,recursive:true}) }
}

test('independent state, browser input and continuous journey measurement with atomic publication', () => fixture(async config => {
  config.performance.server = 'local-secret-server'
  config.performance.targets[1].workload = { revision: 'host-workload', layout: 'paged' }
  const { path, performance } = await buildAtlas(config)
  const packet = await evidenceFiles(path, ['performance.json'])
  expect(JSON.stringify(packet)).not.toMatch(/local-secret-server|host-workload|visible-v1|startEpochMs/)
  const data = await readPerformance(config.root)
  expect(JSON.stringify(data)).not.toMatch(/private|button|data.txt/)
  expect(data.results[0].samples[0].steps[0].navigation.loadMs).toBeGreaterThan(0)
  const step = data.results[1].samples[0].steps[0]
  expect(step).toMatchObject({status:'ok',actionSource:'browser',network:{requests:1,bodyBytes:3}})
  expect(step.feedbackMs).toBeLessThan(step.contentMs)
  expect(step.readyMs).toBeGreaterThanOrEqual(30)
  expect(step.readyMs).toBeLessThan(300)
  expect(performance[1].budget).toBe('inconclusive')
  const steps = data.results[2].samples[0].steps
  expect(steps.map(s=>s.actionSource)).toEqual(['browser','adapter'])
  expect(performance[2].readyMs.median).toBe(steps[0].readyMs + steps[1].readyMs)
  packet.journeys[0].steps.reverse()
  expect(() => performanceCoverage(data,packet)).toThrow('experience graph')
  const latest = await readlink(path)
  config.performance.targets[1].enforce = true
  await rejects(buildAtlas(config), /inconclusive/)
  expect(await readlink(path)).toBe(latest)
  config.performance.targets[1].enforce = false
  const repeat = await buildAtlas(config)
  expect(repeat.reusedStates).toBe(2)
  expect((await readPerformance(path)).results[1].samples[0].at).not.toBe(data.results[1].samples[0].at)
  await Bun.write(join(path,'performance.json'),'{}')
  await rejects(readPerformance(path), /mismatch/)
}), 30000)

test('small samples do not advertise tail percentiles', () => {
  expect(distribution([2,1,3,4]).median).toBe(2.5)
  expect(distribution([1,2,3,4,5]).p95).toBeUndefined()
  expect(distribution(Array.from({length:20},(_,i)=>i+1)).p95).toBe(19)
})

import { comparePerformance, queryPerformance } from '../src/performance-query.js'
import { summarize } from '../src/performance.js'

test('mark gaps, failed steps, warmup and local queries stay explicit', () => fixture(async config => {
  config.performance.warmup = 1
  await Bun.write(config.adapter, (await Bun.file(config.adapter).text()) + `
    const identify = window.atlasIdentify
    window.atlasIdentify = () => {
      if (window.__atlasRead && identify() === 'detail') throw Error('private')
      return identify()
    }
    const prepare = window.atlasPrepare
    window.atlasPrepare = s => { prepare(s); performance.clearMarks('atlas:ready') }
  `)
  await buildAtlas(config)
  const result = await queryPerformance(['summary','--root',config.root])
  const scope = await queryPerformance(['coverage','--root',config.root])
  expect(scope.unconfigured).toEqual({states:['detail'],edges:[{from:'detail',action:'close',to:'home'}],journeys:[]})
  expect(scope.incomplete.map(r => r.id)).toEqual(['p0','p1','p2'])
  expect(result.results[0].counts).toEqual({unmeasured:1})
  expect(result.results[0].budget).toBe('unmeasured')
  expect(result.results[1].counts).toEqual({failed:1})
  const raw = await queryPerformance(['inspect','p2','--root='+config.root])
  expect(raw.samples.length).toBe(2)
  expect(raw.samples[0].failedStep).toBe(1)
  expect(await queryPerformance(['slowest','--root',config.root])).toEqual([])
  const cli = Bun.spawn([process.execPath,'scripts/cli.js','performance','budgets','--root',config.root],{stdout:'pipe'})
  expect((await new Response(cli.stdout).json()).length).toBe(3)
  expect(await cli.exited).toBe(0)
}), 15000)

test('only stable matched workloads support comparisons and strict budgets', () => {
  const data = {mode:'build',cacheState:'cold',server:'local',warmup:0,results:[{
    target:{id:'x',workload:{revision:'a',layout:'linear'},budgetMs:100,enforce:true},
    path:[],samples:Array.from({length:5},()=>({status:'ok',steps:[{readyMs:100,network:{}}]})),
  }]}
  const current = structuredClone(data)
  const row = current.results[0]
  for (const sample of row.samples) sample.steps[0].readyMs = 150
  expect(comparePerformance(data,current)[0]).toMatchObject({grade:'comparable',deltaMs:50,changeRatio:.5})
  expect(summarize(current,row).budget).toBe('failed')
  row.samples[0].steps[0].readyMs = row.samples[1].steps[0].readyMs = 1
  expect(summarize(current,row).budget).toBe('inconclusive')
  expect(comparePerformance(data,current)[0].grade).toBe('partially-comparable')
  row.target.workload.revision = 'b'
  expect(comparePerformance(data,current)[0].grade).toBe('incomparable')
  expect(comparePerformance(data,current)[0].deltaMs).toBeUndefined()
})
