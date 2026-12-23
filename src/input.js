// The full descriptor is privileged configuration. Never forward selectors, keystrokes,
// entered text or Playwright's call log to the review packet or to capture diagnostics.
export function validateInput(input, scenario) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('Invalid browser input')
  const { type, selector, key, text } = input
  if (!['click', 'tap', 'press', 'type', 'drag'].includes(type)) throw Error('Invalid browser input type')
  const fields = ['type', 'selector']
  if (type === 'press') fields.push('key')
  if (type === 'type') fields.push('text')
  if (type === 'drag') {
    fields.push('from', 'to')
    if (
      ![input.from, input.to].every((n) => Number.isFinite(n) && n >= 0 && n <= 1) ||
      input.from === input.to
    )
      throw Error('Invalid horizontal slider drag range')
  }
  if (
    !fields.every((name) => Object.prototype.propertyIsEnumerable.call(input, name)) ||
    Object.keys(input).some((name) => !fields.includes(name)) ||
    typeof selector !== 'string' ||
    !selector.trim() ||
    (type === 'press' && (typeof key !== 'string' || !key.trim())) ||
    (type === 'type' && (typeof text !== 'string' || !text.length))
  )
    throw Error('Invalid browser input fields for ' + type)
  if (type === 'tap' && scenario && scenario.touch !== true) throw Error('Tap input requires touch: true')
}

async function dragRange(page, target, { from, to }, markAction) {
  if (!(await target.isEnabled()) || !(await target.evaluate((el) =>
    el.matches('input[type=range]') && getComputedStyle(el).writingMode === 'horizontal-tb',
  ))) throw Error('Expected an enabled horizontal slider')
  await target.click({ trial: true })
  const box = await target.boundingBox()
  if (!box || box.width <= box.height || box.width < 4) throw Error('Invalid slider geometry')
  const x = (fraction) => 1 + fraction * (box.width - 2)
  markAction?.()
  await target.hover({ position: { x: x(from), y: box.height / 2 } })
  await page.mouse.down()
  try {
    await page.mouse.move(box.x + x(to), box.y + box.height / 2, { steps: 12 })
  } finally {
    await page.mouse.up()
  }
}

async function browserInput(page, input, markAction) {
  const { type, selector, key, text } = input
  try {
    const target = page.locator(selector)
    if (type === 'drag') return await dragRange(page, target, input, markAction)
    // Click and tap run Playwright's full actionability checks, including hit testing.
    if (type === 'click' || type === 'tap') {
      markAction?.()
      return await target[type]()
    }
    await target.waitFor({ state: 'visible' })
    if (!(await target.isEnabled()) || (type === 'type' && !(await target.isEditable())))
      throw Error('Inactive target')
    if (
      await target.evaluate((el) =>
        el.matches('input[type=password],input[type=file],[autocomplete~="one-time-code" i]'),
      )
    )
      throw Error('Sensitive target')
    markAction?.()
    await target.focus()
    if (!(await target.evaluate((el) => el.getRootNode().activeElement === el)))
      throw Error('Target did not take focus')
    if (type === 'press') return await target.press(key)
    if (type === 'type') return await target.pressSequentially(text)
    throw Error('Unsupported browser input')
  } catch (cause) {
    // Playwright exceptions may include the entire input descriptor, even on timeouts.
    const error = Error('Browser input failed (' + type + ')')
    if (cause.name === 'TimeoutError') error.name = 'TimeoutError'
    throw error
  }
}

export async function executeAction(page, edge, markAction, measuring = false) {
  if (edge.safe !== true) throw Error('Action is not explicitly allowed')
  const { input, action } = edge
  if (input !== undefined) await browserInput(page, input, markAction)
  else {
    markAction?.()
    await page.evaluate(({ id, measuring }) => {
      if (measuring) window.__atlasAdapterStart()
      return window.atlasAct(id)
    }, { id: action, measuring })
  }
  // A synchronous adapter click can return while the old document is unloading.
  // Only retry readiness across document changes. Never repeat the action itself.
  const ready = await page.waitForFunction(async (id) => {
    if (document.readyState !== 'complete') return false
    await new Promise(requestAnimationFrame)
    await window.atlasWait?.(id)
    return true
  }, action)
  await ready.dispose()
  if (!measuring) await page.waitForTimeout(edge.settleMs ?? 150)
  return input === undefined ? { actionSource: 'adapter' } : { actionSource: 'browser', inputType: input.type }
}
