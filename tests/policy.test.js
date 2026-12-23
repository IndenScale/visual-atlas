import { test, expect } from 'bun:test'
import { rejects } from 'node:assert/strict'
import { join } from 'node:path'
import { readlink } from 'node:fs/promises'
import { openReader } from '../src/query.js'
import { readExperience, verifyExperience } from '../src/verify.js'
import { buildAtlas } from '../src/build.js'
import { chain, local } from './index-data.js'
import { ordersSite, orderPlan, desktop, narrow } from './orders.js'

const target = { journey:'walk', step:8 }
const group = { id:'compare', task:'return', fixed:['width'], varying:['businessId'],
  members:[{state:'s0'}, target] }
const setup = { groups:[group], index:undefined }
const basePolicy = { version:'1', task:'check-order', model:'local', rules:'v1', targets:[target] }
const file = (path, name) => Bun.file(join(path, name))
const reviews = async result => (await file(result.path,'manifest.json').json()).policyReviews

test('same-build comparisons preserve both order scopes, measured conditions, missing members and independent media', () =>
  ordersSite(async site => {
    const plan = orderPlan([{ ...desktop,width:420,height:280 },{ ...narrow,width:360,height:275,pixelRatio:1 }])
    const members = [{journey:'desktop/page',step:2,measurement:'small'}, {journey:'narrow/all',step:2,measurement:'wide'}]
    const groups = [
      { id:'previews', task:'orders', fixed:['role'], varying:['businessId','width','theme'], members },
      { id:'absent', task:'orders', fixed:['theme'], members:[...members,{state:'unknown'}] },
    ]
    const performance = { repeats:1, targets:members.map(m => ({
      journey:m.journey, id:m.measurement, readyDefinition:'visible',
    })) }
    const { path } = await buildAtlas({ ...site,...plan,groups,performance })
    await verifyExperience(path)
    const original = await readExperience(path)
    const reader = await openReader(path)
    try {
      const a = await reader.query('group',['previews'])
      expect(a.missing).toEqual([])
      expect(a.mismatches).toEqual([])
      expect(a.members.map(m => m.values.businessId)).toEqual(['preview-page','preview-all'])
      expect(a.members.map(m => m.values.width)).toEqual([420,360])
      expect(a.members.map(m => m.measurement?.n)).toEqual([1,1])
      expect(a.timing).toEqual({grade:'incomparable'})
      expect(JSON.stringify(a)).not.toMatch(/selector|input":|workload|command|trace|captureKey|\.js"/)
      const b = await reader.query('group',['absent'])
      expect(b.missing).toEqual([{state:'unknown'}])
      expect(b.mismatches).toEqual(['theme'])
      expect((await reader.query('verify-group',['absent'])).complete).toBe(false)
      expect((await reader.query('verify-group',['previews'])).complete).toBe(true)
      expect((await readExperience(path)).edges).toEqual(original.edges)
      await Bun.write(join(path,a.members[0].slice.record.after),'corrupt')
      await rejects(reader.query('verify-group',['previews']), {code:'CORRUPT'})
    } finally {
      reader.close()
    }
  }), 60000)

test('policy targets isolate media, execution identity, tasks, models, rules, inputs and implementation', () =>
  local(async root => {
    let calls = 0
    const source = join(root,'rules.txt')
    await Bun.write(source, 'one')
    const policy = { ...basePolicy, context:{ goal:'recover' }, inputs:[source],
      targets:[{state:'s0'},{from:'s0',action:'next'},target,{journey:'walk'},{group:'compare'}],
      inspect(slice, { context, asset, frames }) {
        calls++
        expect(context.goal).toBe('recover')
        expect(() => asset('manifest.json')).toThrow()
        expect(() => frames('not-authorized')).toThrow()
        expect(JSON.stringify(slice)).not.toMatch(/private|dependencies|selector|captureKey|reusedStates|\/state/)
        if (slice.kind === 'group') {
          const members = slice.members.map(({slice:s}) => ({
            observationId:s.observation.id, evidence:[s.observation.media[0]],
          }))
          return [{title:'reviewed-group',status:'verified',severity:'critical',members}]
        }
        if (slice.kind === 'journey') {
          expect(slice.steps.length).toBe(20)
          return []
        }
        expect(asset(slice.observation.media[0])).toEndWith(slice.observation.media[0])
        expect(frames(slice.observation.id)).toEqual([])
        return [{title:'reviewed-target',status:'verified',severity:'info',evidence:[slice.observation.media[0]]}]
      },
    }
    async function run(extra = {}, overrides = {}) {
      const result = await chain(root,{...setup,policy:{...policy,...extra},...overrides})
      for (const name of ['experience.json','index.json','records.json'])
        expect(await file(result.path,name).text()).not.toMatch(/reviewed-|recover|rules.txt|critical/)
      return { ...(result.reuse), rows:await reviews(result) }
    }
    const first = await run()
    expect(first.rows[3].findings).toEqual([])
    expect(first.rows[4].findings[0].severity).toBe('critical')
    expect(calls).toBe(5)
    expect((await run()).rows.every(r => r.cached)).toBe(true)
    expect(calls).toBe(5)
    for (const [key, value] of [['rules','v2'], ['model','next'], ['task','other'], ['version','2']]) {
      const changed = await run({[key]:value})
      expect(changed.states.reused).toBe(21)
      expect(changed.rows.every(r => !r.cached)).toBe(true)
      await run()
    }
    await Bun.write(source,'two')
    expect((await run()).rows[0].cached).toBe(false)
    expect((await run({inspect:() => []})).rows[0].cached).toBe(false)
    await run()
    expect((await run({}, {reviewCache:false})).rows[0].cached).toBe(false)
    expect((await run()).rows[0].cached).toBe(false)
    const before = await readlink(join(root,'latest'))
    for (const changes of [
      { inspect:() => { throw Error('review aborted') } },
      { targets:[{journey:'walk',step:21}] },
      { targets:[{group:'compare'}],inspect:() => [{title:'bad',status:'verified',severity:'high',members:[]}] },
      { targets:[{group:'compare'}],inspect:s => [{title:'bad',status:'verified',severity:'high',members:
        s.members.map(({slice}, i) => ({observationId:slice.observation.id,evidence:[s.members[1-i].slice.observation.media[0]]}))}] },
      { targets:[target],inspect:() => [{title:'wrong edge',severity:'low',status:'verified',evidence:first.rows[1].findings[0].evidence}] },
    ]) {
      await rejects(run(changes))
      expect(await readlink(join(root,'latest'))).toBe(before)
    }
    await verifyExperience(root)
  }), 30000)
