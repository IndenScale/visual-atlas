// Geometry never leaves the viewport coordinate system. Keep source hints in
// the host process, even when the local diagnostic channel is enabled.
const idOK = value => typeof value === 'string' && /^[\p{L}\p{N}_-]{1,96}$/u.test(value)
const text = value => typeof value === 'string' && value.trim() && value.length <= 1024
const positive = n => Number.isSafeInteger(n) && n > 0
const allowed = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(k => keys.includes(k))
const reject = () => { throw Error('Invalid geometry measurement or configuration') }

export function geometryConfig(config) {
  if (config === undefined) return
  if (!allowed(config, ['targets', 'pairs', 'diagnostics']) ||
      !Array.isArray(config.targets) || !config.targets.length || config.targets.length > 128 ||
      (config.diagnostics !== undefined && typeof config.diagnostics !== 'boolean')) reject()
  const ids = new Set()
  const targets = config.targets.map(target => {
    if (!allowed(target, ['id', 'selector', 'source']) || !idOK(target.id) ||
        ids.has(target.id) || !text(target.selector)) reject()
    const { id, selector, source } = target
    if (source !== undefined && (!config.diagnostics || !allowed(source, ['file','line','column']) ||
        !text(source.file) || !positive(source.line) ||
        (source.column !== undefined && !positive(source.column)))) reject()
    ids.add(id)
    return { id, selector }
  })
  const pairs = checkPairs(config.pairs ?? [], ids)
  return { targets, pairs, diagnostics: config.diagnostics === true }
}

function checkPairs(values, ids) {
  if (!Array.isArray(values) || values.length > 512) reject()
  const seen = new Set()
  return values.map(pair => {
    if (!allowed(pair, ['a','b']) || !ids.has(pair.a) || !ids.has(pair.b) || pair.a === pair.b) reject()
    const key = [pair.a, pair.b].sort().join('/')
    if (seen.has(key)) reject()
    seen.add(key)
    return { a: pair.a, b: pair.b }
  })
}

const rect = (x, y, width, height) => ({ x, y, width, height })
function intersect(box, clip, x = true, y = true) {
  const left = x ? Math.max(box.x, clip.x) : box.x
  const top = y ? Math.max(box.y, clip.y) : box.y
  const right = x ? Math.min(box.x + box.width, clip.x + clip.width) : box.x + box.width
  const bottom = y ? Math.min(box.y + box.height, clip.y + clip.height) : box.y + box.height
  return rect(left, top, Math.max(0, right - left), Math.max(0, bottom - top))
}

function intersections(targets, pairs) {
  const byId = new Map(targets.map(row => [row.id, row]))
  const area = box => box.width * box.height
  return pairs.map(({ a, b }) => {
    const one = byId.get(a), two = byId.get(b)
    if (!one.box || !two.box) return { a, b }
    return { a, b, area: area(intersect(one.box, two.box)),
      visibleArea: area(intersect(one.visible, two.visible)) }
  })
}

// This function is bundled into the isolated top-level document. Read a single
// layout snapshot, without exposing computed styles, text or selectors.
export function measureGeometry(config) {
  if (!config) return {}
  const viewport = rect(0, 0, innerWidth, innerHeight)
  const diagnostics = []
  const targets = config.targets.map(({ id, selector }) => {
    let nodes
    try { nodes = document.querySelectorAll(selector) } catch { reject() }
    if (nodes.length !== 1) return { id, status: nodes.length ? 'ambiguous' : 'missing' }
    const el = nodes[0]
    const style = getComputedStyle(el)
    if (config.diagnostics) {
      const ancestry = []
      for (let p = el; p && ancestry.length < 16; p = p.parentElement)
        ancestry.push(p.localName)
      diagnostics.push({ id, ancestry })
    }
    if (!el.getClientRects().length || style.visibility !== 'visible') return { id, status: 'hidden' }
    const { x, y, width, height } = el.getBoundingClientRect()
    const box = rect(x, y, width, height)
    let visible = intersect(box, viewport)
    let clips = 0
    for (let p = el.parentElement; p && p !== document.documentElement; p = p.parentElement) {
      const parent = getComputedStyle(p)
      const cx = parent.overflowX !== 'visible', cy = parent.overflowY !== 'visible'
      if (!cx && !cy) continue
      const b = p.getBoundingClientRect()
      const clip = rect(b.x + p.clientLeft, b.y + p.clientTop, p.clientWidth, p.clientHeight)
      const next = intersect(visible, clip, cx, cy)
      if (next.width < visible.width || next.height < visible.height) clips++
      visible = next
    }
    return {
      id, status: 'measured', box, visible, clips,
      overflowX: Math.max(0, el.scrollWidth - el.clientWidth),
      overflowY: Math.max(0, el.scrollHeight - el.clientHeight),
      scrollX: /^(auto|scroll)$/.test(style.overflowX), scrollY: /^(auto|scroll)$/.test(style.overflowY),
      ellipsis: style.textOverflow === 'ellipsis' && el.scrollWidth > el.clientWidth,
    }
  })
  return {
    geometry: { unit: 'css-px', space: 'viewport', sample: 'before-screenshot',
      basis: 'axis-aligned', occlusion: 'unknown', targets, pairs: intersections(targets, config.pairs) },
    ...(config.diagnostics && { diagnostics }),
  }
}

// Recompute pairwise areas whenever observations are read or cross a process
// boundary. Never let engineering-only diagnostics ride along inside a box.
export function checkedGeometry(value, viewport) {
  if (!allowed(value, ['unit','space','sample','basis','occlusion','targets','pairs']) ||
      value.space !== 'viewport' || value.unit !== 'css-px' || value.sample !== 'before-screenshot' ||
      value.basis !== 'axis-aligned' || value.occlusion !== 'unknown' ||
      !Array.isArray(value.targets) || !value.targets.length || value.targets.length > 128 ||
      !Array.isArray(value.pairs) || value.pairs.length > 512) reject()
  const ids = new Set()
  for (const row of value.targets) {
    if (!idOK(row?.id) || ids.has(row.id)) reject()
    ids.add(row.id)
    if (['missing','ambiguous','hidden'].includes(row.status)) {
      if (!allowed(row, ['id','status'])) reject()
      continue
    }
    if (row.status !== 'measured' ||
        !allowed(row, ['id','status','box','visible','clips','overflowX','overflowY','scrollX','scrollY','ellipsis']) ||
        ![row.clips, row.overflowX, row.overflowY].every(n => Number.isSafeInteger(n) && n >= 0) ||
        ![row.scrollX, row.scrollY, row.ellipsis].every(flag => typeof flag === 'boolean')) reject()
    for (const b of [row.box, row.visible])
      if (!allowed(b, ['x','y','width','height']) || ![b.x,b.y,b.width,b.height].every(Number.isFinite) ||
          b.width < 0 || b.height < 0) reject()
    const { x, y, width, height } = row.visible
    const tolerance = 1e-6
    if (width > 0 && (x < 0 || x < row.box.x || x + width > viewport.width + tolerance ||
        x + width > row.box.x + row.box.width + tolerance)) reject()
    if (height > 0 && (y < 0 || y < row.box.y || y + height > viewport.height + tolerance ||
        y + height > row.box.y + row.box.height + tolerance)) reject()
  }
  const pairs = checkPairs(value.pairs.map(({ a, b }) => ({ a, b })), ids)
  for (const [i, item] of intersections(value.targets, pairs).entries()) {
    const pair = value.pairs[i]
    if (!allowed(pair, Object.keys(item)) || pair.area !== item.area || pair.visibleArea !== item.visibleArea) reject()
  }
  return value
}

export function geometryFields(config, meta) {
  if (config === undefined) return {}
  const { targets, pairs, diagnostics } = geometryConfig(config)
  const geometry = checkedGeometry(meta.geometry, meta)
  if (geometry.targets.length !== targets.length || geometry.targets.some((r,i) => r.id !== targets[i].id) ||
      geometry.pairs.length !== pairs.length || geometry.pairs.some((r,i) => r.a !== pairs[i].a || r.b !== pairs[i].b))
    reject()
  if (!diagnostics) return { geometry }
  const layoutDiagnostics = config.targets.map(({ id, source }) => {
    const entry = meta.diagnostics.find(item => item.id === id)
    const ancestry = entry?.ancestry ?? []
    if (!Array.isArray(ancestry) || ancestry.length > 16 ||
        !ancestry.every(name => typeof name === 'string' && /^[a-zA-Z][\w.:-]{0,127}$/.test(name))) reject()
    return { id, ancestry, source: source ?? null }
  })
  return { geometry, layoutDiagnostics }
}
