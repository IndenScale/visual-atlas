import { test, expect } from 'bun:test'
import { rejects } from 'node:assert/strict'
import { mkdtemp, readlink, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'vite'
import { planAtlas } from '@visual-atlas/core/build'
import { viteAtlas } from '@visual-atlas/core/hosts'
import { openReader } from '@visual-atlas/core/query'
import { readExperience, verifyExperience } from '@visual-atlas/core/verify'
import { applyPlan } from '../src/planning.js'

const write = (path, data) => Bun.write(path, JSON.stringify(data))
const component = 'Checkout/SubmitButton'
const variants = ['default','disabled','loading','error']
const themes = ['light','dark']
const entries = Object.fromEntries(variants.map(name => {
  const id = 'submit--' + name
  return [id, { id, title: component, name: name[0].toUpperCase() + name.slice(1), type: 'story',
    tags: ['dev','test','private-tag'], importPath: './private.stories.tsx',
    parameters: { token: 'not-for-review' }, play: 'never invoke this' }]
}))
entries['submit--docs'] = { type:'docs', title:component, name:'Docs', id:'submit--docs' }
const catalog = { v:5, entries }
const tokenList = themes.map(id => ({ id, name: id, selectedTokenSets:{ base:'source', [id]:'enabled' } }))

async function local(run) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'atlas-priors-')))
  try {
    const tokens = { file:join(root,'$themes.json'), version:'palette-42' }
    const storybook = { file:join(root,'index.json'), version:'checkout-3' }
    await write(tokens.file, tokenList)
    await write(storybook.file, catalog)
    await run(root, { tokens, storybook })
  } finally { await rm(root, {recursive:true,force:true}) }
}

const host = {
  dataRevision: 'checkout',
  scenarios: themes.map(theme => ({ id:theme, theme, width:360, height:240, pixelRatio:1 })),
  states: themes.flatMap(scenario => variants.map(variant => ({
    id:scenario+'/'+variant, scenario, businessId:variant, entry:variant==='default', route:'/'+variant,
  }))),
  transitions: themes.flatMap(theme => [
    { from:theme+'/default', action:'send', to:theme+'/loading', label:'Send',
      safe:true, input:{type:'click',selector:'#submit'} },
    { from:theme+'/loading', action:'reject', to:theme+'/error', label:'Reject',
      safe:true, input:{type:'click',selector:'#reject'} },
  ]),
  journeys: themes.map(theme => ({ id:theme+'-failure', entry:theme+'/default', actions:['send','reject'] })),
}
const mappings = themes.flatMap(theme => variants.map(name => ({
  theme, story:'submit--'+name,
  target: name==='error' ? { journey:theme+'-failure', step:2 } :
    name==='loading' ? { from:theme+'/default', action:'send' } : { state:theme+'/'+name },
})))
const groups = [
  { id:'buttons', task:'submit', by:'variant', component, theme:'light', fixed:['theme'], varying:['businessId'] },
  { id:'recovery', task:'error', by:'theme', story:'submit--error', fixed:['businessId'], varying:['theme'] },
]
const plan = (priors, other) => planAtlas({ ...host, planning:{priors, ...other} })

test('local catalog planning keeps unmapped candidates apart from host evidence, powers offline CLI', () =>
  local(async (root, files) => {
    const priors = { ...files, mappings:mappings.slice(0,-1) }
    const result = plan(priors)
    expect(result.priors.themes.map(t => t.id)).toEqual(['dark','light'])
    expect(result.priors.stories.map(s => s.interactions[0]).sort()).toEqual([...variants].sort())
    expect(result.priors.sources.map(s => [s.kind,s.version,s.format,s.sha256.length])).toEqual([
      ['tokens','palette-42','themes',64],['storybook','checkout-3','storybook-v5',64],
    ])
    expect(result.priors.candidates).toHaveLength(8)
    expect(result.priors.comparisons).toHaveLength(6)
    expect(result.priors.unmapped).toEqual([{theme:'dark',story:'submit--error'}])
    expect(result.blocked).toEqual([])
    expect(plan({...priors, requireAll:true}).blocked).toEqual([{reason:'unmapped-design-candidates',count:1}])
    expect(plan({...priors, groups}).blocked).toEqual([{id:'recovery',reason:'unmapped-design-comparison'}])
    expect(() => applyPlan({...host,planning:{priors:{...priors,groups}}})).toThrow('Blocked')
    expect(JSON.stringify(result)).not.toMatch(/private|not-for-review|never invoke|importPath|selectedTokenSets|observationId/)
    expect(planAtlas(host).priors).toBeUndefined()
    expect(result.estimate).toEqual(planAtlas(host).estimate)
    await Bun.write(join(root,'visual-atlas.config.ts'), 'export default { ...'+
      JSON.stringify({...host,planning:{priors}})+', reset(){ throw Error() }, application(){ throw Error() } }')
    const args = [process.execPath,join(import.meta.dir,'../scripts/cli.js'),'plan']
    const cli = Bun.spawnSync(args,{cwd:root,env:{...process.env,PWDEBUG:'1',PLAYWRIGHT_BROWSERS_PATH:root}})
    expect(cli.exitCode).toBe(0)
    expect(JSON.parse(cli.stdout.toString())).toEqual(result)
    expect(await Bun.file(join(root,'.local/visual-atlas/latest/experience.json')).exists()).toBe(false)
  }))

test('single sources, DTCG contexts, token aliases, older Storybook indexes and selection limits', () =>
  local(async (root, { tokens, storybook }) => {
    await write(tokens.file, { modifiers:{ mode:{ contexts:{
      day:[{$ref:'unavailable.json'}], night:[{$ref:'https://example.invalid/tokens'}],
    } } } })
    const themes = { ...tokens, modifier:'mode', aliases:{day:'light', night:'dark'} }
    const result = plan({tokens:themes,mappings:[{theme:'day',target:{state:'light/default'}}]})
    expect(result.priors.unmapped).toEqual([{theme:'night'}])
    expect(result.priors.comparisons[0].by).toBe('theme')
    expect(JSON.stringify(result)).not.toMatch(/unavailable|example.invalid/)
    expect(() => plan({ tokens })).toThrow('modifier contexts')
    await write(tokens.file, { $themes:tokenList, private:'ignore' })
    expect(plan({tokens}).priors.candidates).toHaveLength(2)
    await write(storybook.file, {v:4, entries:{...entries, other:{id:'other',name:'Caption',title:'Field',type:'story'}}})
    const selected = plan({storybook:{...storybook,titles:[component]}})
    expect(selected.priors.unmapped).toHaveLength(4)
    await write(storybook.file,{v:3,stories:{action:{id:'action',kind:'Input',story:'Primary',tags:['interaction:focus']}}})
    expect(plan({storybook}).priors.stories[0]).toMatchObject({component:'Input',interactions:['focus']})
    await write(tokens.file, {themes:Array.from({length:4097},(_,i) => 't'+i)})
    expect(() => plan({tokens})).toThrow('4096')
    await write(storybook.file,{v:99,entries})
    expect(() => plan({storybook})).toThrow('Unsupported Storybook index')
    await write(storybook.file,{v:5,entries:{a:entries['submit--default']}})
    expect(() => plan({storybook})).toThrow('Invalid Storybook story')
    await Bun.write(storybook.file,'{ bad')
    expect(() => plan({storybook})).toThrow('Invalid storybook JSON')
    await symlink(tokens.file,join(root,'link'))
    for (const file of [join(root,'link'), root, join(root,'missing'), 'https://example.invalid/theme.json'])
      expect(() => plan({ tokens:{...tokens,file} })).toThrow()
  }))

test('design suggestions cannot grant actions, mix themes, fabricate steps or displace mandatory work', () =>
  local(async (_, files) => {
    const priors = { ...files, mappings }
    const wrong = [
      {theme:'light', story:'submit--default', target:{state:'dark/default'}},
      {theme:'light', story:'submit--default', target:{state:'submit--default'}},
      {theme:'light', story:'submit--default', target:{from:'light/default',action:'play'}},
      {theme:'light', story:'submit--default', target:{journey:'light-failure',step:3}},
      {theme:'light', story:'submit--missing', target:{state:'light/default'}},
      {theme:'light', story:'submit--default', target:{state:'light/default',image:'story.png'}},
    ]
    for (const entry of wrong) expect(() => plan({...files,mappings:[entry]})).toThrow()
    expect(() => plan({...files,mappings:[mappings[0],mappings[0]]})).toThrow('Duplicate design')
    expect(() => plan({...files,mappings:[mappings[0],{...mappings[1],target:mappings[0].target}]})).toThrow('distinct')
    expect(() => planAtlas({...host,transitions:[{...host.transitions[0],safe:false}],
      planning:{priors}})).toThrow('allowed')
    const cases = themes.map(theme => ({ id:theme, dimensions:{theme}, journeys:[theme+'-failure'] }))
    const budget = {cases, maxCases:1}
    const { stateInputs } = applyPlan({ ...host, stateInputs:{'dark/loading':['extra.json']},
      planning:{priors:{...priors,tokens:{...priors.tokens,renderInputs:{dark:['ink.json']}}}} })
    expect(Object.keys(stateInputs).sort()).toEqual(variants.map(v => 'dark/'+v).sort())
    expect(stateInputs['dark/loading']).toEqual(['extra.json','ink.json'].map(f => join(process.cwd(),f)))
    const planOnly = plan(priors,budget)
    expect(planOnly.priors.candidates.filter(c=>c.status==='not-selected').map(c=>c.target))
      .toEqual([{journey:'dark-failure',step:2}])
    expect(plan({...priors,groups},budget).blocked).toEqual([{id:'dark',reason:'required-over-budget'}])
    expect(plan({...priors,requireAll:true},budget).blocked).toEqual([{id:'dark',reason:'required-over-budget'}])
    expect(() => plan({...priors,groups:[groups[0],groups[0]]})).toThrow('Duplicate comparison')
  }))

const html = `<!doctype html><meta charset=utf-8>
<main><h1>Checkout</h1><button id="submit">Pay</button>
<button id="reject" hidden>Reject</button><output></output></main>
<script>
  window.themeReady = new Promise((resolve, reject) => {
    const sheet = document.createElement('link')
    sheet.rel = 'stylesheet'
    sheet.href = matchMedia('(prefers-color-scheme:dark)').matches ? '/dark.css' : '/light.css'
    sheet.onload = resolve
    sheet.onerror = reject
    document.head.append(sheet)
  })
  const pay = document.querySelector('#submit'), reject = document.querySelector('#reject')
  function show(name) {
    pay.disabled = name === 'disabled' || name === 'loading'
    pay.textContent = name === 'loading' ? 'Submitting' : 'Pay'
    reject.hidden = name !== 'loading'
    document.querySelector('output').textContent = name === 'error' ? 'Payment rejected' : ''
  }
  pay.onclick = () => show('loading')
  reject.onclick = () => show('error')
  show(location.pathname.slice(1))
</script>`
const driver = `
  window.atlasPrepare = () => window.themeReady
  window.atlasIdentify = () => {
    const button = document.querySelector('#submit')
    if (document.querySelector('output').textContent) return 'error'
    if (button.textContent === 'Submitting') return 'loading'
    return button.disabled ? 'disabled' : 'default'
  }
`
test('Vite binds priors to live host observations and isolates rendering, catalogs and policy changes', () =>
  local(async (root, { tokens, storybook }) => {
    await Bun.write(join(root,'index.html'),html)
    await Bun.write(join(root,'driver.js'),driver)
    const rule = join(root,'grammar.md')
    await Bun.write(rule,'Check recoverability')
    await write(join(root,'saas-lint.json'),{limit:45})
    const ink = join(root,'ink.tokens.json')
    await write(ink,{button:{$value:'#123'}})
    await Bun.write(join(root,'public/light.css'),'button{background:#fdfdfd}')
    const priors = { tokens:{...tokens,file:'$themes.json',renderInputs:{dark:['ink.tokens.json']}},
      storybook:{...storybook,file:'index.json'}, mappings, groups, requireAll:true }
    const latest = join(root,'.local/visual-atlas/latest')
    const manifest = () => Bun.file(join(latest,'manifest.json')).json()
    let calls = 0
    const policy = {
      task:'payment',rules:'submit-v1',model:'local',version:'1',inputs:['grammar.md','saas-lint.json'],
      targets:[{group:'buttons'},{group:'recovery'}],
      async inspect(slice,{context}) {
        calls++
        expect(context.goal).toBe('recover')
        expect(slice.missing).toEqual([])
        expect(slice.mismatches).toEqual([])
        expect(JSON.stringify(slice)).not.toMatch(/private|SubmitButton|palette-42|submit--|ink.tokens|checkout-3/)
        return [await Bun.file(rule).text()]
      }, context:{goal:'recover'},
    }
    async function capture(options) {
      const color = (await Bun.file(ink).json()).button.$value
      await Bun.write(join(root,'public/dark.css'),'button{color:white;background:'+color+'}')
      await build({ root, logLevel:'silent', configFile:false, plugins:[viteAtlas({
        ...host,adapter:'driver.js',planning:{priors},policy,...options,
      })] })
      const packet = await readExperience(latest)
      expect((await verifyExperience(latest)).batchId).toBe(packet.batchId)
      const current = await manifest()
      expect(current.capture.priors.candidates).toHaveLength(8)
      for (const row of current.capture.priors.candidates) {
        expect(row.status).toBe('observed')
        const observation = packet.observations.find(o => o.id === row.observationId)
        expect(observation.kind).toBe(row.target.journey ? 'step' : row.target.state ? 'state' : 'edge')
      }
      return current
    }
    const first = await capture()
    expect(calls).toBe(2)
    const reader = await openReader(latest)
    try {
      const group = await reader.query('group',['recovery'])
      expect(group.members.map(m=>m.slice.record.observedTo)).toEqual(['error','error'])
      expect(group.members.map(m=>m.slice.record.actionSource)).toEqual(['browser','browser'])
      expect((await reader.query('verify-group',['buttons'])).complete).toBe(true)
    } finally { reader.close() }
    for (const file of ['experience.json','records.json','index.json'])
      expect(await Bun.file(join(latest,file)).text()).not.toMatch(/private|SubmitButton|palette-42|submit--|ink.tokens|checkout-3|recoverability/)
    expect((await capture()).capture.executions.captures).toBe(0)
    expect(calls).toBe(2)
    await Bun.write(rule,'Check return path')
    const changedRule = await capture()
    expect(changedRule.capture.executions.captures).toBe(0)
    expect(changedRule.policyReviews[0].findings).toEqual(['Check return path'])
    expect(calls).toBe(4)
    await write(join(root,'saas-lint.json'),{limit:48})
    expect((await capture()).capture.executions.captures).toBe(0)
    expect(calls).toBe(6)
    await write(tokens.file,tokenList.map(t => ({...t,description:'Changed description'})))
    const revised = await capture()
    expect(revised.capture.priors.sources[0].sha256).not.toBe(first.capture.priors.sources[0].sha256)
    expect(revised.capture.executions.captures).toBe(0)
    expect(calls).toBe(6)
    await write(ink,{button:{$value:'#357'}})
    const visual = await capture()
    expect(visual.capture.executions).toMatchObject({states:4,edges:2,journeys:1})
    expect(visual.journeys.find(j => j.cached).id).toBe('light-failure')
    const image = (run,id) => run.states.find(s => s.id===id).image
    expect(image(visual,'dark/default')).not.toBe(image(first,'dark/default'))
    expect(image(visual,'light/default')).toBe(image(first,'light/default'))
    expect(calls).toBe(7)
    const original = await readlink(latest)
    await rejects(capture({ policy:{ ...policy, version:'edit', async inspect() {
      await write(ink,{button:{$value:'#102'}})
      return []
    } } }), /Rendering inputs changed/)
    expect(await readlink(latest)).toBe(original)
    await write(ink,{button:{$value:'#357'}})
    await rejects(capture({dispose:async()=>write(storybook.file,{...catalog,changed:true})}), /catalog changed/)
    expect(await readlink(latest)).toBe(original)
    await write(storybook.file,catalog)
    await rejects(capture({planning:{priors:{...priors,mappings:mappings.slice(1)}}}), /unmapped-design/)
    expect(await readlink(latest)).toBe(original)
    await verifyExperience(latest)
  }), 90000)
