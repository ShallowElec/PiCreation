import type { StreamFn } from '@earendil-works/pi-agent-core'
import {
  createModels,
  type Api,
  type AuthInteraction,
  type AuthType,
  type KnownProvider,
  type Model,
  type Provider,
} from '@earendil-works/pi-ai'
import { registerLazyOAuthFlows } from '@earendil-works/pi-ai/lazy-oauth'
import type { LoginProvider } from '@picreation/plugin-api'
import { agentVault, type AgentSecrets } from './credentials'
import { latestModel } from './latest'

// The packaged kernel has no pi-ai source tree beside it. Give the bundler literal imports for the Node login flows.
registerLazyOAuthFlows()

type Billing = NonNullable<LoginProvider['billing']>

type Refused = 'github-copilot'
/** pi providers no login may use, with why. */
const REFUSED: Record<Refused, string> = {
  'github-copilot': "its login borrows another app's OAuth client id",
}

/**
 * Every provider pi ships but those refused, each imported the first time a login uses it, so the kernel starts
 * without any provider's code or model list. Literal subpaths, so the kernel's bundle keeps each a chunk of its own;
 * `providers/all` would load them all at once. Keyed by pi's own list of provider ids, so a pi that adds or drops one
 * fails the type check here.
 */
const PI_PROVIDERS: Record<Exclude<KnownProvider, Refused>, () => Promise<Provider>> = {
  'amazon-bedrock': async () => (await import('@earendil-works/pi-ai/providers/amazon-bedrock')).amazonBedrockProvider(),
  'ant-ling': async () => (await import('@earendil-works/pi-ai/providers/ant-ling')).antLingProvider(),
  anthropic: async () => (await import('@earendil-works/pi-ai/providers/anthropic')).anthropicProvider(),
  azure: async () => (await import('@earendil-works/pi-ai/providers/azure')).azureProvider(),
  baseten: async () => (await import('@earendil-works/pi-ai/providers/baseten')).basetenProvider(),
  cerebras: async () => (await import('@earendil-works/pi-ai/providers/cerebras')).cerebrasProvider(),
  'cloudflare-ai-gateway': async () =>
    (await import('@earendil-works/pi-ai/providers/cloudflare-ai-gateway')).cloudflareAIGatewayProvider(),
  'cloudflare-workers-ai': async () =>
    (await import('@earendil-works/pi-ai/providers/cloudflare-workers-ai')).cloudflareWorkersAIProvider(),
  deepseek: async () => (await import('@earendil-works/pi-ai/providers/deepseek')).deepseekProvider(),
  fireworks: async () => (await import('@earendil-works/pi-ai/providers/fireworks')).fireworksProvider(),
  google: async () => (await import('@earendil-works/pi-ai/providers/google')).googleProvider(),
  'google-vertex': async () => (await import('@earendil-works/pi-ai/providers/google-vertex')).googleVertexProvider(),
  groq: async () => (await import('@earendil-works/pi-ai/providers/groq')).groqProvider(),
  huggingface: async () => (await import('@earendil-works/pi-ai/providers/huggingface')).huggingfaceProvider(),
  'kimi-coding': async () => (await import('@earendil-works/pi-ai/providers/kimi-coding')).kimiCodingProvider(),
  meta: async () => (await import('@earendil-works/pi-ai/providers/meta')).metaProvider(),
  minimax: async () => (await import('@earendil-works/pi-ai/providers/minimax')).minimaxProvider(),
  'minimax-cn': async () => (await import('@earendil-works/pi-ai/providers/minimax-cn')).minimaxCnProvider(),
  mistral: async () => (await import('@earendil-works/pi-ai/providers/mistral')).mistralProvider(),
  moonshotai: async () => (await import('@earendil-works/pi-ai/providers/moonshotai')).moonshotaiProvider(),
  'moonshotai-cn': async () => (await import('@earendil-works/pi-ai/providers/moonshotai-cn')).moonshotaiCnProvider(),
  nvidia: async () => (await import('@earendil-works/pi-ai/providers/nvidia')).nvidiaProvider(),
  openai: async () => (await import('@earendil-works/pi-ai/providers/openai')).openaiProvider(),
  'openai-codex': async () => (await import('@earendil-works/pi-ai/providers/openai-codex')).openaiCodexProvider(),
  opencode: async () => (await import('@earendil-works/pi-ai/providers/opencode')).opencodeProvider(),
  'opencode-go': async () => (await import('@earendil-works/pi-ai/providers/opencode-go')).opencodeGoProvider(),
  openrouter: async () => (await import('@earendil-works/pi-ai/providers/openrouter')).openrouterProvider(),
  'qwen-token-plan': async () => (await import('@earendil-works/pi-ai/providers/qwen-token-plan')).qwenTokenPlanProvider(),
  'qwen-token-plan-cn': async () => (await import('@earendil-works/pi-ai/providers/qwen-token-plan-cn')).qwenTokenPlanCnProvider(),
  'qwen-token-plan-individual': async () =>
    (await import('@earendil-works/pi-ai/providers/qwen-token-plan-individual')).qwenTokenPlanIndividualProvider(),
  'qwen-token-plan-individual-cn': async () =>
    (await import('@earendil-works/pi-ai/providers/qwen-token-plan-individual-cn')).qwenTokenPlanIndividualCnProvider(),
  radius: async () => (await import('@earendil-works/pi-ai/providers/radius')).radiusProvider(),
  together: async () => (await import('@earendil-works/pi-ai/providers/together')).togetherProvider(),
  typesafe: async () => (await import('@earendil-works/pi-ai/providers/typesafe')).typesafeProvider(),
  'vercel-ai-gateway': async () => (await import('@earendil-works/pi-ai/providers/vercel-ai-gateway')).vercelAIGatewayProvider(),
  xai: async () => (await import('@earendil-works/pi-ai/providers/xai')).xaiProvider(),
  xiaomi: async () => (await import('@earendil-works/pi-ai/providers/xiaomi')).xiaomiProvider(),
  'xiaomi-token-plan-ams': async () => (await import('@earendil-works/pi-ai/providers/xiaomi-token-plan-ams')).xiaomiTokenPlanAmsProvider(),
  'xiaomi-token-plan-cn': async () => (await import('@earendil-works/pi-ai/providers/xiaomi-token-plan-cn')).xiaomiTokenPlanCnProvider(),
  'xiaomi-token-plan-sgp': async () => (await import('@earendil-works/pi-ai/providers/xiaomi-token-plan-sgp')).xiaomiTokenPlanSgpProvider(),
  zai: async () => (await import('@earendil-works/pi-ai/providers/zai')).zaiProvider(),
  'zai-coding-cn': async () => (await import('@earendil-works/pi-ai/providers/zai-coding-cn')).zaiCodingCnProvider(),
}

// Own keys only: an id such as `constructor` is lower case letters too.
const isRefused = (id: string): id is Refused => Object.hasOwn(REFUSED, id)
const isPiProvider = (id: string): id is keyof typeof PI_PROVIDERS => Object.hasOwn(PI_PROVIDERS, id)

/** Why `entry` cannot be offered beside the entries already taken, or undefined when it can. */
function refusal(entry: LoginProvider, taken: ReadonlyMap<string, LoginProvider>): string | undefined {
  if (taken.has(entry.id)) return `login provider ${entry.id} is given twice`
  if (isRefused(entry.piProvider)) return `login provider ${entry.id}: ${entry.piProvider} is left out, as ${REFUSED[entry.piProvider]}`
  if (!isPiProvider(entry.piProvider)) return `login provider ${entry.id}: ${entry.piProvider} is not one of pi's providers`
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
function newest(models: Parameters<typeof latestModel>[0], rule: LoginProvider['defaultModel']): string | null {
  try {
    return latestModel(models, rule)
  } catch {
    return null
  }
}

/** The pi provider with only the login methods the data lists. */
function restricted(base: Provider, entry: LoginProvider): Provider {
  return {
    ...base,
    auth: {
      apiKey: entry.auth.includes('api_key') ? base.auth.apiKey : undefined,
      oauth: entry.auth.includes('oauth') ? base.auth.oauth : undefined,
    },
  }
}

/** Who pays for a login's requests: what the data says, else a subscription account's plan, else the price per token. */
function billingOf(entry: LoginProvider, provider: Provider, loggedIn: AuthType | null): Billing {
  return entry.billing ?? (loggedIn === 'oauth' && provider.auth.oauth?.isSubscription ? 'plan' : 'metered')
}

export interface ProviderStatus {
  id: string
  name: string
  auth: AuthType[]
  /** Who pays for the login's requests; while logged out, as the data says, else by the price per token. */
  billing: Billing
  /** How the person is logged in, or null. */
  loggedIn: AuthType | null
  /** The ids of the models the login can use; none while logged out. */
  models: string[]
  /** Those of them that cannot be shown a picture, when there are any. */
  blind?: string[]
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
  /** Whether the login's requests are metered or paid by the person's plan, as `billingOf` tells. */
  billing(id: string): Promise<Billing>
  /** Sends a request for a model `resolve` gave, with the login kept in the vault; pi's agent loop calls it. */
  stream: StreamFn
}

export function createAgentModels(o: { providers: readonly LoginProvider[]; secrets: AgentSecrets }): AgentModels {
  const entries = new Map<string, LoginProvider>()
  const skipped: SkippedProvider[] = []
  for (const entry of o.providers) {
    const reason = refusal(entry, entries)
    if (reason) skipped.push({ entry, reason })
    else entries.set(entry.id, entry)
  }
  const vault = agentVault(o.secrets, entries)
  const models = createModels({
    credentials: vault.credentials,
    // Only a login the person made in the app counts: no ANTHROPIC_API_KEY or the like from the environment, no files.
    authContext: { env: async () => undefined, fileExists: async () => false },
    identity: { userAgent: { custom: 'PiCreation' } },
  })
  const find = (id: string) => {
    const entry = entries.get(id)
    if (!entry) throw new Error(`there is no login provider ${id}`)
    return entry
  }
  // One import per pi provider, kept, so its OAuth flow and model list load once; refusal() has made sure it is one.
  const loaded = new Map<string, Promise<Provider>>()
  const ready = (entry: LoginProvider): Promise<Provider> => {
    let provider = loaded.get(entry.piProvider)
    if (!provider) {
      provider = PI_PROVIDERS[entry.piProvider as keyof typeof PI_PROVIDERS]().then((base: Provider) => {
        const only = restricted(base, entry)
        models.setProvider(only)
        return only
      })
      loaded.set(entry.piProvider, provider)
    }
    return provider
  }
  const loggedIn = async (entry: LoginProvider) => (await models.checkAuth(entry.piProvider))?.type ?? null

  return {
    skipped,
    async status() {
      // Only a provider with a credential in the vault can be logged in, so the others are told without loading them.
      const stored = new Set((await vault.credentials.list()).map((c) => c.providerId))
      return Promise.all(
        [...entries.values()].map(async (entry): Promise<ProviderStatus> => {
          const { id, name, auth, defaultModel } = entry
          if (!stored.has(entry.piProvider)) {
            return {
              id,
              name,
              auth,
              billing: entry.billing ?? 'metered',
              loggedIn: null,
              models: [],
              latest: defaultModel?.fallback ?? null,
            }
          }
          const provider = await ready(entry)
          const login = await loggedIn(entry)
          const available = await models.getAvailable(entry.piProvider)
          const blind = available.flatMap((m) => (m.input.includes('image') ? [] : m.id))
          return {
            id,
            name,
            auth,
            billing: billingOf(entry, provider, login),
            loggedIn: login,
            models: available.map((m) => m.id),
            ...(blind.length && { blind }),
            latest: newest(available, defaultModel),
          }
        }),
      )
    },
    async login(id, type, interaction) {
      const entry = find(id)
      await ready(entry)
      const deviceId = await vault.deviceId(type === 'oauth' ? entry.piProvider : undefined)
      await models.login(entry.piProvider, type, interaction, {
        agentName: entry.agentName ?? 'PiCreation',
        getDeviceId: () => deviceId,
      })
    },
    logout: (id) => models.logout(find(id).piProvider),
    async resolve(id, model) {
      const entry = find(id)
      await ready(entry)
      if (!(await loggedIn(entry))) throw new Error(`「${entry.name}」未登录：在「设置 › 小派」登录`)
      const wanted = model ?? latestModel(await models.getAvailable(entry.piProvider), entry.defaultModel)
      const found = models.getModel(entry.piProvider, wanted)
      if (!found) throw new Error(`「${entry.name}」没有模型 ${wanted}：换一个模型`)
      return found
    },
    async billing(id) {
      const entry = find(id)
      return billingOf(entry, await ready(entry), await loggedIn(entry))
    },
    stream: (model, context, options) => models.streamSimple(model, context, options),
  }
}
