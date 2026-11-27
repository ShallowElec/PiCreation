/**
 * Writes the built-in login providers (`plugins/agent-providers`) from pi's own list of providers, one file each, so a
 * pi update brings its new providers: `pnpm --filter @picreation/agent providers`. Each file offers the login methods
 * pi defines for its provider, except those the agent refuses anyway (`REFUSED` and Claude.ai login in
 * `src/providers.ts`), and keeps a default-model rule written into it by hand.
 */
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { builtinProviders } from '@earendil-works/pi-ai/providers/all'

const root = new URL('../../../', import.meta.url)
const plugin = new URL('plugins/agent-providers/', root)
const folder = new URL('providers/', plugin)
const read = (url: URL): Record<string, unknown> | undefined => {
  try {
    return JSON.parse(readFileSync(url, 'utf8')) as Record<string, unknown>
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

const files: string[] = []
// Anthropic first: with no provider chosen, the agent takes the first one logged in, and newest Claude is the default.
const providers = builtinProviders().toSorted((a, b) => Number(b.id === 'anthropic') - Number(a.id === 'anthropic'))
for (const provider of providers) {
  // Copilot's login borrows another app's client id; a provider with no chat model, such as a classifier's, has no
  // model a turn could use.
  if (provider.id === 'github-copilot' || provider.getModels().length === 0) continue
  const auth = [
    ...(provider.auth.apiKey ? ['api_key'] : []),
    // Anthropic's terms forbid other apps from offering Claude.ai login.
    ...(provider.auth.oauth && provider.id !== 'anthropic' ? ['oauth'] : []),
  ]
  const file = `providers/${provider.id}.json`
  const kept = read(new URL(file, plugin))
  const entry = {
    schemaVersion: 1,
    id: provider.id,
    name: provider.name,
    piProvider: provider.id,
    auth,
    // A provider reached only through a subscription is paid by it; any other login's billing pi tells as it logs in.
    ...(auth.length === 1 && auth[0] === 'oauth' && provider.auth.oauth?.isSubscription ? { billing: 'plan' } : {}),
    ...(kept?.['agentName'] ? { agentName: kept['agentName'] } : {}),
    ...(kept?.['defaultModel'] ? { defaultModel: kept['defaultModel'] } : {}),
  }
  writeFileSync(new URL(file, plugin), `${JSON.stringify(entry, null, 2)}\n`)
  files.push(file)
}
for (const name of readdirSync(folder)) if (!files.includes(`providers/${name}`)) rmSync(new URL(name, folder))

// Only the list is replaced, so the rest of the manifest keeps its hand-written form.
const manifest = new URL('manifest.json', plugin)
const text = readFileSync(manifest, 'utf8').replace(/"agentProviders": \[[^\]]*\]/, `"agentProviders": ${JSON.stringify(files)}`)
writeFileSync(manifest, text)
execFileSync('pnpm', ['exec', 'prettier', '--write', '--log-level', 'warn', 'plugins/agent-providers'], { cwd: root, stdio: 'inherit' })
