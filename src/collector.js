import { layoutEvidence } from './capture.js'
import { measureGeometry } from './geometry.js'

async function measure(geometry) {
  await document.fonts.ready
  await Promise.all(
    [...document.images]
      .filter((img) => {
        const b = img.getBoundingClientRect()
        return (
          b.width > 0 &&
          b.height > 0 &&
          b.right > 0 &&
          b.bottom > 0 &&
          b.left < innerWidth &&
          b.top < innerHeight
        )
      })
      .map((img) => img.decode()),
  )
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  if (
    [...document.querySelectorAll('input[type=password],input[autocomplete="one-time-code"]')].some(
      (el) => el.value,
    )
  )
    throw Error('Non-empty secret input in capture')
  const failedFonts = [...document.fonts].filter((font) => font.status === 'error')
  if (failedFonts.length) throw Error('Failed to load required fonts')
  return {
    ...layoutEvidence(),
    ...measureGeometry(geometry),
    width: innerWidth,
    height: innerHeight,
    devicePixelRatio,
    theme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
  }
}
window.__atlasMeasure = measure
