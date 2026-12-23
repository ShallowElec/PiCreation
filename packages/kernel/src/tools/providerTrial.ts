/**
 * The steps after `draft_provider` (provider.ts) of turning a platform's docs into a provider plugin: `trial_provider`
 * sends a draft's cheapest request once, with the key the person enters and their yes to what it costs, and
 * `propose_provider_install` asks the person whether to install the plugin, saying what it does and what it costs, then
 * writes and installs it and saves the key from the trial for it. A repair of such a plugin goes the same way, as a new
 * version that replaces the installed one, the question listing what it changes in the definition. The question is the
 * tool's own, not one the agent words, and a plugin runs with the app's rights, so the person's yes is the only gate.
 * Offered to the built-in agent only, and only as a caller that holds `admin`, since both reach the owner's app: the
 * key ends up in a plugin installed there.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
import { createProvider } from '@picreation/provider-kit'
import { z } from 'zod'
import { OWNER } from '../auth'
import { masked } from '../masked'
import { plain } from '../plain'
import type { Net } from '../net/service'
import type { Project } from '../project'
import { PROPOSE_PROVIDER_TITLE } from '../shared/agent'
import { aiLabel } from '../shared/aiLabel'
import type { AskAnswer, AskField, AskRequest } from '../shared/ask'
import { money } from '../shared/image'
import { KernelError } from '../shared/rpc'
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
const PROMPT = 'A red apple on a white table, soft daylight'
/** The tasks a request can be made for without an input file, which a trial has none of, and what each makes. */
const FROM_TEXT: Readonly<Record<string, MediaKind>> = {
  'text-to-image': 'image',
  'text-to-video': 'video',
  'text-to-audio': 'audio',
  'text-to-speech': 'audio',
}
const MADE: Record<MediaKind, string> = { image: 'picture', video: 'video', audio: 'sound' }
/** The lines of a definition's changes the question about a repair lists, and how much of one value each shows. */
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
 * have charged, and `refused` why the app sent a request nowhere: it is answered as a no, not failed as a connection
 * would, since no other try changes it.
 */
function trialFetch(net: Pick<Net, 'fetch'>, hosts: string[], answered: () => void, refused: (why: KernelError) => void): typeof fetch {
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
      },
    })
    const response = await fetched.catch((error: unknown) => {
      if (!(error instanceof KernelError) || error.code !== 'forbidden') throw error
      refused(error)
      return new Response(null, { status: 403 })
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

const messageOf = (error: unknown): string =>
  error instanceof Error ? (error.cause instanceof Error ? `${error.message} (${error.cause.message})` : error.message) : String(error)

/** The ask fields of the credentials a trial needs, by `credentials.<name>`. An optional secret is left out. */
function credentialFields({ credentials }: ProviderDraft): Record<string, AskField> {
  return Object.fromEntries(
    Object.entries(credentials).flatMap(([name, field]): [string, AskField][] => {
      const { title, description } = field
      const about = description === undefined ? {} : { description }
      if (field.type === 'secret') return field.optional ? [] : [[`credentials.${name}`, { type: 'secret', title, ...about }]]
      return [[`credentials.${name}`, { type: 'text', title, ...about, ...(field.optional ? { default: '' } : {}) }]]
    }),
  )
}

/**
 * What the plugin does and what it costs, as the question about installing it says: which hosts it reaches, which keys
 * it sends them, at what price. Nothing holds an installed plugin to its hosts, so the person's yes is to these.
 */
function about(draft: ProviderDraft, name: string, backend: Backend): { does: string; costs: string } {
  const keys = Object.values(draft.credentials).map((c) => plain(c.title, 40))
  const per = { run: '每次', second: '每秒', megapixel: '每百万像素' } as const
  const prices = backend.catalog().models.flatMap((m) => m.prices ?? [])
  const ranges = (Object.keys(per) as (keyof typeof per)[]).flatMap((unit) => {
    const amounts = prices.filter((p) => p.per === unit).map((p) => p.amount)
    if (!amounts.length) return []
    const [low, high] = [Math.min(...amounts), Math.max(...amounts)].map((amount) => money({ amount, currency: draft.definition.currency }))
    return [`${per[unit]} ${low === high ? low : `${low}–${high}`}`]
  })
  return {
    does: `调用「${name}」的接口生成并下载结果，会访问 ${draft.hosts.join('、')}${keys.length ? `，并把试用时填写的${keys.join('、')}发给它们` : ''}。`,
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
 * What provider definition `after` changes of `before`, one line a value, as the question about a repaired provider
 * lists them: allowing a repair is allowing what the definition sends where.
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

type TrialContext = Pick<ToolContext, 'signal' | 'client' | 'handles' | 'progress'> & {
  session: { project: Pick<Project, 'putFile'> }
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
    audience: ['builtin'],
    input: z.object({
      draft: handle('d'),
      cap: z
        .object({ amount: z.number().positive(), currency: z.string().min(1) })
        .optional()
        .describe('The most the trial may cost, which the person can change; 0.10 USD when left out'),
    }),
    async run({ draft: id, cap = DEFAULT_CAP }: TrialArgs, ctx: TrialContext): Promise<ToolResult> {
      const draft = draftOf(id)
      const { definition } = draft
      let answered = false
      let refused: KernelError | undefined
      const fetch = trialFetch(
        net,
        draft.hosts,
        () => (answered = true),
        (why) => (refused = why),
      )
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
      const what = `${model}，${request.width}×${request.height}${request.duration ? `，${request.duration} 秒` : ''}，1 个`
      const answer = await ask(
        {
          title: `Agent 想试用平台「${definition.id}」一次`,
          message: cost
            ? `用最便宜的请求试一次：${what}，预计 ${money(cost)}，由你的账户付费。`
            : `平台没有公布这个请求的价格，试一次的花费不知道：${what}。`,
          details: [
            { type: 'link', url: draft.docsUrl, label: '平台文档' },
            { type: 'text', text: `只会访问：${draft.hosts.join('、')}` },
          ],
          fields: {
            ...credentialFields(draft),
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
          origin: { kind: 'provider', label: 'Agent' },
          scope: 'admin',
          ...(ctx.client === undefined ? {} : { client: ctx.client }),
        },
        ctx.signal,
      )
      if (answer.action !== 'accept') return failed(`Nothing was sent: the person did not approve the trial (${answer.action}).`)
      const { values } = answer
      if (cost && typeof values['cap'] === 'number' && cost.amount > values['cap'])
        return failed(`Nothing was sent: the person set the cap to ${money({ ...cost, amount: values['cap'] })}, below ${money(cost)}.`)
      const credentials: Record<string, string> = {}
      for (const [name, field] of Object.entries(draft.credentials)) {
        const value = values[`credentials.${name}`]
        const text = typeof value === 'string' ? value.trim() : ''
        if (text) credentials[name] = text
        else if (!field.optional) return failed(`Nothing was sent: the person left ${field.title} empty.`)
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
              : masked(messageOf(refused ?? error), Object.values(credentials))
          // Once the platform took a request it may have charged for it, so what the trial was estimated at counts.
          return failed(
            `The trial of ${asked} failed: ${why}. Fix the definition with draft_provider and try the new draft.`,
            answered ? cost : undefined,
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

  const proposeProviderInstall = {
    name: 'propose_provider_install',
    title: PROPOSE_PROVIDER_TITLE,
    description:
      "Installs a draft whose trial worked as a provider plugin, once the person says yes to a question of the app's " +
      'own, which says what the plugin does and what it costs; the key from the trial is saved for it. With update, the ' +
      'draft repairs the plugin an agent wrote for the same id: the question lists what it changes, and the new version ' +
      'replaces the installed one.',
    effect: 'read',
    // It installs a plugin into the owner's app and saves a key for it, as installPlugin needs admin.
    admin: true,
    source: 'builtin',
    audience: ['builtin'],
    input: z.object({
      draft: handle('d'),
      name: z.string().trim().min(1).max(40).describe("The platform's name as people know it, such as Pix AI"),
      update: z.boolean().optional().describe('Repair the installed plugin of this id, which an agent wrote, with the draft'),
    }),
    async run(
      { draft: id, name: given, update = false }: ProposeArgs,
      ctx: Pick<ToolContext, 'signal' | 'client' | 'account'>,
    ): Promise<ToolResult> {
      // The agent words the name, and the question is the only gate, so no character of it may reorder or split a line.
      const name = plain(given, 40)
      if (!name) return failed("Give the platform's name in printable characters.")
      const draft = draftOf(id)
      const credentials = tried.get(draft)
      if (!credentials) return failed('Try the draft with trial_provider first: only a draft whose trial worked is installed.')
      const plugin = pluginOf(draft)
      const installed = plugins.generated(plugin)
      let changes: string[] | undefined
      if (update) {
        if (!installed) return failed(`No plugin ${plugin} that an agent wrote is installed; keep the id of the definition it repairs.`)
        const before: unknown = JSON.parse(await readFile(join(installed.dir, 'provider.json'), 'utf8'))
        changes = definitionChanges(before, draft.definition)
        if (!changes.length) return failed(`The draft is the definition ${plugin} has already; change what the errors point at.`)
      } else {
        const taken = plugins.taken()
        if (taken.plugins.includes(plugin))
          return failed(
            installed
              ? `A plugin ${plugin} is installed already. To repair it with this draft, call again with update: true.`
              : `A plugin ${plugin} is installed already. The person removes it in 设置 › 插件 before another is installed under its id.`,
          )
        if (taken.backends.includes(draft.definition.id))
          return failed(`A backend ${draft.definition.id} exists already; draft the provider again under another id.`)
      }
      const version = installed && changes ? bumped(installed.version) : '0.1.0'
      const { does, costs } = about(draft, name, createProvider(draft.definition))
      const answer = await ask(
        {
          title: changes ? `Agent 想把插件「${name}」更新到 ${version}` : `Agent 想安装平台插件「${name}」`,
          message: `${does}${costs}`,
          details: [
            { type: 'link', url: draft.docsUrl, label: '平台文档' },
            // Values from the docs page, which nobody vouches for.
            ...(changes ?? []).map((text) => ({ type: 'text' as const, text: plain(text, 300) })),
          ],
          accept: changes ? '更新' : '安装',
          // The plugin runs with the app's rights and spends the person's money, so no key press says yes.
          danger: true,
          origin: { kind: 'provider', label: 'Agent' },
          scope: 'admin',
          ...(ctx.client === undefined ? {} : { client: ctx.client }),
        },
        ctx.signal,
      )
      if (answer.action !== 'accept') return failed(`Nothing was installed: the person did not approve (${answer.action}).`)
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
