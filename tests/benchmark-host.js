import { join } from 'node:path'
import { action } from './orders.js'

// A host application. Its pages, endpoint bodies and driver exist only in the
// local benchmark's disposable build directory, never in a distribution.
const html = `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/shared.css">
<main><h1></h1><output></output><nav></nav></main>
<script>
  const de = navigator.language.startsWith('de')
  const labels = de
    ? {orders:'Bestellungen',page:'Diese Seite',all:'Alle auswählen',preview:'Vorschau',cancel:'Abbrechen',back:'Zurück',retry:'Erneut versuchen',error:'Fehler',reports:'Berichte'}
    : {orders:'订单',page:'本页',all:'全部',preview:'预览',cancel:'取消',back:'返回',retry:'重试',error:'请求失败',reports:'报表'}
  let scope, loading
  const list = () => show('orders')
  function show(phase, choice) {
    scope = choice
    const count = choice === 'all' ? 12480 : choice === 'page' ? 50 : 0
    const header = document.querySelector('h1')
    header.textContent = labels[phase] ?? labels.orders
    document.querySelector('output').textContent = count.toLocaleString(navigator.language)
    const options = {orders:['page','all'],selected:['preview','back'],error:['retry','back'],preview:['cancel'],reports:[]}
    document.querySelector('nav').replaceChildren(...options[phase].map(name=>{
      const button=document.createElement('button')
      button.dataset.action=name
      button.textContent=labels[name]
      button.onclick=event=>{
        if(!event.isTrusted) throw Error('Missing browser input')
        performance.mark('atlas:feedback')
        window.ready = act(name).then(()=>{
          performance.mark('atlas:content')
          performance.mark('atlas:ready')
        })
      }
      return button
    }))
    document.querySelector('main').className=phase
  }
  function style() {
    if (!loading) loading = new Promise((resolve,reject)=>{
      const link=document.createElement('link')
      link.rel='stylesheet'
      link.onload=resolve
      link.onerror=reject
      link.href='/preview.css'
      document.head.append(link)
    })
    return loading
  }
  async function act(name) {
    if (name==='preview' || name==='retry') {
      const response=await fetch('/api/preview')
      if (!response.ok) return show('error',scope)
      if (!(await response.json()).available) throw Error('Missing inventory')
      await style()
      return show('preview',scope)
    }
    if (name==='back') return list()
    show('selected',name==='cancel'?scope:name)
  }
  window.prepareOrder=async (phase,choice)=>{
    if (phase==='reports') return show('reports')
    if(phase==='orders') return list()
    show('selected',choice)
    if (phase==='error') return act('preview')
    if (phase==='preview') { await style(); show('preview',choice) }
  }
  list()
</script>`
const driver = `
  window.atlasPrepare = async state => {
    if (sessionStorage.prepared) throw Error('Unexpected reset during continuous flow')
    sessionStorage.prepared='yes'
    await window.prepareOrder(...state.businessId.split('-'))
    performance.mark('atlas:ready')
  }
  window.atlasWait = () => window.ready
  window.atlasIdentify = () => {
    const actions = Array.from(document.querySelectorAll('button'), b=>b.dataset.action).join(',')
    if (!actions) return 'reports'
    const amount = Number(document.querySelector('output').textContent.replace(/[^0-9]/g,''))
    if (actions==='page,all' && amount===0) return 'orders'
    const phase = {'preview,back':'selected', 'cancel':'preview', 'retry,back':'error'}[actions]
    return phase+'-'+({50:'page',12480:'all'})[amount]
  }
  window.atlasActions = () => Array.from(document.querySelectorAll('button'), b=>b.dataset.action)
`
export const sharedStyle = ':root{color-scheme:light dark}body{margin:24px;font:18px system-ui}button{padding:12px;margin:4px}output{display:block;padding:8px}'
export const previewStyle = '.preview output{background:#def;color:#123}'
export async function writeHost(dir, vite = false) {
  const root = vite ? dir : join(dir, 'dist')
  const assets = vite ? join(dir, 'public') : root
  await Bun.write(join(root, 'index.html'), html)
  await Bun.write(join(assets, 'shared.css'), sharedStyle)
  await Bun.write(join(assets, 'preview.css'), previewStyle)
  await Bun.write(join(dir, 'atlas.js'), driver)
  await Bun.write(join(dir, 'success.json'), JSON.stringify({available:true}))
  await Bun.write(join(dir, 'error.json'), JSON.stringify({available:false}))
}

export function orderConfig(matrix = true) {
  const scenarios = [], states = [], transitions = [], journeys = [], cases = []
  for (const viewport of matrix ? ['desktop','narrow'] : ['desktop']) {
    for (const service of matrix ? ['normal','retry'] : ['normal']) {
      const id = viewport+'-'+service
      const narrow = viewport === 'narrow'
      scenarios.push({id, width:narrow ? 390 : 1440, height:narrow ? 844 : 900, pixelRatio:1,
        theme:narrow ? 'dark' : 'light', locale:narrow ? 'de-DE' : 'zh-CN', reducedMotion:narrow,
        role:'operator', dataCondition:'dense', serviceCondition:service})
      const state = businessId => {
        const key = id+'/'+businessId
        states.push({ id:key, businessId, route:businessId==='reports'?'/reports':'/orders',
          entry:['orders','reports'].includes(businessId), scenario:id })
        return key
      }
      const entry = state('orders')
      if (id==='desktop-normal') state('reports')
      for (const scope of ['page','all']) {
        const selected = state('selected-'+scope), preview = state('preview-'+scope)
        const retry = service === 'retry'
        const nodes = [entry,selected,...(retry ? [state('error-'+scope)] : []),preview,selected,entry]
        const actions = [scope,'preview',...(retry ? ['retry'] : []),'cancel','back']
        for (const [i,key] of actions.entries()) transitions.push({
          from:nodes[i], ...action(key), to:nodes[i+1],
        })
        const name = scope+'-'+id
        const bindings = matrix ? [name,name+'-again'] : [name]
        for (const ref of bindings) journeys.push({id:ref,entry,actions})
        cases.push({id:name, dimensions:{scope,viewport,service}, journeys:bindings})
        if (!matrix && scope==='page') journeys.push({ id:'twenty', entry, actions:Array(5).fill(actions).flat() })
      }
    }
  }
  return {
    adapter:'atlas.js', dataRevision:'orders', randomSeed:17, fixedTime:'2025-01-01T00:00:00Z',
    endpoints:{'/api/preview':{file:'success.json',delayMs:20,byService:{
      retry:{sequence:[{file:'error.json',status:503,delayMs:25},{file:'success.json',delayMs:45}]},
    }}},
    scenarios, states, transitions, journeys,
    geometry:{ targets:[{id:'amount',selector:'output'},{id:'controls',selector:'nav'}], pairs:[{a:'amount',b:'controls'}] },
    ...(matrix && {planning:{preset:'release', cases, select:[
      'page-desktop-normal','all-desktop-retry','all-narrow-normal','page-narrow-retry',
    ]}}),
  }
}
