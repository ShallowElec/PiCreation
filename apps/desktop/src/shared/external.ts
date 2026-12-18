/**
 * Which addresses the desktop app hands to the user's browser. No Electron here, so the rule is tested on its own and
 * the page decides by the same one whether its button can open an address at all.
 */

/** The host names of this machine's own loopback, as a URL's `hostname` gives them. */
export const LOOPBACK_HOSTS: readonly string[] = ['127.0.0.1', 'localhost', '[::1]']

/**
 * Whether a window may open `url` in the user's browser: any https address, and a plain http one only on this machine's
 * loopback, where an engine the app runs serves its own page such as ComfyUI's, and only from a window on this machine's
 * kernel (`local`). A server's window has no engine on this machine, so its page cannot send the browser to whatever
 * listens on this computer's loopback; plain http to another host would leave the app unencrypted.
 */
export function opensExternally(url: string, local: boolean): boolean {
  if (!URL.canParse(url)) return false
  const { protocol, hostname } = new URL(url)
  return protocol === 'https:' || (protocol === 'http:' && local && LOOPBACK_HOSTS.includes(hostname))
}
