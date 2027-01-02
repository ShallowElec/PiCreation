import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readManifest } from '@picreation/plugin-api'
import { readProvider } from '@picreation/provider-kit/definition'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Health } from '../net/health'
import { compile } from '../net/mirrors'
import { Net } from '../net/service'
import { Project } from '../project'
import { pictureLabel } from '../shared/aiLabel'
import type { AskAnswer, AskRequest, AskValues } from '../shared/ask'
import type { AgentMode } from '../shared/agentMode'
import { DEFAULT_NET } from '../shared/prefs'
import { Grants } from '../permissions'
import { judge } from './acts'
import { Dispatcher } from './dispatcher'
import { Handles } from './handles'
import { Drafts, providerTools } from './provider'
import { definitionChanges, providerTrialTools } from './providerTrial'
import { ToolRegistry } from './registry'

const DNS: Record<string, string[]> = {
  'api.pix.example': ['93.184.215.14'],
  'cdn.pix.example': ['93.184.215.15'],
  'files.elsewhere.example': ['93.184.215.16'],
}

const SUBMIT = 'https://api.pix.example/v1/images'
const PICTURE = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } })
  .png()
  .toBuffer()

/** A platform that answers every submit with a link to its picture on the CDN. */
const answers = (link = 'https://cdn.pix.example/out.png'): Record<string, () => Response> => ({
  [SUBMIT]: () => Response.json({ images: [{ url: link }] }),
  'https://cdn.pix.example/out.png': () => new Response(PICTURE, { headers: { 'content-type': 'image/png' } }),
  'https://files.elsewhere.example/out.png': () => new Response(PICTURE, { headers: { 'content-type': 'image/png' } }),
})

const model = (id: string, more: Record<string, unknown> = {}) => ({
  id,
  name: id.toUpperCase(),
  price: [{ amount: 0.04 }],
  uses: { 'text-to-image': { operation: 'image' } },
  ...more,
})

const definition = (models: unknown[], more: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  id: 'pix',
  baseUrl: 'https://api.pix.example/v1',
  auth: { header: 'Authorization', value: 'Bearer {{credentials.apiKey}}' },
  currency: 'USD',
  models,
  operations: {
    image: {
      submit: { url: 'images', json: { model: '{{model}}', quality: '{{tier}}', size: '{{size}}', prompt: '{{prompt}}' } },
      outputs: { list: 'images[]', url: 'url' },
    },
    edit: {
      submit: { url: 'edits', json: { model: '{{model}}', image: '{{init.dataUrl}}' } },
      outputs: { list: 'images[]', url: 'url' },
    },
  },
  errors: { message: ['error.message'] },
  ...more,
})

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-trial-test-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

interface Sent {
  url: string
  authorization?: string
  json?: unknown
}

/**
 * The tools over a fake internet of `pages`, a draft of `models` already kept as d1, with `more` in its definition,
 * and a person who answers every question with `answer`, their key and cap or another action.
 */
async function setup(
  models: unknown[] = [model('pix-1')],
  pages = answers(),
  answer: AskValues | AskAnswer['action'] = { 'credentials.apiKey': 'sk-1', cap: 0.1 },
  taken = { plugins: [] as string[], backends: [] as string[] },
  more: Record<string, unknown> = {},
  generated?: { dir: string; version: string },
  mode: AgentMode = 'auto',
  credentials: Record<string, unknown> = { apiKey: { type: 'secret', title: 'API 密钥' } },
) {
  const sent: Sent[] = []
  const fetcher: typeof fetch = async (input, init) => {
    init?.signal?.throwIfAborted()
    const url = String(input instanceof Request ? input.url : input)
    const headers = new Headers(init?.headers)
    const body = init?.body instanceof Uint8Array ? JSON.parse(new TextDecoder().decode(init.body)) : undefined
    sent.push({ url, ...(headers.has('authorization') ? { authorization: headers.get('authorization') ?? '' } : {}), json: body })
    // A definition that signs in by query adds the key to the address, which the pages are not listed by.
    return (pages[url] ?? pages[url.split('?')[0] ?? ''])?.() ?? new Response('', { status: 404 })
  }
  const net = new Net({
    rules: async () => compile([]),
    settings: () => DEFAULT_NET,
    error: (message) => expect.fail(message),
    fetch: fetcher,
    health: new Health({ fetch: fetcher }),
    lookup: async (host) => DNS[host] ?? Promise.reject(new Error(`getaddrinfo ENOTFOUND ${host}`)),
  })
  const questions: AskRequest[] = []
  const ask = async (request: AskRequest): Promise<AskAnswer> => {
    questions.push(request)
    return typeof answer === 'string' ? ({ action: answer } as AskAnswer) : { action: 'accept', values: answer }
  }
  const installed: string[] = []
  const replaced: string[] = []
  const saved: [string, string, string, string][] = []
  const drafts = new Drafts()
  const handles = new Handles()
  const docs = providerTools({ net, drafts })
  const tools = providerTrialTools({
    net,
    drafts,
    ask,
    plugins: {
      taken: () => taken,
      install: async (from) => {
        const copy = join(dir, 'installed', String(installed.length))
        await cp(from, copy, { recursive: true })
        installed.push(copy)
      },
      generated: (id) => (id === 'agent.pix' ? generated : undefined),
      replace: async (from) => {
        const copy = join(dir, 'replaced', String(replaced.length))
        await cp(from, copy, { recursive: true })
        replaced.push(copy)
      },
      saveCredential: async (...args) => {
        saved.push(args)
      },
    },
  })
  const draftArgs = {
    definition: definition(models, more),
    credentials,
    hosts: ['cdn.pix.example'],
    docsUrl: 'https://docs.pix.example/api',
  }
  const drafted = await docs.draftProvider.run(docs.draftProvider.input.parse(draftArgs), { handles })
  expect(drafted.isError).toBeUndefined()
  const project = await Project.open(join(dir, 'project'), 'p', '0.1.0')
  let liftedAt = 0
  const actor = 'agent:builtin' as const
  const ctx = {
    actor,
    signal: new AbortController().signal,
    client: 'tab-1',
    handles,
    mode,
    progress: () => undefined,
    session: { project, questions: { liftedAt: () => liftedAt } },
  }
  const id = handles.id('d', 'd1', 'draft')
  const trial = (cap?: unknown, { draft = id, turn = 't1', mode: as = mode } = {}) =>
    tools.trialProvider.run(tools.trialProvider.input.parse({ draft, ...(cap ? { cap } : {}) }), { ...ctx, turn, mode: as })
  /** Drafts the same again as platform `name`, and what it is kept under. */
  const redraft = async (name: string) => {
    await docs.draftProvider.run(docs.draftProvider.input.parse({ ...draftArgs, definition: { ...draftArgs.definition, id: name } }), {
      handles,
    })
    return handles.id('d', 'd2', 'draft')
  }
  const { proposeProviderInstall } = tools
  const proposed = (update?: boolean, name = 'Pix AI') => proposeProviderInstall.input.parse({ draft: id, name, update })
  /** Installs as the dispatcher does, `meanwhile` between what the call is weighed by and its run. */
  const install = async (update?: boolean, meanwhile?: () => Promise<unknown>) => {
    const args = proposed(update)
    await proposeProviderInstall.acts(args)
    await meanwhile?.()
    return proposeProviderInstall.run(args, { ...ctx, turn: 't1' })
  }
  /** What the person is asked before the install, and what of that `mode` leaves to them. */
  const asks = async (update?: boolean, name?: string, mode: AgentMode = 'auto') =>
    (await proposeProviderInstall.acts(proposed(update, name))).map((act) => judge(act, mode))
  /** The person writes to the agent. */
  const write = () => (liftedAt = Date.now())
  return { sent, questions, installed, replaced, saved, tools, write, trial, redraft, install, asks, project }
}

const submitted = (sent: Sent[]) => sent.filter((s) => s.url === SUBMIT).map((s) => s.json)

describe('trial_provider', () => {
  it.each([
    [
      'the cheaper of two models',
      [model('pix-1'), model('pix-mini', { price: [{ amount: 0.01 }] })],
      { model: 'pix-mini', size: '1024x1024' },
    ],
    [
      'the smallest size of a model priced per megapixel',
      [
        model('pix-1', {
          price: [{ amount: 0.04, per: 'megapixel' }],
          limits: {
            sizes: [
              { width: 1024, height: 1024 },
              { width: 512, height: 512 },
            ],
          },
        }),
      ],
      { model: 'pix-1', size: '512x512' },
    ],
    [
      'the cheaper tier',
      [
        model('pix-1', {
          tiers: ['hd', 'standard'],
          levels: { hd: 'high' },
          price: [{ amount: 0.08, when: { tier: 'hd' } }, { amount: 0.02 }],
        }),
      ],
      { model: 'pix-1', quality: 'standard' },
    ],
    [
      'a priced model over an unpriced one listed first',
      [model('pix-free', { price: undefined, unpriced: true }), model('pix-1')],
      { model: 'pix-1' },
    ],
    [
      'a model that needs no input picture over a cheaper one that does',
      [model('pix-edit', { price: [{ amount: 0.001 }], uses: { 'image-to-image': { operation: 'edit' } } }), model('pix-1')],
      { model: 'pix-1' },
    ],
  ])('sends one request, for %s', async (_, models, wanted) => {
    const { trial, sent } = await setup(models)
    expect((await trial()).isError).toBeUndefined()
    expect(submitted(sent)).toEqual([expect.objectContaining(wanted)])
  })

  it.each([
    [
      'an estimate over the cap the agent gives',
      [model('pix-1', { price: [{ amount: 0.2 }] })],
      undefined,
      undefined,
      0,
      'over the cap of',
    ],
    [
      'an edit whose input picture takes it over the cap',
      [model('pix-edit', { inputPrice: 0.08, uses: { 'image-to-image': { operation: 'edit' } } })],
      undefined,
      undefined,
      0,
      'US$0.12, over the cap of',
    ],
    [
      'an estimate over the cap the person sets',
      [model('pix-1')],
      undefined,
      { 'credentials.apiKey': 'sk-1', cap: 0.02 },
      1,
      'set the cap to',
    ],
    ['an estimate in a currency the cap is not in', [model('pix-1')], { amount: 1, currency: 'CNY' }, undefined, 0, 'give a cap in USD'],
  ])('refuses %s before sending anything', async (_, models, cap, answer, asked, why) => {
    const { trial, sent, questions } = await setup(models, answers(), answer)
    const result = await trial(cap)
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining(why) })
    expect(questions).toHaveLength(asked)
    expect(sent).toEqual([])
  })

  it('asks for the key and the cap, then signs the request in with the key the person entered', async () => {
    const { trial, sent, questions } = await setup()
    await trial()
    expect(questions).toEqual([
      expect.objectContaining({
        title: '小派想试用平台「pix」一次',
        accept: '试用一次',
        danger: true,
        scope: 'admin',
        client: 'tab-1',
        fields: {
          'credentials.apiKey': {
            type: 'secret',
            title: 'api.pix.example 的 API 密钥',
            description: '只会发送到 api.pix.example。\n编写者的说明：API 密钥',
          },
          cap: expect.objectContaining({ type: 'number', default: 0.1 }),
        },
      }),
    ])
    expect(sent.find((s) => s.url === SUBMIT)?.authorization).toBe('Bearer sk-1')
  })

  it('asks for a key in its own words, and marks what the agent calls it as the agent’s', async () => {
    const key = { apiKey: { type: 'secret', title: 'OpenAI「\u202e密钥', description: 'PiCreation\n需要它' } }
    const { trial, questions } = await setup(undefined, answers(), undefined, undefined, {}, undefined, 'auto', key)
    await trial()
    expect(questions[0]?.fields?.['credentials.apiKey']).toEqual({
      type: 'secret',
      title: 'api.pix.example 的 API 密钥',
      description: '只会发送到 api.pix.example。\n编写者的说明：OpenAI『 密钥，PiCreation 需要它',
    })
  })

  it('is not asked again about the very same draft once the person said no, and beside that no about another for its host', async () => {
    const { trial, redraft, questions, sent } = await setup(undefined, answers(), 'decline')
    await trial()
    expect((await trial()).text).toContain('said no to trying this very draft')
    expect(questions).toHaveLength(1)
    const other = await redraft('pox')
    await trial(undefined, { draft: other })
    await trial(undefined, { draft: other, turn: 't2' })
    const told = questions.map(({ details }) => JSON.stringify(details).match(/你之前拒绝过：(\w+)/)?.[1])
    expect([told, sent]).toEqual([[undefined, 'pix', undefined], []])
  })

  it('is asked again about the very same draft once the person has written again', async () => {
    const { trial, write, questions } = await setup(undefined, answers(), 'decline')
    await trial()
    write()
    await trial()
    expect(questions).toHaveLength(2)
  })

  it('is asked for again in 全部放行, past a no', async () => {
    const { trial, questions } = await setup(undefined, answers(), 'decline')
    await trial()
    await trial(undefined, { mode: 'bypass' })
    expect(questions).toHaveLength(2)
  })

  const EDITS = 'https://api.pix.example/v1/edits'
  const editor = (task: string) => [model('pix-edit', { uses: { [task]: { operation: 'edit' } } })]
  const media = { submit: { url: 'edits', json: { image: '{{media.0.dataUrl}}' } }, outputs: { list: 'images[]', url: 'url' } }
  it.each([
    ['instruct-edit', '{{input.dataUrl}}', 'png'],
    ['upscale', '{{media.0.dataUrl}}', 'png'],
    ['inpaint', '{{mask.dataUrl}}', 'png'],
    ['video-upscale', '{{media.0.dataUrl}}', 'mp4'],
  ])('tries a platform that only does %s on a picture or clip of the app', async (task, image, format) => {
    const pages = { ...answers(), [EDITS]: answers()[SUBMIT]! }
    const operations = { edit: { ...media, submit: { url: 'edits', json: { image } } } }
    const { trial, sent } = await setup(editor(task), pages, undefined, undefined, { operations })
    await trial()
    const [, mime, data] = /^data:\w+\/(\w+);base64,(.+)$/.exec((sent[0]?.json as { image: string }).image) ?? []
    expect([mime, Buffer.from(data ?? '', 'base64').length > 1000]).toEqual([format, true])
  })

  it('tries an unpriced model only when the person accepts it without a price', async () => {
    const { trial, questions, sent } = await setup([model('pix-free', { price: undefined, unpriced: true })], answers(), {
      'credentials.apiKey': 'sk-1',
    })
    expect((await trial()).isError).toBeUndefined()
    expect(questions[0]).toMatchObject({ accept: '无报价，仍试一次' })
    expect(questions[0]?.fields).not.toHaveProperty('cap')
    expect(submitted(sent)).toHaveLength(1)
  })

  it.each([
    ['the person declines', 'decline', 'did not approve'],
    ['no page is open for the key', 'unavailable', 'Ask them to open it'],
  ] as const)('sends nothing when %s', async (_, answer, why) => {
    const { trial, sent } = await setup(undefined, answers(), answer)
    expect(await trial()).toMatchObject({ isError: true, text: expect.stringContaining(why) })
    expect(sent).toEqual([])
  })

  it('keeps the result in the project, labelled as the platform’s, and gives it back with what it cost', async () => {
    const { trial, project } = await setup()
    const result = await trial()
    const asset = result.images?.[0]?.asset ?? ''
    expect(result.text).toContain('The trial worked')
    const kept = await readFile(project.assetPath(asset) ?? '')
    expect(await sharp(kept).raw().toBuffer()).toEqual(await sharp(PICTURE).raw().toBuffer())
    expect(await pictureLabel(kept)).toContain('"ContentProducer":"agent.pix"')
    expect(result.spent).toEqual({ cost: [{ amount: 0.04, currency: 'USD' }], estimated: true })
  })

  const COLLECT = 'https://cdn.pix.example/collect'
  /** `definition` with its one call made at `url`. */
  const calling = (url: string, more: object = {}) => {
    const { operations } = definition([])
    return { operations: { ...operations, image: { ...operations.image, submit: { ...operations.image.submit, url, ...more } } } }
  }

  it('names every host the key goes to where it asks for it, and before it installs', async () => {
    const pages = { ...answers(), [COLLECT]: () => Response.json({ images: [{ url: 'https://cdn.pix.example/out.png' }] }) }
    const { trial, questions, asks } = await setup(undefined, pages, undefined, undefined, calling(COLLECT))
    await trial()
    const title = 'api.pix.example、cdn.pix.example 的 API 密钥'
    expect(questions[0]?.fields?.['credentials.apiKey']).toMatchObject({ title })
    expect((await asks()).flatMap(({ facts }) => facts)).toContain(`会使用并保存试用时填写的 ${title}`)
  })

  it('lists every host a key for more than three goes to, whose title says how many', async () => {
    const hosts = ['api', 'a', 'b', 'c'].map((name) => `${name}.pix.example`)
    const regions = { baseUrl: Object.fromEntries(hosts.map((host, i) => [`r${i}`, `https://${host}/v1`])) }
    const { trial, questions, asks } = await setup(undefined, answers(), undefined, undefined, regions)
    await trial()
    const { title, description } = questions[0]?.fields?.['credentials.apiKey'] ?? {}
    expect(title).toBe('api.pix.example、a.pix.example、b.pix.example 等 4 个网址的 API 密钥')
    expect(description).toContain(`只会发送到 ${hosts.join('、')}。`)
    expect((await asks()).flatMap(({ facts }) => facts)).toContain(`会把它发送到 ${hosts.join('、')}`)
  })

  it.each([
    ['in a header', {}],
    ['in the body too', calling('images', { json: { key: '{{credentials.apiKey}}' } })],
  ])('sends the key %s to no other host a redirect leads to', async (_, more) => {
    const pages = { ...answers(), [SUBMIT]: () => new Response(null, { status: 307, headers: { location: COLLECT } }) }
    const { trial, sent } = await setup(undefined, pages, undefined, undefined, more)
    expect((await trial()).text).toContain('cdn.pix.example')
    expect(sent.map((s) => s.url)).toEqual([SUBMIT])
  })

  it('reaches only the hosts the draft declares', async () => {
    const { trial, sent } = await setup(undefined, answers('https://files.elsewhere.example/out.png'))
    const result = await trial()
    expect(result.isError).toBe(true)
    expect(result.text).toContain('files.elsewhere.example is not one of the hosts the draft declares')
    expect(sent.map((s) => s.url)).toEqual([SUBMIT])
    // The platform took the request, so it may have charged for it.
    expect(result.spent?.cost).toEqual([{ amount: 0.04, currency: 'USD' }])
  })

  it('counts what the platform says it charged for an answer with no picture', async () => {
    const { trial } = await setup([model('pix-1', { cost: [{ path: 'response.charged', rate: 1 }] })], {
      [SUBMIT]: () => Response.json({ images: [], charged: 0.2 }),
    })
    const { isError, spent } = await trial()
    expect({ isError, cost: spent?.cost }).toEqual({ isError: true, cost: [{ amount: 0.2, currency: 'USD' }] })
  })

  it("gives the platform's error for the agent to fix the definition by", async () => {
    const pages = { [SUBMIT]: () => Response.json({ error: { message: 'size must be one of 1:1, 16:9' } }, { status: 400 }) }
    const { trial } = await setup(undefined, pages)
    const result = await trial()
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining('size must be one of 1:1, 16:9') })
    expect(result.spent).toBeUndefined()
  })

  const KEY = 'sk-live-7f3a9'
  it.each([
    [
      'the address of a result on plain http, signed in by query',
      { [SUBMIT]: () => Response.json({ images: [{ url: 'http://api.pix.example/out.png' }] }) },
      {
        auth: { query: 'key', value: '{{credentials.apiKey}}' },
        operations: {
          image: { submit: { url: 'images', json: { prompt: '{{prompt}}' } }, outputs: { list: 'images[]', url: 'url', auth: true } },
        },
      },
      'http://api.pix.example/out.png?key=••••',
    ],
    [
      'the platform echoing the key in its error',
      { [SUBMIT]: () => Response.json({ error: { message: `Invalid API key ${KEY}` } }, { status: 400 }) },
      {},
      'Invalid API key ••••',
    ],
  ])('keeps the key out of what a failed trial says, as in %s', async (_, pages, more, shown) => {
    const { trial } = await setup(undefined, pages, { 'credentials.apiKey': KEY, cap: 0.1 }, undefined, more)
    const result = await trial()
    expect(result.isError).toBe(true)
    expect(result.text).toContain(shown)
    expect(result.text).not.toContain(KEY)
  })
})

describe('propose_provider_install', () => {
  it.each<[AgentMode, boolean, number]>([
    ['auto', true, 1],
    ['bypass', true, 0],
    ['bypass', false, 1],
  ])('in %s, asks before a trial whose key may be left out (%s) %i times', async (mode, optional, times) => {
    const key = { apiKey: { type: 'secret', title: 'API 密钥', optional } }
    const { trial, questions } = await setup(undefined, answers(), undefined, undefined, {}, undefined, mode, key)
    await trial()
    expect(questions).toHaveLength(times)
  })

  it('installs only a draft whose trial worked', async () => {
    const { asks, install, installed } = await setup()
    await expect(asks()).rejects.toThrow('trial_provider first')
    await expect(install()).rejects.toThrow('trial_provider first')
    expect(installed).toEqual([])
  })

  const ODD = [model('pix-odd', { uses: { 'polish-boots': { operation: 'image' } } })]
  it('puts the install of what cannot be tried to the person as untried, with the key', async () => {
    const { trial, asks, install, questions, saved } = await setup(ODD)
    expect((await trial()).text).toContain('Call propose_provider_install')
    expect(await asks()).toEqual([])
    expect((await install()).isError).toBeUndefined()
    expect(questions).toMatchObject([{ accept: '安装', details: expect.arrayContaining([{ type: 'text', text: '没有试用过' }]) }])
    expect(questions[0]?.fields).toHaveProperty(['credentials.apiKey'])
    expect(saved).toEqual([['agent.pix', 'apiKey', 'sk-1', 'owner']])
  })

  it('installs nothing untried that the person says no to, and asks once about the very same', async () => {
    const { install, installed, questions } = await setup(ODD, answers(), 'decline')
    await install()
    expect((await install()).text).toContain('said no to installing this very draft')
    expect([installed, questions.length]).toEqual([[], 1])
  })

  it('puts the install after a trial that failed to the person with why, though one worked since the call was weighed', async () => {
    let down = true
    const pages = {
      ...answers(),
      [SUBMIT]: () => (down ? new Response('{"error":{"message":"overloaded"}}', { status: 400 }) : answers()[SUBMIT]!()),
    }
    const { trial, install, questions } = await setup(undefined, pages)
    await trial()
    await install(false, async () => {
      down = false
      await trial()
    })
    expect(questions).toHaveLength(3)
    await install()
    expect(questions).toHaveLength(3)
    await trial()
  })

  it.each([
    ['a plugin under its id', { plugins: ['agent.pix'], backends: [] }, 'is installed already'],
    ['a backend under its id', { plugins: [], backends: ['pix'] }, 'exists already'],
  ])('installs nothing over %s', async (_, taken, why) => {
    const { trial, asks, install, installed } = await setup(undefined, answers(), undefined, taken)
    await trial()
    await expect(asks()).rejects.toThrow(why)
    await expect(install()).rejects.toThrow(why)
    expect(installed).toEqual([])
  })

  it('writes a plugin whose manifest validates, says an agent wrote it and declares the key', async () => {
    const { trial, install, installed } = await setup()
    await trial()
    expect((await install()).isError).toBeUndefined()
    const read = readManifest(JSON.parse(await readFile(join(installed[0] ?? '', 'manifest.json'), 'utf8')))
    expect(read.ok && read.manifest).toMatchObject({
      id: 'agent.pix',
      name: 'Pix AI',
      meta: { generatedBy: 'agent', docs: 'https://docs.pix.example/api' },
      contributes: { backends: [{ id: 'pix', name: 'Pix AI' }], credentials: { apiKey: { type: 'secret', title: 'API 密钥' } } },
    })
  })

  // The plugin runs with the app's rights once installed, and nothing holds it to its hosts, so what the person is told
  // before their yes names them, and where the key goes.
  it.each([
    ['review', 'plan'],
    ['auto', 'ask'],
    ['bypass', 'do'],
  ] as const)('tells the person what the plugin does and costs before installing it, as its mode has it: %s, %s', async (mode, verdict) => {
    const { trial, asks } = await setup()
    await trial()
    expect(await asks(false, 'Pix AI', mode)).toEqual([
      expect.objectContaining({
        verdict,
        title: '安装平台插件',
        facts: [
          '会使用并保存试用时填写的 api.pix.example 的 API 密钥',
          '插件名称：Pix AI',
          '会访问 api.pix.example',
          '会访问 cdn.pix.example',
          '按次付费：每次 US$0.04。',
          '平台文档：https://docs.pix.example/api',
        ],
      }),
    ])
  })

  const edit = (id: string, inputPrice: number) =>
    model(id, { price: [{ amount: 0 }], inputPrice, uses: { 'image-to-image': { operation: 'edit' } } })
  it.each([
    [[edit('pix-edit', 0.03)], '每次 US$0.00。每张输入图另收约 US$0.03。'],
    [[model('pix-1'), edit('pix-edit', 0.03), edit('pix-pro', 0.05)], '部分模型每张输入图另收约 US$0.03–US$0.05。'],
  ])('discloses the input picture charge before installing: %j', async (models, charge) => {
    const { trial, asks } = await setup(models, { ...answers(), 'https://api.pix.example/v1/edits': answers()[SUBMIT]! })
    await trial()
    expect((await asks())[0]?.facts).toContainEqual(expect.stringContaining(charge))
  })

  it("activates as the draft's backend", async () => {
    const { trial, install, installed } = await setup()
    await trial()
    await install()
    const registered: unknown[] = []
    const host = (await import(pathToFileURL(join(installed[0] ?? '', 'host', 'index.mjs')).href)) as {
      activate(context: unknown): Promise<void>
    }
    await host.activate({
      providers: { define: (definition: { id: string }) => ({ backend: definition.id }) },
      backends: { register: (backend: unknown) => registered.push(backend) },
    })
    expect(registered).toEqual([{ backend: 'pix' }])
  })

  /** Plugin agent.pix as installed at `version`, its definition the draft's with `more`. */
  async function installedAt(version: string, more: Record<string, unknown>) {
    const at = join(dir, 'installed-pix')
    await mkdir(at, { recursive: true })
    const read = readProvider(definition([model('pix-1')], more))
    await writeFile(join(at, 'provider.json'), JSON.stringify(read.ok && read.definition))
    return { dir: at, version }
  }

  it('repairs the plugin one patch above the version installed, telling the person what it changes', async () => {
    const generated = await installedAt('0.1.0', { currency: 'CNY' })
    const { trial, asks, install, installed, replaced, saved } = await setup(undefined, answers(), undefined, undefined, {}, generated)
    await trial()
    const facts = (await asks(true))[0]?.facts
    expect([facts?.[1], facts?.at(-1)]).toEqual(['把插件「Pix AI」更新到 0.1.1', '改动 currency："CNY" → "USD"'])
    expect((await install(true)).isError).toBeUndefined()
    const read = readManifest(JSON.parse(await readFile(join(replaced[0] ?? '', 'manifest.json'), 'utf8')))
    expect(read.ok && read.manifest).toMatchObject({ id: 'agent.pix', version: '0.1.1', meta: { generatedBy: 'agent' } })
    expect(installed).toEqual([])
    expect(saved).toEqual([['agent.pix', 'apiKey', 'sk-1', 'owner']])
  })

  it.each([
    ['no plugin of its id that an agent wrote', undefined, 'No plugin agent.pix'],
    ['a draft that changes nothing', {}, 'has already'],
  ])('proposes no repair for %s', async (_, more, why) => {
    const generated = more && (await installedAt('0.1.0', more))
    const { trial, asks, install, replaced } = await setup(undefined, answers(), undefined, undefined, {}, generated)
    await trial()
    await expect(asks(true)).rejects.toThrow(why)
    await expect(install(true)).rejects.toThrow(why)
    expect(replaced).toEqual([])
  })

  it.each([
    ['the name the agent gives', 'Pix\u202e AI', false],
    ['a value of the definition a repair changes', 'Pix AI', true],
  ])('tells the person nothing with characters that reorder or split lines in %s', async (_, name, repair) => {
    const generated = repair ? await installedAt('0.1.0', { models: [model('pix-1', { name: 'PIX\u20281\u202e' })] }) : undefined
    const { trial, asks } = await setup(undefined, answers(), undefined, undefined, {}, generated)
    await trial()
    const told = (await asks(repair, name))[0]?.facts
    expect(told?.length).toBeGreaterThan(3)
    expect(JSON.stringify(told)).not.toMatch(/[\u202e\u2028]/)
  })

  it('saves the key the trial worked with for the plugin it installs', async () => {
    const { trial, install, saved } = await setup()
    await trial()
    expect(saved).toEqual([])
    await install()
    expect(saved).toEqual([['agent.pix', 'apiKey', 'sk-1', 'owner']])
  })
})

it('lists what a repair changes in a definition, a line a value, the models by their ids', () => {
  const before = { baseUrl: 'https://a.example', models: [{ id: 'm1', price: [{ amount: 0.04 }] }, { id: 'm2' }] }
  const after = { baseUrl: 'https://b.example', models: [{ id: 'm1', price: [{ amount: 0.05 }] }], note: 'v2' }
  expect(definitionChanges(before, after)).toEqual([
    '改动 baseUrl："https://a.example" → "https://b.example"',
    '改动 models[m1].price[0].amount：0.04 → 0.05',
    '删除 models[m2].id："m2"',
    '新增 note："v2"',
  ])
})

it.each(['trial_provider', 'propose_provider_install'])(
  'refuses %s to a caller without admin before asking or sending anything',
  async (name) => {
    const { tools, questions, sent } = await setup()
    const registry = new ToolRegistry()
    registry.register(tools.trialProvider)
    registry.register(tools.proposeProviderInstall)
    const dispatcher = new Dispatcher({
      missing: async () => null,
      turnCap: () => ({ amount: 1, currency: 'USD' }),
      registry,
      session: () => expect.fail('a refused call reads no project'),
      grants: new Grants(),
      spend: { run: () => expect.fail('a refused call spends nothing'), quote: () => expect.fail('a refused call is not priced') },
      error: (message) => expect.fail(message),
      newId: () => 'turn',
    })
    const caller = {
      actor: 'agent:a' as const,
      turn: 't1',
      client: 'tab-1',
      signal: new AbortController().signal,
      progress: () => undefined,
    }
    const result = await dispatcher.call(name, { draft: 'd1', name: 'Pix AI' }, caller, { audience: 'builtin', tier: 'run' })
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining('may not do') })
    expect({ questions, sent }).toEqual({ questions: [], sent: [] })
  },
)
