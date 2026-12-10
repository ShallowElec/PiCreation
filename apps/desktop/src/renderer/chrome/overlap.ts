/** Whether `el` covers any element `selector` finds, on screen: what floats over the canvas checks it gives way. */
export function overlapsAny(el: Element, selector: string): boolean {
  const at = el.getBoundingClientRect()
  return [...document.querySelectorAll(selector)].some((other) => {
    const r = other.getBoundingClientRect()
    return at.left < r.right && r.left < at.right && at.top < r.bottom && r.top < at.bottom
  })
}
