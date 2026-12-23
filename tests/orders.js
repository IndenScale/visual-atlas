import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Every choice and preview uses the same URL, buttons and browser context.
// The visible scope and the trusted click history determine the outcome.
export const desktop = {
  id: 'desktop', width: 1440, height: 900, pixelRatio: 1, touch: false,
  locale: 'zh-CN', timezoneId: 'Asia/Shanghai', theme: 'light', reducedMotion: false,
  role: 'operator', dataCondition: 'many-orders', serviceCondition: 'local',
}
export const narrow = {
  ...desktop, id: 'narrow', width: 390, height: 844, pixelRatio: 2, touch: true,
  locale: 'de-DE', timezoneId: 'Europe/Berlin', theme: 'dark', reducedMotion: true,
}
export function action(id) {
  return { action: id, label: id, safe: true, settleMs: 0,
    input: { type: 'click', selector: 'button[data-action="' + id + '"]' } }
}
export const choices = ['page', 'all']
export const steps = choice => [choice, 'preview', 'cancel', 'back']

const html = `<!doctype html><meta charset="utf-8">
<style>
  :root{color-scheme:light dark}body{font:18px system-ui;margin:24px}
  button{padding:12px;margin:4px}output{display:block;margin-block:18px}
  body[data-app=ink]{background:#162638;color:#fff}body[data-app=paper]{background:#fafbfd;color:#172332}
</style>
<h1></h1><main><output></output><nav></nav></main>
<script>
  const de = navigator.language === 'de-DE'
  const labels = de
    ? {page:'Diese Seite', all:'Alle Bestellungen', preview:'Vorschau', cancel:'Abbrechen', back:'Zurück', switch:'Farbschema wechseln'}
    : {page:'选择本页', all:'选择全部', preview:'预览', cancel:'取消', back:'返回', switch:'切换主题'}
  const totals = {page:50, all:12480}
  let choice, phase
  window.renderOrders = (mode = 'orders', selection) => {
    choice = selection
    phase = mode
    document.querySelector('h1').textContent = phase === 'preview' ? labels.preview : de ? 'Bestellungen' : '订单'
    const amount = choice ? totals[choice].toLocaleString(navigator.language) : '0'
    document.querySelector('output').textContent = de ? amount + ' ausgewählt' : '已选 ' + amount + ' 条'
    const actions = phase === 'orders' ? ['page', 'all', 'switch'] :
      phase === 'selected' ? ['preview', 'back'] : ['cancel']
    document.querySelector('nav').replaceChildren(...actions.map(id => {
      const b = document.createElement('button')
      b.dataset.action = id
      b.textContent = labels[id]
      b.onclick = event => {
        if (!event.isTrusted) throw Error('Expected user input')
        if (id === 'switch') document.body.dataset.app = document.body.dataset.app === 'paper' ? 'ink' : 'paper'
        else if (id === 'preview') renderOrders('preview', choice)
        else if (id === 'cancel') renderOrders('selected', choice)
        else if (id === 'back') renderOrders()
        else renderOrders('selected', id)
        performance.mark('atlas:ready')
      }
      return b
    }))
  }
  renderOrders()
  performance.mark('atlas:ready')
</script>`

const adapter = `
  window.atlasPrepare = s => {
    if (sessionStorage.prepared) throw Error('A journey must prepare only its entry')
    sessionStorage.prepared = 'yes'
    const [mode, choice] = s.businessId.split('-')
    if (s.appTheme) document.body.dataset.app = s.appTheme
    if (mode !== 'orders') window.renderOrders(mode, choice)
  }
  const available = () => [...document.querySelectorAll('nav button')].map(b => b.dataset.action)
  const mode = () => available().includes('cancel') ? 'preview' : available().includes('preview') ? 'selected' : 'orders'
  const count = () => Number(document.querySelector('output').textContent.replace(/[^0-9]/g, ''))
  const scope = () => ({ 0:'none', 50:'page', 12480:'all' })[count()]
  window.atlasIdentify = () => mode() === 'orders' ? 'orders' : mode() + '-' + scope()
  window.atlasAppTheme = () => document.body.dataset.app
  window.atlasActions = () => available().filter(id => id !== 'switch')
`

export async function ordersSite(run) {
  const dir = await mkdtemp(join(tmpdir(), 'atlas-orders-'))
  try {
    const root = join(dir, 'out'), dist = join(dir, 'dist'), script = join(dir, 'driver.js')
    await Bun.write(join(dist, 'index.html'), html)
    await Bun.write(script, adapter)
    await run({ root, dist, adapter: script, dataRevision: 'orders' },
      extra => Bun.write(script, adapter + '\n' + extra))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export function orderPlan(scenarios) {
  const states = [], transitions = [], journeys = []
  for (const scenario of scenarios) {
    const alias = businessId => scenario.id + '/' + businessId
    function state(businessId) {
      const id = alias(businessId)
      states.push({ id, businessId, route: '/orders', scenario: scenario.id, entry: businessId === 'orders' })
      return id
    }
    const entry = state('orders')
    for (const choice of choices) {
      const selected = state('selected-' + choice), preview = state('preview-' + choice)
      const path = [entry, selected, preview, selected, entry]
      const actions = steps(choice)
      for (const [i, id] of actions.entries())
        transitions.push({ from: path[i], ...action(id), to: path[i + 1] })
      journeys.push({ id: alias(choice), entry, actions })
    }
  }
  return { scenarios, states, transitions, journeys }
}
