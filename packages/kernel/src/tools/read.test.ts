import type { Actor } from '@picreation/core'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { KeptRuns } from '../keptRuns'
import { Ledger } from '../ledger'
import { NodeTypes } from '../nodeTypes'
import { Grants } from '../permissions'
import { Project } from '../project'
import { Session, type SessionBackends } from '../session'
import type { BackendInfo, BackendModel } from '../shared/api'
import { FRAME } from '../shared/frame'
import { IMAGE, type ImageParams, type Recipe, type Result } from '../shared/image'
import type { ClientView } from '../shared/view'
import { SpendGate } from '../spend'
import { Views } from '../views'
import { Dispatcher } from './dispatcher'
import { registerReadTools } from './read'
import { ToolRegistry } from './registry'

const unused = () => {
  throw new Error('not used by these tests')
}
const backends: SessionBackends = {
  runner: () => ({ generate: unused, edit: unused, passes: unused }),
  check: unused,
  priced: () => false,
  checkEdit: unused,
  newRecipe: unused,
  provenance: () => undefined,
  embed: unused,
  pipeline: unused,
}

const recipe = (prompt: string, model: string, seed: number): Recipe => ({
  output: 'image',
  prompt,
  negative: '',
  model,
  tier: 'high',
  loras: [],
  sampler: 'euler',
  scheduler: 'normal',
  vae: '',
  shift: 5,
  steps: 4,
  cfg: 4.5,
  seed,
  width: 96,
  height: 64,
  count: 1,
  duration: 5,
  fps: 24,
  strength: 0.6,
  control: { adapter: '', kind: 'depth', strength: 1, start: 0, end: 1 },
  refs: [],
})

let n = 0
/** A result of `r`, made with seed `seed` on day `day` of November 2026; an imported one without `r`. */
const result = (r?: Recipe, seed = 0, day = 1, liked = false): Result => ({
  asset: `${(++n).toString(16).padStart(64, '0')}.png`,
  width: 96,
  height: 64,
  ...(r ? { made: { recipe: r, inputs: [], seed, at: Date.UTC(2026, 10, day) } } : {}),
  ...(liked ? { liked: true } : {}),
})

const picture = (name: string, r: Recipe | null, results: Result[] = []): ImageParams => ({
  name,
  recipe: r,
  results,
  current: 0,
  size: 200,
  steps: [],
  outputs: {},
})

const model = (id: string, backend: string, capabilities: string[]): BackendModel => ({
  id,
  name: id.toUpperCase(),
  tiers: ['high'],
  backend,
  capabilities,
})
const offers = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
const info: BackendInfo = {
  id: 'moss',
  name: 'MOSS',
  ready: true,
  capabilities: [],
  ...offers,
  settings: [],
  credentials: [],
  models: [model('moss-image-sft', 'moss', ['text-to-image', 'image-to-image']), model('nano', 'cloudy', ['text-to-image', 'inpaint'])],
  backends: [
    { id: 'moss', name: 'MOSS', plugin: 'moss', ready: true, offers },
    { id: 'cloudy', name: 'Cloudy', plugin: 'cloudy', ready: false, cloud: true, missing: 'API 密钥', offers },
  ],
}

let dir: string
let session: Session
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-read-'))
  let ids = 0
  session = new Session(
    await Project.open(dir, 'p', '0.1.0'),
    backends,
    { update: () => undefined, runs: () => undefined, llmSpent: () => undefined, error: (e) => expect.fail(String(e)) },
    () => `id${++ids}`,
    await KeptRuns.open(join(dir, 'runs.json'), (e) => expect.fail(String(e))),
    new Grants(),
    new NodeTypes([]),
    await Ledger.open(join(dir, 'agent', 'ledger.jsonl'), (e) => expect.fail(e)),
  )
})
afterEach(async () => {
  await session.close()
  await rm(dir, { recursive: true, force: true })
})

function add(type: string, x: number, y: number, params: unknown): string {
  const outcome = session.execute({ command: 'node.create', args: { type, position: { x, y }, params } })
  if (!outcome.ok) throw new Error(outcome.message)
  return (outcome.result as { id: string }).id
}

/** The read tools over the session, with the page `tab` looking at `view` when one is given. */
function tools(view?: ClientView) {
  const views = new Views({ present: () => true, emit: unused })
  if (view) views.report('tab', view)
  const registry = new ToolRegistry()
  registerReadTools(registry, {
    views,
    backends: () => info,
    budget: () => null,
    spend: new SpendGate({ session: () => session, budget: () => null, ask: unused }),
    thumbnailAt: unused,
  })
  const dispatcher = new Dispatcher({
    registry,
    session: () => session,
    grants: new Grants(),
    spend: { run: unused },
    ask: unused,
    error: unused,
  })
  const caller = { actor: 'agent:a' as Actor, turn: 't1', client: 'tab', signal: new AbortController().signal, progress: () => undefined }
  return async (name: string, args: unknown = {}) => {
    const out = await dispatcher.call(name, args, caller, { audience: 'builtin', tier: 'read' })
    if (out.isError) throw new Error(out.text)
    return out
  }
}

/** The names of the pictures listed one to a line, in order. */
const listed = (text: string) => text.split('\n').flatMap((line) => /^p\d+ 「(.*?)」/.exec(line)?.[1] ?? [])

const VIEW: ClientView = { viewport: { x: 0, y: 0, width: 1920, height: 1080, zoom: 1 }, selection: [], focused: true }

describe('canvas_view', () => {
  it('lists the pictures in view one by one and groups the rest by where they are, with counts', async () => {
    add(IMAGE, 100, 100, picture('近景', null))
    add(IMAGE, 1800, 1000, picture('角落', null))
    add(IMAGE, 5000, 0, picture('远方一', null))
    add(IMAGE, 5300, 100, picture('远方二', null))
    add(IMAGE, -3000, 0, picture('左边', null))
    const { text } = await tools(VIEW)('canvas_view')
    expect(listed(text)).toEqual(['近景', '角落'])
    expect(text).toContain('Out of view (3):')
    expect(text).toMatch(/^2 pictures in 5000,0 500×250, such as 「远方一」「远方二」$/m)
    expect(text).toMatch(/^1 picture in -3000,0 200×150, such as 「左边」$/m)
  })

  it('with no page, says there is no view and sums up the whole canvas', async () => {
    add(IMAGE, 0, 0, picture('一', null))
    add(IMAGE, 4000, 0, picture('二', null, [result(undefined, 0, 1, true)]))
    const { text } = await tools()('canvas_view', { image: true })
    expect(text).toContain('No page is showing the canvas, so there is no view')
    expect(text).toContain('2 pictures, 1 liked')
    expect(text).toContain('No image: no page is showing the canvas.')
    expect(listed(text)).toEqual([])
  })
})

describe('find_items', () => {
  async function fixture() {
    const lighthouse = recipe('雾中灯塔', 'moss-image-sft', 7)
    const cat = recipe('a Cat on a roof', 'flux-dev', 9)
    add(FRAME, -100, -100, { name: '近景组', w: 600, h: 600, collapsed: false })
    add(IMAGE, 0, 0, picture('灯塔', lighthouse, [result(lighthouse, 7, 20, true)]))
    add(IMAGE, 2000, 0, picture('猫', cat, [result(cat, 11, 10)]))
    add(IMAGE, 4000, 0, picture('海', null, [result()]))
    const call = tools(VIEW)
    // The model knows the frame by the handle canvas_view gave it.
    const frame = /^(f\d+) 「近景组」/m.exec((await call('canvas_view')).text)?.[1]
    return { call, frame }
  }

  it.each<[string, Record<string, unknown>, string[]]>([
    ['text in the prompt, in any case', { text: 'cat' }, ['猫']],
    ['text in the name', { text: '灯塔' }, ['灯塔']],
    ['part of the model id', { model: 'FLUX' }, ['猫']],
    ['the seed of the recipe', { seed: 7 }, ['灯塔']],
    ['the seed of a result', { seed: 11 }, ['猫']],
    ['liked', { liked: true }, ['灯塔']],
    ['not liked, newest first', { liked: false }, ['海', '猫']],
    ['the frame', { frame: 'FRAME' }, ['灯塔']],
    ['made after a date', { after: '2026-11-15' }, ['灯塔']],
    ['two filters at once', { text: 'a', liked: false }, ['猫']],
  ])('finds by %s', async (_, args, names) => {
    const { call, frame } = await fixture()
    const { text } = await call('find_items', args.frame ? { ...args, frame } : args)
    expect(listed(text)).toEqual(names)
  })

  it('pages its results, 20 to a page', async () => {
    for (let i = 0; i < 25; i++) add(IMAGE, i * 300, 0, picture(`图${i}`, null))
    const call = tools(VIEW)
    const first = await call('find_items')
    const second = await call('find_items', { page: 2 })
    expect([listed(first.text).length, listed(second.text).length]).toEqual([20, 5])
    expect(first.text).toContain('page: 2')
    expect(listed(second.text).at(-1)).toBe('图0')
  })
})

describe('inspect_item', () => {
  it('reads a picture in full, with its inputs by role and its picture made small', async () => {
    const asset = await session.project.putAsset(
      await sharp({ create: { width: 2000, height: 1000, channels: 3, background: '#808080' } })
        .png()
        .toBuffer(),
    )
    const r = recipe('雾中灯塔', 'moss-image-sft', 7)
    const source = add(IMAGE, 0, 0, picture('参考', null, [{ asset, width: 2000, height: 1000 }]))
    const target = add(IMAGE, 400, 0, picture('灯塔', r, [{ ...result(r, 7, 20), liked: true }]))
    session.execute({ command: 'edge.connect', args: { from: { node: source, port: 'image' }, to: { node: target, port: 'reference' } } })
    const call = tools(VIEW)
    const view = (await call('canvas_view')).text
    const [, sourceHandle, targetHandle] = /^(p\d+) 「参考」[^]*^(p\d+) 「灯塔」/m.exec(view) ?? []
    const { text } = await call('inspect_item', { item: targetHandle })
    expect(text).toContain('"prompt":"雾中灯塔"')
    expect(text).toContain(`Inputs: reference from ${sourceHandle}.`)
    expect(text).toMatch(/^#1 · 96×64 · seed 7 · made 2026-11-20T00:00Z · liked$/m)
    const shown = await call('inspect_item', { item: sourceHandle, images: true })
    const meta = await sharp(Buffer.from(shown.images?.[0]?.data ?? '', 'base64')).metadata()
    expect([shown.images?.[0]?.asset, meta.format, meta.width, meta.height]).toEqual([asset, 'webp', 1024, 512])
  })
})

describe('find_models', () => {
  it.each<[string, Record<string, unknown>, string[]]>([
    ['every model', {}, ['moss-image-sft', 'nano']],
    ['part of the name', { text: 'Nan' }, ['nano']],
    ['a capability', { capability: 'inpaint' }, ['nano']],
    ['ready ones', { ready: true }, ['moss-image-sft']],
    ['ones that cannot run yet', { ready: false }, ['nano']],
  ])('finds %s', async (_, args, ids) => {
    const { text } = await tools()('find_models', args)
    expect(text.split('\n').flatMap((line) => /^(\S+) 「/.exec(line)?.[1] ?? [])).toEqual(ids)
  })
})
