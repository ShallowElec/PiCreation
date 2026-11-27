// Preloaded with `--import` into a plugin's process when the kernel audits or enforces its permissions (see
// pluginPermissions.ts), so it hears what the process's own modules and native code load at start as well, which
// happens before the entry's first line. Node publishes each access the flags do not allow on these channels, denied or,
// under `--permission-audit`, only noted, and prints nothing; this passes them on to the kernel.
import { subscribe } from 'node:diagnostics_channel'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getCallSites } from 'node:util'
import type { HostMessage } from './protocol.ts'

const SCOPES = ['fs', 'child', 'net', 'worker', 'addon', 'wasi', 'ffi', 'inspector', 'openssl-store']
/** What was reported already: loading one package reads many files of one folder, and the kernel needs it once. */
const reported = new Set<string>()

/**
 * The module that loads an addon, which Node leaves out of the message: the first caller that is neither Node's nor
 * this module, so the kernel can tell the host's own addon from one a plugin loads.
 */
function loader(): string {
  const site = getCallSites(32).find(({ scriptName }) => scriptName && !scriptName.startsWith('node:') && scriptName !== import.meta.url)
  return site ? (site.scriptName.startsWith('file:') ? fileURLToPath(site.scriptName) : site.scriptName) : ''
}

for (const scope of SCOPES) {
  subscribe(`node:permission-model:${scope}`, (message) => {
    const { permission, resource: named } = message as { permission: string; resource: string }
    const resource = scope === 'addon' && !named ? loader() : named
    const key = `${scope}\0${permission}\0${scope === 'fs' ? dirname(resource) : resource}`
    if (reported.has(key)) return
    reported.add(key)
    process.send?.({ type: 'audit', scope, permission, resource } satisfies HostMessage)
  })
}
