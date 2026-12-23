// Read geometry from the active document without resizing or scrolling it.
export function layoutEvidence(doc = document) {
  const root = doc.documentElement
  const scrollAreas = []
  for (const el of doc.querySelectorAll('body *')) {
    if (!el.getClientRects().length) continue
    const style = doc.defaultView.getComputedStyle(el)
    if (
      (el.scrollWidth > el.clientWidth + 1 && /^(auto|scroll)$/.test(style.overflowX)) ||
      (el.scrollHeight > el.clientHeight + 1 && /^(auto|scroll)$/.test(style.overflowY))
    )
      scrollAreas.push(
        (el.localName + (el.id ? '#' + el.id : '.' + [...el.classList].join('.'))).slice(0, 100),
      )
  }
  return {
    pageOverflow: [root.scrollWidth - root.clientWidth, root.scrollHeight - root.clientHeight],
    scrollAreas,
  }
}
