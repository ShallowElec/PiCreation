/** The page loading itself anew, as when another project opens, which is no leaving to warn about. */
let reloading = false
export const isReloading = () => reloading

/** Loads the page anew, or the page at `address`, such as another project's on a server. */
export function loadPage(address?: string): void {
  reloading = true
  if (address === undefined) return location.reload()
  // The browser's Back can bring this page back as it was, which then goes on saving.
  window.addEventListener('pagehide', () => (reloading = false), { once: true })
  location.assign(address)
}
