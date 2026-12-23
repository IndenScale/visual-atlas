import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { planAtlas, applyPlan, presetConditions } from '../src/planning.js'
import { scopeReport, assertScope, scopeFields } from '../src/scope.js'
import { coverageReport } from '../src/evidence.js'

const cases = ['page','all'].flatMap(scope => ['desktop','narrow'].flatMap(viewport =>
  ['normal','retry'].map(service => {
    const id = [scope,viewport,service].join('-')
    return { id, dimensions: {scope, viewport, service}, journeys: [id, id+'-again'] }
  })))
const graph = {
  scenarios: [{ id: 's', entry: true, width: 390, height: 844, route: '/' }],
  transitions: [{ from: 's', action: 'a', label: 'go', to: 's', safe: true }],
  journeys: cases.flatMap(c => c.journeys.map(id => ({id, entry:'s', actions:['a']}))),
}
function result(planning) {
  const { sampling, journeys } = applyPlan({ ...graph, planning })
  return { ...scopeFields(sampling), coverage: coverageReport({states:[],edges:[]}), states:[], edges:[],
    journeys: journeys.map(j => ({...j, verified:true, steps:[{verified:true,before:'one',after:'two'}]})) }
}

test('distinct cases, pairs, required targets and repeated executions have independent denominators', () => {
  const config = { strategy: 'pairwise', cases }
  const packet = result(config)
  assertScope(packet)
  expect(scopeReport(packet)).toMatchObject({
    plan: {covered:4,total:4}, combinations:{covered:4,total:8}, pairwise:{covered:12,total:12},
    required:{covered:0,total:0,rate:null}, executed:4, executions:8,
  })
  const select = packet.sampling.candidates.filter(c=>c.selected).map(c=>c.id)
  const required = ['all-narrow-retry']
  expect(select).not.toContain(required[0])
  const more = result({ cases, select, required })
  expect(scopeReport(more).combinations).toEqual({covered:5,total:8,rate:5/8})
  more.journeys = more.journeys.filter(j => !j.id.startsWith(required[0]))
  expect(() => assertScope(more)).toThrow('required scenario')
  const missing = result({ cases: cases.map(c=>({...c,motionSteps:[1]})), select })
  expect(() => assertScope(missing)).toThrow('required scenario')
  expect(scopeReport(result({})).combinations).toEqual({covered:0,total:null,rate:null})
})

test('unbound, unsupported and budget-limited combinations stay visible and cannot erase a requirement', () => {
  const broken = structuredClone(cases)
  broken[0].unsupported = 'unsupported-locale'
  broken[1].journeys = []
  const planning = { cases:broken, preset:'release', maxCases:0, required:[cases[2].id] }
  const plan = planAtlas({ ...graph, planning })
  expect(plan.model.candidates.slice(0,4).map(c=>c.reason)).toEqual(['unsupported','unmapped','required','budget'])
  expect(plan.blocked).toEqual([{id:cases[2].id,reason:'required-over-budget'}])
  expect(() => applyPlan({...graph, planning})).toThrow('Blocked')
  expect(() => applyPlan({...graph, planning:{...planning,required:[cases[0].id]}})).toThrow('Blocked')
  expect(() => planAtlas({...graph, transitions:[{...graph.transitions[0],safe:false}]})).toThrow()
  expect(() => planAtlas({...graph, planning:{cases:[...cases,{...cases[0],id:'extra',journeys:[]}]}})).toThrow()
  expect(applyPlan(graph)).toBe(graph)
  const priority = planAtlas({...graph, planning:{preset:'quick', cases, maxCases:1,
    impact:{journeys:{recaptured:[{id:cases[6].id}]}}}})
  expect(priority.journeys).toEqual(cases[6].journeys)
  expect(presetConditions('standard',{theme:['dark']}).every(r=>r.theme==='dark')).toBe(true)
  expect(plan.conditions.some(r=>r.width===800 && r.serviceCondition==='retry')).toBe(true)
  const exclude = [{when:{viewport:'narrow',service:'retry'},reason:'no-retry'}]
  const filtered = planAtlas({...graph, planning:{cases,exclude}})
  expect(filtered.model.candidates.filter(c=>c.unsupported)).toHaveLength(2)
  expect(filtered.journeys).toHaveLength(12)
  expect(() => applyPlan({...graph, planning:{cases,exclude,required:['all-narrow-retry']}})).toThrow('Blocked')
  expect(() => planAtlas({...graph,planning:{cases,exclude:[{when:{bad:'value'},reason:'bad'}]}})).toThrow()
  expect(() => presetConditions('release',{viewport:[{width:-1,height:100}]})).toThrow()
})

test('CLI planning is deterministic without an engine, does not prepare the host or capture pages', async () => {
  const dir = await mkdtemp(join(tmpdir(),'atlas-plan-'))
  try {
    await Bun.write(join(dir,'visual-atlas.config.ts'), 'export default { ...'+
      JSON.stringify({...graph,planning:{preset:'standard',cases,strategy:'pairwise'}})+
      ', reset(){throw Error()}, application(){throw Error()} }')
    const run = () => {
      const child=Bun.spawnSync([process.execPath,join(import.meta.dir,'../scripts/cli.js'),'plan'],
        {cwd:dir,env:{...process.env, PLAYWRIGHT_BROWSERS_PATH:dir}})
      expect(child.exitCode).toBe(0)
      return child.stdout.toString()
    }
    const raw = run()
    expect(run()).toBe(raw)
    expect(JSON.parse(raw).journeys).toHaveLength(8)
    expect(await Bun.file(join(dir,'.local','visual-atlas','latest','experience.json')).exists()).toBe(false)
  } finally { await rm(dir,{recursive:true,force:true}) }
})
