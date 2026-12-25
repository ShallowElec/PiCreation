/**
 * The steps after `draft_provider` (provider.ts) of turning a platform's docs into a provider plugin: `trial_provider`
 * sends a draft's cheapest request once, with the key the person enters and their yes to what it costs, and
 * `propose_provider_install` writes and installs the plugin and saves the key from the trial for it, once the agent's
 * mode or the person lets it. A repair of such a plugin goes the same way, as a new version that replaces the installed
 * one. What the person is told of it, what it does and costs and what a repair changes in the definition, is the tool's
 * own, not worded by the agent: a plugin runs with the app's rights, so that is the only gate. Both are for a caller that
 * holds `admin`, since they reach the owner's app: the key ends up in a plugin installed there. The trial asks in every
 * mode, as the person enters the key there.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  API_VERSION,
  type Backend,
  type Cost,
  type Credentials,
  type GenerateRequest,
  type Made,
  type Manifest,
  type MediaKind,
} from '@picreation/plugin-api'
import { createProvider, NotAllowed, type Outcome } from '@picreation/provider-kit'
import { z } from 'zod'
import { OWNER } from '../auth'
import { masked } from '../masked'
import { nameIn, plain } from '../plain'
import type { Net } from '../net/service'
import type { Project } from '../project'
import { PROPOSE_PROVIDER_TITLE } from '../shared/agent'
import { aiLabel } from '../shared/aiLabel'
import type { AskAnswer, AskField, AskRequest } from '../shared/ask'
import { money } from '../shared/image'
import { messageOf } from '../shared/reason'
import { KernelError } from '../shared/rpc'
import { withoutPaths } from '../withoutPaths'
import { askerOf, taskOf, type Questions } from '../questions'
import { origin } from '../spend'
import type { Act } from './acts'
import { asked } from './asked'
import { handle } from './handles'
import { downscale } from './picture'
import type { Drafts, ProviderDraft } from './provider'
import type { ToolContext, ToolDef, ToolResult } from './registry'

/** What a trial may cost when the agent names no cap: one cheap picture at most platforms. */
const DEFAULT_CAP: Cost = { amount: 0.1, currency: 'USD' }
/** How long one request of a trial may take, its body included, as a result is downloaded through it. */
const REQUEST_MS = 60_000
/**
 * How long a whole trial may take. The cheapest request that has not finished by then tells the agent nothing that
 * waiting longer would, and the agent's turn waits on it.
 */
const TRIAL_MS = 5 * 60_000
/** How long a no to a trial holds for its task, as any other does. */
const REFUSED_MS = 24 * 60 * 60_000
const PROMPT = 'A red apple on a white table, soft daylight'
/** The tasks a request can be made for without an input file, which a trial has none of, and what each makes. */
const FROM_TEXT: Readonly<Record<string, MediaKind>> = {
  'text-to-image': 'image',
  'text-to-video': 'video',
  'text-to-audio': 'audio',
  'text-to-speech': 'audio',
}
const MADE: Record<MediaKind, string> = { image: 'picture', video: 'video', audio: 'sound' }
/** The lines of a definition's changes the person is told of a repair, and how much of one value each shows. */
const CHANGES_SHOWN = 30
const VALUE_SHOWN = 80
/** The fixed host code of every plugin written here: the plugin is its provider definition, and nothing else runs. */
const HOST_CODE = `// Written by PiCreation: everything this plugin does is in provider.json.
import { readFile } from 'node:fs/promises'

export async function activate(context) {
  const definition = JSON.parse(await readFile(new URL('../provider.json', import.meta.url), 'utf8'))
  context.backends.register(context.providers.define(definition))
}
`

/** The plugins as installing a written one needs them: the plugin manager. */
interface ProviderPlugins {
  /** The ids of the plugins there are, and of the backends they declare, whether on or off. */
  taken(): { plugins: string[]; backends: string[] }
  /** Installs the plugin folder the kernel wrote at `dir`, and starts it. */
  install(dir: string): Promise<unknown>
  /** Installed plugin `id` when an agent wrote it: its folder and version. */
  generated(id: string): { dir: string; version: string } | undefined
  /** Puts a new version of a plugin an agent wrote, written at `dir`, in its place, and starts it. */
  replace(dir: string): Promise<unknown>
  /** Saves a credential of `plugin` as `account`'s, which only their runs sign in with. */
  saveCredential(plugin: string, key: string, value: string, account: string): Promise<void>
}

export interface ProviderTrialOptions {
  net: Pick<Net, 'fetch'>
  drafts: Drafts
  plugins: ProviderPlugins
  /** Asks the person at a page, as the dispatcher does. */
  ask(request: AskRequest, signal?: AbortSignal): Promise<AskAnswer>
}

type Request = Omit<GenerateRequest, 'dir'>

/** Every request of `draft` that needs no input file: each model, task and tier, at each size it makes. */
function requestsOf({ definition }: ProviderDraft): Request[] {
  return definition.models.flatMap((model) =>
    Object.keys(model.uses).flatMap((task) => {
      const kind = FROM_TEXT[task]
      if (!kind) return []
      const { limits } = model
      const steps = limits?.steps ? Math.min(Math.max(30, limits.steps.min), limits.steps.max) : 30
      return model.tiers.flatMap((tier) =>
        (limits?.sizes ?? [{ width: 1024, height: 1024 }]).map(({ width, height }) => ({
          kind,
          task,
          prompt: PROMPT,
          negative: '',
          model: model.id,
          tier,
          vae: '',
          loras: [],
          sampler: '',
          scheduler: '',
          steps,
          cfg: 3,
          shift: 5,
          seed: null,
          width,
          height,
          ...(kind === 'image' ? {} : { duration: Math.min(...(limits?.durations ?? [5])) }),
          ...(kind === 'video' ? { fps: Math.min(...(limits?.fps ?? [24])) } : {}),
        })),
      )
    }),
  )
}

/**
 * The request to try: the one the provider's own price rules make cheapest, the smallest first among equals, then
 * the first declared; an unpriced one only when none is priced. Undefined when no request needs no input file.
 */
async function cheapest(backend: Backend, draft: ProviderDraft): Promise<{ request: Request; cost?: Cost } | undefined> {
  const checked = await Promise.all(
    requestsOf(draft).map(async (request) => ({ request, check: await backend.check?.({ ...request, dir: '' }, {}) })),
  )
  const pixels = (r: Request) => r.width * r.height * (r.duration ?? 1)
  const ok = checked.filter((c) => c.check?.ok).sort((a, b) => pixels(a.request) - pixels(b.request))
  const priced = ok.filter((c) => c.check?.cost).sort((a, b) => (a.check?.cost?.amount ?? 0) - (b.check?.cost?.amount ?? 0))
  const pick = priced[0] ?? ok[0]
  return pick && { request: pick.request, ...(pick.check?.cost ? { cost: pick.check.cost } : {}) }
}

/** Whether `host` is one of `hosts`, where `*.example.com` stands for example.com and every subdomain of it. */
const declares = (hosts: readonly string[], host: string) =>
  hosts.some((h) => h === host || (h.startsWith('*.') && (host === h.slice(2) || host.endsWith(h.slice(1)))))

/**
 * `fetch` for a trial: every request through the Net service, to public https hosts only, and only to the hosts the
 * draft declares, each redirect hop included. `answered` hears each answer that was ok, after which the provider may
 * have charged. No redirect carries what the person signs in with to another host: Net sends the headers to the
 * request's own origin alone, and one with a body, which may hold it too, is not followed there. A request the app sends nowhere fails as `NotAllowed`, not as a connection would, since no other try
 * changes it.
 */
function trialFetch(net: Pick<Net, 'fetch'>, hosts: string[], answered: () => void): typeof fetch {
  return async (input, init = {}) => {
    const url = input instanceof Request ? input.url : String(input)
    // A Request turns any body, a form's multipart boundary included, into the bytes and headers Net sends.
    const request = new Request(url, init)
    const body = init.body == null ? undefined : new Uint8Array(await request.arrayBuffer())
    const fetched = net.fetch(url, {
      method: request.method,
      headers: Object.fromEntries(request.headers),
      ...(body ? { body } : {}),
      ...(init.signal ? { signal: init.signal } : {}),
      publicOnly: true,
      timeoutMs: REQUEST_MS,
      beforeRequest: async (at) => {
        if (!declares(hosts, at.hostname))
          throw new KernelError('forbidden', `${at.hostname} is not one of the hosts the draft declares (${hosts.join(', ')})`)
        if (body && at.origin !== new URL(url).origin)
          throw new KernelError('forbidden', `${new URL(url).host} led on to ${at.host}, where what it was sent may not go`)
      },
    })
    const response = await fetched.catch((error: unknown) => {
      throw error instanceof KernelError && error.code === 'forbidden' ? new NotAllowed(error.message) : error
    })
    if (response.ok) answered()
    return response
  }
}

const failed = (text: string, spent?: Cost): ToolResult => ({
  text,
  isError: true,
  ...(spent ? { spent: { cost: [spent], estimated: true } } : {}),
})

/** The id of the plugin a draft becomes. */
const pluginOf = (draft: ProviderDraft) => `agent.${draft.definition.id}`

/**
 * What the app calls each credential of `draft`, by its name: after the hosts it is sent to, as its own title is worded by
 * the agent, which could ask for another platform's key by it. Past the third it says how many, and the list stands below.
 */
function credentialTitles(draft: ProviderDraft): Map<string, string> {
  const all = Object.entries(draft.credentials)
  const { keyHosts } = draft
  const to = `${keyHosts.slice(0, 3).join('、')}${keyHosts.length > 3 ? ` 等 ${keyHosts.length} 个网址` : ' '}`
  return new Map(
    all.map(([name, { type }]) => {
      const same = all.filter(([, other]) => other.type === type)
      const nth = same.length > 1 ? ` ${same.findIndex(([other]) => other === name) + 1}` : ''
      return [name, `${to}的${type === 'secret' ? ' API 密钥' : '连接信息'}${nth}`]
    }),
  )
}

/** The ask fields of the credentials a trial needs, by `credentials.<name>`. An optional secret is left out. */
function credentialFields(draft: ProviderDraft): Record<string, AskField> {
  const titles = credentialTitles(draft)
  return Object.fromEntries(
    Object.entries(draft.credentials).flatMap(([name, field]): [string, AskField][] => {
      const title = titles.get(name)!
      const said = [nameIn(field.title), plain(field.description ?? '', 200)].filter(Boolean).join('，')
      const about = { description: `只会发送到 ${draft.keyHosts.join('、')}。\nAgent 的说明：${said}` }
      if (field.type === 'secret') return field.optional ? [] : [[`credentials.${name}`, { type: 'secret', title, ...about }]]
      return [[`credentials.${name}`, { type: 'text', title, ...about, ...(field.optional ? { default: '' } : {}) }]]
    }),
  )
}

/**
 * What the plugin does and what it costs, as the person is told before it is installed: which keys it sends where, each
 * host it reaches, at what price. Nothing holds an installed plugin to its hosts, so the person's yes is to these.
 */
function about(draft: ProviderDraft, backend: Backend): { keys: string[]; hosts: string[]; costs: string } {
  const per = { run: '每次', second: '每秒', megapixel: '每百万像素' } as const
  const prices = backend.catalog().models.flatMap((m) => m.prices ?? [])
  const ranges = (Object.keys(per) as (keyof typeof per)[]).flatMap((unit) => {
    const amounts = prices.filter((p) => p.per === unit).map((p) => p.amount)
    if (!amounts.length) return []
    const [low, high] = [Math.min(...amounts), Math.max(...amounts)].map((amount) => money({ amount, currency: draft.definition.currency }))
    return [`${per[unit]} ${low === high ? low : `${low}–${high}`}`]
  })
  const { keyHosts } = draft
  return {
    keys: [
      ...[...credentialTitles(draft).values()].map((title) => `会使用并保存试用时填写的 ${title}`),
      ...(keyHosts.length > 3 ? [`会把它发送到 ${keyHosts.join('、')}`] : []),
    ],
    hosts: draft.hosts.map((host) => `会访问 ${host}`),
    costs: ranges.length ? `按次付费：${ranges.join('，')}。` : '按次付费，平台没有公布价格。',
  }
}

/** Each value in `value` by its path, an array of objects with ids by those ids, so a model's changes name the model. */
function leaves(value: unknown, path: string, into: Map<string, string>): Map<string, string> {
  if (Array.isArray(value)) {
    value.forEach((item: unknown, i) => {
      const id = typeof item === 'object' && item !== null && 'id' in item && typeof item.id === 'string' ? item.id : String(i)
      leaves(item, `${path}[${id}]`, into)
    })
    if (!value.length) into.set(path, '[]')
  } else if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value)
    for (const [key, v] of entries) leaves(v, path ? `${path}.${key}` : key, into)
    if (!entries.length) into.set(path, '{}')
  } else into.set(path, JSON.stringify(value))
  return into
}

/**
 * What provider definition `after` changes of `before`, one line a value, as the person is told of a
 * repaired provider: allowing a repair is allowing what the definition sends where.
 */
export function definitionChanges(before: unknown, after: unknown): string[] {
  const [was, now] = [leaves(before, '', new Map()), leaves(after, '', new Map())]
  const cut = (value = '') => (value.length > VALUE_SHOWN ? `${value.slice(0, VALUE_SHOWN)}…` : value)
  const lines = [...new Set([...was.keys(), ...now.keys()])].flatMap((path) => {
    const [from, to] = [was.get(path), now.get(path)]
    if (from === to) return []
    if (from === undefined) return [`新增 ${path}：${cut(to)}`]
    if (to === undefined) return [`删除 ${path}：${cut(from)}`]
    return [`改动 ${path}：${cut(from)} → ${cut(to)}`]
  })
  return lines.length > CHANGES_SHOWN ? [...lines.slice(0, CHANGES_SHOWN), `另有 ${lines.length - CHANGES_SHOWN} 处改动`] : lines
}

/** `version` with its patch number one up: a repair is the same plugin, fixed. */
const bumped = (version: string) =>
  version.replace(/^(\d+\.\d+\.)(\d+).*$/, (_, head: string, patch: string) => `${head}${Number(patch) + 1}`)

/** Writes version `version` of the plugin of `draft` into the empty folder `dir`. */
async function writePlugin(dir: string, id: string, name: string, draft: ProviderDraft, version: string): Promise<void> {
  const manifest: Manifest = {
    schemaVersion: 2,
    id,
    version,
    name,
    engines: { '@picreation/plugin-api': `^${API_VERSION}` },
    host: 'host/index.mjs',
    contributes: { backends: [{ id: draft.definition.id, name }], credentials: draft.credentials },
    meta: { generatedBy: 'agent', docs: draft.docsUrl },
  }
  await mkdir(join(dir, 'host'))
  await writeFile(join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  await writeFile(join(dir, 'provider.json'), `${JSON.stringify(draft.definition, null, 2)}\n`)
  await writeFile(join(dir, 'host', 'index.mjs'), HOST_CODE)
}

type TrialContext = Pick<ToolContext, 'actor' | 'account' | 'turn' | 'loose' | 'signal' | 'client' | 'handles' | 'progress' | 'mode'> & {
  session: { project: Pick<Project, 'putFile'>; questions?: Pick<Questions, 'heardAt'> | undefined }
}

interface TrialArgs {
  draft: string
  cap?: Cost
}

interface ProposeArgs {
  draft: string
  name: string
  update?: boolean
}

/** `trial_provider` and `propose_provider_install`. */
export function providerTrialTools({ net, drafts, plugins, ask }: ProviderTrialOptions) {
  /** The key each draft's trial worked with; a draft the conversation has moved on from takes it along. */
  const tried = new WeakMap<ProviderDraft, Credentials>()
  /** The trials the person said no to, by the task it was said in. */
  const refused: { by: string; draft: ProviderDraft; what: string; at: number }[] = []

  const draftOf = (id: string): ProviderDraft => {
    const draft = drafts.get(id)
    if (!draft) throw new KernelError('not-found', 'That draft is no longer kept. Call draft_provider again for a new one.')
    return draft
  }

  const trialProvider = {
    name: 'trial_provider',
    title: '试用平台',
    description:
      "Tries a draft once at the platform with the person's key: its cheapest request (the lowest price, the smallest " +
      'size, one result, the shortest length) for a task that needs no input file. The person enters the key and ' +
      'approves the cost first. Refused before anything is sent when the estimate is over cap. Returns the result ' +
      "picture, or the platform's error to fix the definition by.",
    effect: 'run',
    // The key the person enters ends up in a plugin of the owner's app, so only a page that holds admin is asked for it.
    admin: true,
    source: 'builtin',
    does: [],
    // It asks by itself, as the person enters the key there.
    acts: () => [],
    input: z.object({
      draft: asked('', handle('d')),
      cap: z
        .object({ amount: asked('最多花费', z.number().positive()), currency: asked('货币', z.string().min(1)) })
        .optional()
        .describe('The most the trial may cost, which the person can change; 0.10 USD when left out'),
    }),
    async run({ draft: id, cap = DEFAULT_CAP }: TrialArgs, ctx: TrialContext): Promise<ToolResult> {
      const draft = draftOf(id)
      const { definition } = draft
      const by = `${askerOf(ctx)}\n${taskOf(ctx).turn ?? ''}`
      const no = refused.findLast(
        (r) =>
          r.by === by &&
          Date.now() - r.at < REFUSED_MS &&
          r.at > (ctx.session.questions?.heardAt(askerOf(ctx)) ?? 0) &&
          (r.draft.definition.id === definition.id ||
            draft.hosts.some((host) => declares(r.draft.hosts, host) || r.draft.hosts.some((h) => declares([host], h)))),
      )
      if (no && isDeepStrictEqual(no.draft, draft))
        return failed(
          `Nothing was sent, and the person was not asked again: they said no to trying this very draft in this task. A changed one is put ` +
            'to them again; or find another way that serves what they asked for, or ask them about it.',
        )
      let answered = false
      const fetch = trialFetch(net, draft.hosts, () => (answered = true))
      const backend = createProvider(definition, {}, { fetch })
      const picked = await cheapest(backend, draft)
      if (!picked) return failed(`No model of ${definition.id} makes anything from text alone, which a trial needs.`)
      const { request, cost } = picked
      const model = definition.models.find((m) => m.id === request.model)?.name ?? request.model
      const asked = `${model}, ${request.tier}, ${request.width}×${request.height}${request.duration ? `, ${request.duration} s` : ''}`
      if (cost && cost.currency !== cap.currency)
        return failed(`The cheapest request (${asked}) costs ${money(cost)}; give a cap in ${cost.currency} to try it.`)
      if (cost && cost.amount > cap.amount)
        return failed(
          `Nothing was sent: the cheapest request (${asked}) costs ${money(cost)}, over the cap of ${money(cap)}. ` +
            'Ask the person whether to try it at that price, and pass the cap they agree to.',
        )
      const what = `${nameIn(model)}，${request.width}×${request.height}${request.duration ? `，${request.duration} 秒` : ''}，1 个`
      const asker = origin(ctx.actor, undefined).label
      const keys = credentialFields(draft)
      // In 全部放行 only the key is asked for, which nobody else has; the cap of the call bounds what it costs.
      const unasked = ctx.mode === 'bypass' && !Object.keys(keys).length
      const answer: AskAnswer = unasked
        ? { action: 'accept', values: {} }
        : await ask(
            {
              title: `${asker} 想试用平台「${definition.id}」一次`,
              message: cost
                ? `用最便宜的请求试一次：${what}，预计 ${money(cost)}，由你的账户付费。`
                : `平台没有公布这个请求的价格，试一次的花费不知道：${what}。`,
              details: [
                { type: 'link', url: draft.docsUrl, label: '平台文档' },
                { type: 'text', text: `只会访问：${draft.hosts.join('、')}` },
                ...(no ? [{ type: 'text' as const, text: `你之前拒绝过：${no.what}` }] : []),
              ],
              fields: {
                ...keys,
                ...(cost
                  ? {
                      cap: {
                        type: 'number' as const,
                        title: `试用花费上限（${cost.currency}）`,
                        description: '预计花费超过上限时不发请求',
                        min: 0,
                        default: cap.amount,
                      },
                    }
                  : {}),
              },
              accept: cost ? '试用一次' : '无报价，仍试一次',
              // Money spent cannot be taken back, so no key press says yes.
              danger: true,
              origin: { kind: 'provider', label: asker },
              scope: 'admin',
              ...(ctx.client === undefined ? {} : { client: ctx.client }),
            },
            ctx.signal,
          )
      if (answer.action === 'unavailable')
        return failed('Nothing was sent: the person enters the key in PiCreation, which is not open. Ask them to open it, then try again.')
      if (answer.action === 'decline')
        refused.push({
          by,
          draft,
          what: `${definition.id}，${what}${cost ? `，预计 ${money(cost)}` : ''}，访问 ${draft.hosts.join('、')}`,
          at: Date.now(),
        })
      if (answer.action !== 'accept') return failed(`Nothing was sent: the person did not approve the trial (${answer.action}).`)
      const { values } = answer
      if (cost && typeof values['cap'] === 'number' && cost.amount > values['cap'])
        return failed(`Nothing was sent: the person set the cap to ${money({ ...cost, amount: values['cap'] })}, below ${money(cost)}.`)
      const credentials: Record<string, string> = {}
      for (const [name, field] of Object.entries(draft.credentials)) {
        const value = values[`credentials.${name}`]
        const text = typeof value === 'string' ? value.trim() : ''
        if (text) credentials[name] = text
        else if (!field.optional) return failed(`Nothing was sent: the person left credentials.${name} empty.`)
      }
      const dir = await mkdtemp(join(tmpdir(), 'picreation-trial-'))
      try {
        let made: Made
        try {
          made = await backend.generate(
            { ...request, dir },
            {
              signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(TRIAL_MS)]),
              credentials,
              progress: ({ phase }) => phase && ctx.progress(phase),
              // A trial is never picked up again after a restart.
              submitted: () => undefined,
            },
          )
        } catch (error) {
          if (ctx.signal.aborted) throw error
          // Masked, since what the model reads goes on to the transcript and its provider's logs.
          const why =
            error instanceof DOMException && error.name === 'TimeoutError'
              ? `it did not finish in ${TRIAL_MS / 60_000} min`
              : withoutPaths(masked(messageOf(error), Object.values(credentials)), [])
          // Once the platform took a request it may have charged for it, so what the trial was estimated at counts.
          return failed(
            `The trial of ${asked} failed: ${why}. Fix the definition with draft_provider and try the new draft.`,
            (error as Outcome | undefined)?.cost ?? (answered ? cost : undefined),
          )
        }
        const [output] = made.outputs
        if (!output) return failed('The platform answered without a result.', answered ? cost : undefined)
        const asset = await ctx.session.project.putFile(output.file, (id) => aiLabel(pluginOf(draft), id))
        tried.set(draft, credentials)
        const charged = made.cost ?? cost
        // provider-kit reports the estimate as the cost when the answer says none, so the same amount is an estimate.
        const estimated = !made.cost || (cost !== undefined && made.cost.amount === cost.amount && made.cost.currency === cost.currency)
        return {
          text:
            `The trial worked: ${asked} made a ${MADE[output.kind]}${charged ? ` for ${money(charged)}` : ''}. It is kept in ` +
            `the project, off the canvas. To install the provider, call propose_provider_install with draft ${ctx.handles.of('d', id)}.`,
          ...(output.kind === 'image' ? { images: [{ asset, ...(await downscale(output.file)) }] } : {}),
          ...(charged ? { spent: { cost: [charged], estimated } } : {}),
        }
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    },
  } satisfies ToolDef<TrialArgs>

  /** What installing or repairing with the draft of `args` takes and does; refused with why where it cannot be done. */
  async function proposal({ draft: id, name: given, update = false }: ProposeArgs) {
    const refuse = (text: string) => new KernelError('refused', text)
    // The agent words the name, and what the person is told is the only gate, so no character of it may reorder or split a line.
    const name = nameIn(given)
    if (!name) throw refuse("Give the platform's name in printable characters.")
    const draft = draftOf(id)
    const credentials = tried.get(draft)
    if (!credentials) throw refuse('Try the draft with trial_provider first: only a draft whose trial worked is installed.')
    const plugin = pluginOf(draft)
    const installed = plugins.generated(plugin)
    if (update) {
      if (!installed) throw refuse(`No plugin ${plugin} that an agent wrote is installed; keep the id of the definition it repairs.`)
      const before: unknown = JSON.parse(await readFile(join(installed.dir, 'provider.json'), 'utf8'))
      const changes = definitionChanges(before, draft.definition)
      if (!changes.length) throw refuse(`The draft is the definition ${plugin} has already; change what the errors point at.`)
      return { name, draft, credentials, plugin, version: bumped(installed.version), changes }
    }
    const taken = plugins.taken()
    if (taken.plugins.includes(plugin))
      throw refuse(
        installed
          ? `A plugin ${plugin} is installed already. To repair it with this draft, call again with update: true.`
          : `A plugin ${plugin} is installed already. The person removes it in 设置 › 插件 before another is installed under its id.`,
      )
    if (taken.backends.includes(draft.definition.id))
      throw refuse(`A backend ${draft.definition.id} exists already; draft the provider again under another id.`)
    return { name, draft, credentials, plugin, version: '0.1.0' }
  }

  const proposeProviderInstall = {
    name: 'propose_provider_install',
    title: PROPOSE_PROVIDER_TITLE,
    description:
      'Installs a draft whose trial worked as a provider plugin; the person is told what the plugin does and what it ' +
      'costs, and the key from the trial is saved for it. With update, the draft repairs the plugin an agent wrote for ' +
      'the same id: the person is told what it changes, and the new version replaces the installed one.',
    effect: 'edit',
    // It installs a plugin into the owner's app and saves a key for it, as installPlugin needs admin.
    admin: true,
    source: 'builtin',
    does: ['installPlugin', 'saveCredential'],
    async acts(args: ProposeArgs): Promise<Act[]> {
      const { name, draft, version, changes } = await proposal(args)
      const { keys, hosts, costs } = about(draft, createProvider(draft.definition))
      const facts = [
        ...keys,
        changes ? `把插件「${name}」更新到 ${version}` : `插件名称：${name}`,
        ...hosts,
        costs,
        `平台文档：${plain(draft.docsUrl, 300)}`,
        // Values from the docs page, which nobody vouches for.
        ...(changes ?? []).map((text) => plain(text, 300)),
      ]
      return [{ does: { title: PROPOSE_PROVIDER_TITLE, undo: 'none', risks: ['code', 'rights'] }, known: [{ facts }] }]
    },
    input: z.object({
      draft: asked('', handle('d')),
      name: asked('', z.string().trim().min(1).max(40).describe("The platform's name as people know it, such as Pix AI")),
      update: asked('', z.boolean().optional().describe('Repair the installed plugin of this id, which an agent wrote, with the draft')),
    }),
    async run(args: ProposeArgs, ctx: Pick<ToolContext, 'account'>): Promise<ToolResult> {
      const { name, draft, credentials, plugin, version, changes } = await proposal(args)
      const dir = await mkdtemp(join(tmpdir(), 'picreation-provider-'))
      try {
        await writePlugin(dir, plugin, name, draft, version)
        if (changes) await plugins.replace(dir)
        else await plugins.install(dir)
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
      // A repair's key is the one its trial worked with, which the new version gets.
      for (const [key, value] of Object.entries(credentials)) await plugins.saveCredential(plugin, key, value, ctx.account ?? OWNER)
      return {
        text: changes
          ? `Updated ${plugin} to version ${version}, with the key from the trial saved for it.`
          : `Installed ${name} as plugin ${plugin}, switched on, with the key from the trial saved for it.`,
      }
    },
  } satisfies ToolDef<ProposeArgs>

  return { trialProvider, proposeProviderInstall }
}
