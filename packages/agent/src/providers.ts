import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createModels, type Api, type AuthInteraction, type AuthType, type Model, type Provider } from '@earendil-works/pi-ai'
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic'
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai'
import { openrouterProvider } from '@earendil-works/pi-ai/providers/openrouter'
import type { LoginProvider } from '@picreation/plugin-api'
import { agentVault, type AgentSecrets } from './credentials'
import { latestModel } from './latest'

/**
 * The pi providers the app ships, each from its own subpath: `providers/all` would bundle every provider's SDK into
 * the kernel. GitHub Copilot is not among them: its login borrows another app's client id.
 */
const FACTORIES: Record<LoginProvider['piProvider'], () => Provider> = {
  anthropic: anthropicProvider,
  openai: openaiProvider,
  openrouter: openrouterProvider,
}

/** Why `entry` cannot be offered beside the entries already taken, or undefined when it can. */
function refusal(entry: LoginProvider, taken: ReadonlyMap<string, LoginProvider>): string | undefined {
  if (taken.has(entry.id)) return `login provider ${entry.id} is given twice`
  // pi keeps one credential per pi provider, so two logins on one would overwrite each other's.
  const other = [...taken.values()].find((e) => e.piProvider === entry.piProvider)
  if (other) return `login providers ${other.id} and ${entry.id} both use ${entry.piProvider}`
  // Checked here as well as in the data schema, since this is what reaches pi: Anthropic's terms forbid other apps
  // from offering Claude.ai (Pro/Max) login, which pi's anthropic provider has.
  if (entry.piProvider === 'anthropic' && entry.auth.includes('oauth')) {
    return `login provider ${entry.id}: anthropic offers API-key login only, as Anthropic's terms forbid other apps from offering Claude.ai login`
  }
  return undefined
}

/**
 * `latestModel`, with a list it finds nothing in told as null: the status of every provider is read together, so one
 * provider's list must not keep the others from showing.
 */
function newest(models: readonly { id: string }[], rule: LoginProvider['defaultModel']): string | null {
  try {
    return latestModel(models, rule)
  } catch {
    return null
  }
}

/** The pi provider with only the login methods the data lists. */
function piProvider(entry: LoginProvider): Provider {
  const base = FACTORIES[entry.piProvider]()
  return {
    ...base,
    auth: {
      apiKey: entry.auth.includes('api_key') ? base.auth.apiKey : undefined,
      oauth: entry.auth.includes('oauth') ? base.auth.oauth : undefined,
    },
  }
}

export interface ProviderStatus {
  id: string
  name: string
  auth: AuthType[]
  billing: LoginProvider['billing']
  /** How the person is logged in, or null. */
  loggedIn: AuthType | null
  /** The ids of the models the login can use; none while logged out. */
  models: string[]
  /**
   * The model a turn takes when none is chosen, as `resolve` finds it; null when the provider lists no model the rule
   * matches, which a turn then fails on.
   */
  latest: string | null
}

/** A login provider left out, so the kernel can log it and show it among the plugin problems. */
export interface SkippedProvider {
  /** The entry as given, so the kernel can tell which plugin's file it came from. */
  entry: LoginProvider
  reason: string
}

export interface AgentModels {
  /** The entries left out; the first of two that conflict is kept, so one plugin cannot take the others away. */
  skipped: readonly SkippedProvider[]
  status(): Promise<ProviderStatus[]>
  /** Runs the provider's login flow, asking through `interaction`, and keeps the credential in the vault. */
  login(id: string, type: AuthType, interaction: AuthInteraction): Promise<void>
  logout(id: string): Promise<void>
  /** The model to use: `model` when given, else the newest one the provider's rule finds. */
  resolve(id: string, model?: string): Promise<Model<Api>>
  /** Whether the provider's requests are metered or paid by the person's plan, as its data says. */
  billing(id: string): LoginProvider['billing']
  /** Sends a request for a model `resolve` gave, with the login kept in the vault; pi's agent loop calls it. */
  stream: StreamFn
}

export function createAgentModels(o: { providers: readonly LoginProvider[]; secrets: AgentSecrets }): AgentModels {
  const vault = agentVault(o.secrets)
  const models = createModels({
    credentials: vault.credentials,
    // Only a login the person made in the app counts: no ANTHROPIC_API_KEY or the like from the environment, no files.
    authContext: { env: async () => undefined, fileExists: async () => false },
    identity: { userAgent: { custom: 'PiCreation' } },
  })
  const entries = new Map<string, LoginProvider>()
  const skipped: SkippedProvider[] = []
  for (const entry of o.providers) {
    const reason = refusal(entry, entries)
    if (reason) {
      skipped.push({ entry, reason })
      continue
    }
    models.setProvider(piProvider(entry))
    entries.set(entry.id, entry)
  }
  const find = (id: string) => {
    const entry = entries.get(id)
    if (!entry) throw new Error(`there is no login provider ${id}`)
    return entry
  }

  return {
    skipped,
    status: () =>
      Promise.all(
        [...entries.values()].map(async ({ id, name, auth, billing, piProvider, defaultModel }) => {
          const available = await models.getAvailable(piProvider)
          return {
            id,
            name,
            auth,
            billing,
            loggedIn: (await models.checkAuth(piProvider))?.type ?? null,
            models: available.map((m) => m.id),
            latest: newest(available, defaultModel),
          }
        }),
      ),
    async login(id, type, interaction) {
      const entry = find(id)
      const deviceId = await vault.deviceId()
      await models.login(entry.piProvider, type, interaction, {
        agentName: entry.agentName ?? 'PiCreation',
        getDeviceId: () => deviceId,
      })
    },
    logout: (id) => models.logout(find(id).piProvider),
    async resolve(id, model) {
      const entry = find(id)
      if (!(await models.checkAuth(entry.piProvider))) throw new Error(`${entry.name} is not logged in`)
      const wanted = model ?? latestModel(await models.getAvailable(entry.piProvider), entry.defaultModel)
      const found = models.getModel(entry.piProvider, wanted)
      if (!found) throw new Error(`${entry.name} has no model ${wanted}`)
      return found
    },
    billing: (id) => find(id).billing,
    stream: (model, context, options) => models.streamSimple(model, context, options),
  }
}
