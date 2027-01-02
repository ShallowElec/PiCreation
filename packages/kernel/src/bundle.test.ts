import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ModelEntry } from '@picreation/plugin-api'
import { encodePng } from '@picreation/provider-kit/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OWNER } from './auth'
import { Backends, type BackendCalls } from './backend'
import { hasModel, neededModels, saveBundle, type BundleManifest } from './bundle'
import { triangle } from './fakeMesh'
import { FORMAT } from './formats'
import { serve } from './http'
import { KeptRuns } from './keptRuns'
import { createKernel, type Kernel } from './kernel'
import { RequestFolders } from './requestFolders'
import { SOURCE_BYTES } from './shared/calls/assets'
import type { BackendInfo, ImportReport } from './shared/api'
import { ROLES, type Principal } from './shared/auth'
import { defaultRecipe, IMAGE, nodeRect, readImage, type ImageParams, type Recipe } from './shared/image'
import { intersects, pictureFootprint } from './shared/layout'
import { readiness } from './shared/readiness'
import { newScene } from './shared/scene3d'
import type { StoryDraft } from './shared/story'
import { emptyEpisode, filmEdit, readFilm } from './shared/film'
import { emptyCut } from './shared/timeline'
import { ZipWriter } from './zip'

const TOKEN = 'test-token'
const busyChanged = vi.fn()
let dir = ''
let kernel: Kernel
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-bundle-'))
  kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    version: '1.2.3',
    fakeBackend: true,
    token: TOKEN,
    busyChanged,
  })
})
afterEach(async () => {
  await kernel.close()
  await rm(dir, { recursive: true, force: true })
})

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const png = (shade: number) => encodePng(Uint8Array.of(shade, 0, 0, 255), 1, 1)
const recipe = (prompt: string): Recipe => ({
  ...defaultRecipe(
    { model: 'moss-image', tier: 'high', width: 128, height: 96, count: 1 },
    { models: [], samplers: [], schedulers: [], capabilities: [], controls: [] },
  ),
  prompt,
  seed: 7,
})

function model(width: number) {
  const data = triangle(width)
  return { id: `${sha(data)}.glb`, data }
}

const preview = { kind: 'image' as const, width: 768, height: 768, asset: `${sha(png(1))}.png` }
const sceneRecipe = (mesh: string): Recipe => ({
  ...recipe(''),
  creation: { studio: { spec: newScene(), media: [{ ...preview, mesh }] } },
})

const story = {
  title: '潮汐来信',
  script: '林遥按下播放键。',
  shots: [
    {
      id: 'shot-2',
      number: '2',
      action: '渡轮亮灯',
      people: '林遥',
      scene: '防波堤',
      sound: '船笛',
      duration: '',
      references: '',
      source: '远处，渡轮的灯亮了。',
      imageIds: ['picture'],
    },
    {
      id: 'shot-1',
      number: '1',
      action: '按下播放键',
      people: '林遥',
      scene: '防波堤',
      sound: '咔哒',
      duration: '',
      references: '',
      source: '林遥按下播放键。',
      imageIds: [],
    },
  ],
} satisfies StoryDraft

async function picture(params: Pick<ImageParams, 'results'> & Partial<ImageParams>, x = 0): Promise<string> {
  const all: ImageParams = { name: '图', recipe: recipe('灯塔'), current: 0, size: 200, steps: [], outputs: {}, ...params }
  const outcome = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x, y: 0 }, params: all } })
  if (!outcome.ok) throw new Error(outcome.message)
  return (outcome.result as { id: string }).id
}

const projects = () => join(dir, 'projects')
/** Another kernel's projects: `kernel` holds the lock of the project it has open in `projects()`. */
const appProjects = () => join(dir, 'app-projects')
const openDir = async () => (await kernel.session()).project.dir
const savedDocument = async (project: string) =>
  (JSON.parse(await readFile(join(project, 'project.json'), 'utf8')) as { document: unknown }).document

/** Exports the open project into a folder of its own and returns the bundle's path. */
async function exported(): Promise<string> {
  const out = join(dir, 'out')
  await mkdir(out, { recursive: true })
  const { path } = await kernel.exportProject({ folder: out })
  if (!path) throw new Error('no bundle written')
  return path
}

/** Writes a zip of `entries` as a bundle file and returns its path. */
async function bundleOf(entries: { name: string; data: Uint8Array | string }[]): Promise<string> {
  const pieces: Uint8Array[] = []
  const zip = new ZipWriter(async (piece) => void pieces.push(Buffer.from(piece)))
  for (const { name, data } of entries) await zip.add(name, typeof data === 'string' ? Buffer.from(data) : data)
  await zip.finish()
  const path = join(dir, `${randomBytes(4).toString('hex')}.picreation`)
  await writeFile(path, Buffer.concat(pieces))
  return path
}

/** The entries of a small, valid bundle of one picture, or of the workflow's JSON `source`, with `change` applied. */
function entries(
  change: {
    manifest?: object
    project?: object
    asset?: Uint8Array
    bytes?: number
    extra?: string
    source?: string
    model?: { id: string; data: Uint8Array }
  } = {},
) {
  const bytes = change.source === undefined ? png(1) : Buffer.from(change.source)
  const asset = `${sha(bytes)}.${change.source === undefined ? 'png' : 'json'}`
  const document = { nodes: {}, edges: {} }
  const manifest = {
    bundle: 1,
    app: '1.0.0',
    format: FORMAT,
    name: '带来的',
    exportedAt: 0,
    assets: [
      { id: asset, bytes: change.bytes ?? bytes.length },
      ...(change.model ? [{ id: change.model.id, bytes: change.model.data.length }] : []),
    ],
    models: [],
    plugins: [],
  }
  return [
    { name: 'picreation-project.json', data: JSON.stringify({ ...manifest, ...change.manifest }) },
    { name: 'project.json', data: JSON.stringify({ version: FORMAT, app: '1.0.0', name: '带来的', document, ...change.project }) },
    { name: `assets/${asset}`, data: change.asset ?? bytes },
    ...(change.model ? [{ name: `assets/${change.model.id}`, data: change.model.data }] : []),
    ...(change.extra ? [{ name: change.extra, data: 'x' }] : []),
  ]
}

describe('a project bundle', () => {
  it('round-trips a project through a bundle', async () => {
    const [first, edited] = await Promise.all([kernel.importImage(png(1)), kernel.importImage(png(2))])
    const project = await openDir()
    // A video is put in place as a run puts its output there; pages cannot upload one.
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), randomBytes(5000)])
    const video = `${sha(mp4)}.mp4`
    await writeFile(join(project, 'assets', video), mp4)
    const call = { kind: 'picreation.steps-basic:adjust', version: 1, settings: { crop: null, rotate: 90 } }
    const adjust = { id: 's1', on: true, ...call }
    const output = { asset: edited!, width: 1, height: 1, made: { input: first!, step: call } }
    const a = await picture({ results: [{ asset: first!, width: 1, height: 1 }], steps: [adjust], outputs: { s1: output } })
    const videoRecipe = { ...recipe('海浪'), output: 'video' as const }
    const b = await picture(
      { recipe: videoRecipe, results: [{ kind: 'video', asset: video, width: 1, height: 1, duration: 1, poster: first! }] },
      400,
    )
    const linked = await kernel.execute({
      command: 'edge.connect',
      args: { from: { node: a, port: 'image' }, to: { node: b, port: 'first' } },
    })
    if (!linked.ok) throw new Error(linked.message)
    const ledger = '{"kind":"llm","cost":{"amount":0.01,"currency":"USD"}}\n{"kind":"tool"}\n'
    await mkdir(join(project, 'agent'), { recursive: true })
    await writeFile(join(project, 'agent', 'ledger.jsonl'), ledger)

    const report = await kernel.importProject({ path: await exported() })
    expect(report.dir).not.toBe(project)
    expect(await openDir()).toBe(report.dir)
    expect(await savedDocument(report.dir)).toEqual(await savedDocument(project))
    for (const asset of [first!, edited!, video]) {
      expect(await readFile(join(report.dir, 'assets', asset))).toEqual(await readFile(join(project, 'assets', asset)))
    }
    expect(await readFile(join(report.dir, 'agent', 'ledger.jsonl'), 'utf8')).toBe(ledger)
    // What was done in it is not for whoever it is given to.
    expect((await kernel.activity({ limit: 1 })).entries).toEqual([])
    expect(report.pictures).toBe(2)
  })

  it('retains studio media used only by a recipe, an earlier generation or a hidden layer through cleanup and a bundle', async () => {
    const [current, previous, composite, hidden] = await Promise.all([1, 2, 3, 4].map((n) => kernel.importImage(png(n))))
    const source = (asset: string): Recipe => ({
      ...recipe('渡船'),
      creation: { studio: { spec: { kind: 'layerd', layers: 2 }, media: [{ asset, kind: 'image', width: 1, height: 1 }] } },
    })
    const layers = [{ asset: hidden!, name: '船', visible: false, x: 0, y: 0, opacity: 1, scale: 1 }]
    const made = { recipe: source(previous!), inputs: [], at: 3 }
    const id = await picture({ recipe: source(current!), results: [{ asset: composite!, width: 1, height: 1, made, layers }] })
    expect((await kernel.unusedFiles()).count).toBe(0)
    const report = await kernel.importProject({ path: await exported() })
    const restored = readImage((await kernel.session()).document.nodes[id])
    expect(restored?.recipe).toEqual(source(current!))
    expect(restored?.results[0]).toMatchObject({ asset: composite, made, layers })
    for (const [index, asset] of [current, previous, composite, hidden].entries())
      expect(await readFile(join(report.dir, 'assets', asset!))).toEqual(Buffer.from(png(index + 1)))
  })

  it('restores the assembled model and the distinct sources of both current and historical scenes', async () => {
    const current = model(1),
      prior = model(2),
      made = model(3),
      unrelated = model(4)
    await kernel.importImage(png(1))
    for (const file of [current, prior, made, unrelated]) await writeFile(kernel.assetPath(file.id)!, file.data)
    const source = { ...sceneRecipe(current.id), prompt: unrelated.id }
    const result = { ...preview, mesh: made.id, made: { recipe: sceneRecipe(prior.id), inputs: [], at: 1 } }
    const id = await picture({ recipe: source, results: [result] })
    expect(await kernel.cleanUnused()).toMatchObject({ count: 1 })
    const report = await kernel.importProject({ path: await exported() })
    const restored = readImage((await kernel.session()).document.nodes[id])
    expect(restored).toMatchObject({ recipe: source, results: [result] })
    for (const file of [current, prior, made]) expect(await readFile(join(report.dir, 'assets', file.id))).toEqual(file.data)
    expect(existsSync(join(report.dir, 'assets', unrelated.id))).toBe(false)
    const { key } = (await kernel.listProjects()).find((p) => p.dir === report.dir)!
    expect(await kernel.projectMedia(key)).toEqual([{ ...preview, name: '图' }])
  })

  it('does not export a different model saved over the one named by the preview', async () => {
    const original = model(1)
    await kernel.importImage(png(1))
    const path = kernel.assetPath(original.id)!
    await writeFile(path, original.data)
    await picture({ recipe: null, results: [{ ...preview, mesh: original.id }] })
    await writeFile(path, triangle(2))
    await expect(exported()).rejects.toThrow('内容和名字对不上')
    expect(await readdir(join(dir, 'out'))).toEqual([])
  })

  it.each([
    ['an absent frozen model', model(1).id, /清单缺少/],
    ['a malformed frozen model id', `../${model(1).id}`, /三维素材记录损坏/],
  ] as const)('rejects a scene history with %s even when the output model is present', async (_, mesh, why) => {
    const output = model(2)
    const result = { ...preview, mesh: output.id, made: { recipe: sceneRecipe(mesh), inputs: [], at: 1 } }
    const params = { name: '场景', size: 200, recipe: null, current: 0, results: [result] }
    const a = { type: IMAGE, id: 'a', position: { x: 0, y: 0 }, params }
    const path = await bundleOf(entries({ model: output, project: { document: { nodes: { a }, edges: {} } } }))
    const before = await openDir()
    await expect(kernel.importProject({ path })).rejects.toThrow(why)
    expect(await openDir()).toBe(before)
  })

  it('retains masks, analysis and their order in an earlier result through cleanup and a project transfer', async () => {
    const [image, a, b, other, unused] = await Promise.all([1, 2, 3, 4, 5].map((n) => kernel.importImage(png(n))))
    const file = (asset: string) => ({ kind: 'image' as const, asset, width: 1, height: 1 })
    const spec = { kind: 'concept' as const, query: 'boat', threshold: 0.4, limit: 2 }
    const r = { ...recipe('船'), creation: { studio: { spec, media: [file(image!)] } } }
    const box: [number, number, number, number] = [0, 0, 1, 1]
    const studioData = {
      instances: [
        { box, score: 0.8 },
        { box, score: 0.95 },
      ],
    }
    const result = { ...file(image!), made: { recipe: r, inputs: [], at: 1 }, extras: [file(b!), file(a!)], studioData }
    const id = await picture({ current: 1, results: [result, file(other!)] })
    expect(await kernel.cleanUnused()).toMatchObject({ count: 1 })
    const report = await kernel.importProject({ path: await exported() })
    expect(readImage((await kernel.session()).document.nodes[id])?.results[0]).toEqual(result)
    expect(await readFile(join(report.dir, 'assets', a!))).toEqual(Buffer.from(png(2)))
    expect(await readFile(join(report.dir, 'assets', b!))).toEqual(Buffer.from(png(3)))
    expect(existsSync(join(report.dir, 'assets', unused!))).toBe(false)
  })

  it('transfers recognized lines, not unrelated files they happen to name', async () => {
    const [asset, privateFile] = await Promise.all([kernel.importImage(png(1)), kernel.importImage(png(2))])
    const image = { kind: 'image' as const, asset: asset!, width: 1, height: 1 }
    const r: Recipe = { ...recipe(''), creation: { studio: { spec: { kind: 'ocr' }, media: [image] } } }
    const box: [number, number, number, number] = [0, 0, 1, 1]
    const lines = [{ box, text: privateFile!, score: 1 }]
    const id = await picture({ recipe: r, results: [{ ...image, made: { recipe: r, inputs: [], at: 1 }, studioData: { lines } }] })
    const report = await kernel.importProject({ path: await exported() })
    expect(readImage((await kernel.session()).document.nodes[id])?.results[0]?.studioData?.lines).toEqual(lines)
    expect(await readdir(join(report.dir, 'assets'))).toEqual([asset])
  })

  it('bundles the retype source but not a file named by a copied OCR line', async () => {
    const [source, privateFile, overlay] = await Promise.all([1, 2, 3].map((n) => kernel.importImage(png(n))))
    const media = [{ kind: 'image' as const, asset: source!, width: 1, height: 1 }]
    const box: [number, number, number, number] = [0, 0, 1, 1]
    const spec = { kind: 'retype' as const, edits: [{ box, text: privateFile! }], verify: true, repairs: 1 }
    const plugins = { 'acme.board': { spec: { overlay: overlay! }, media: [] } }
    const id = await picture({ recipe: { ...recipe(''), creation: { studio: { spec, media } }, plugins }, results: [] })
    expect((await kernel.unusedFiles()).count).toBe(1)
    const report = await kernel.importProject({ path: await exported() })
    expect(readImage((await kernel.session()).document.nodes[id])?.recipe?.creation?.studio).toEqual({ spec, media })
    expect(new Set(await readdir(join(report.dir, 'assets')))).toEqual(new Set([source, overlay]))
  })

  it('carries a grouped manga result in order, not any other files its text names, and shares only the pages as media', async () => {
    const [first, second, third, person, hidden] = await Promise.all([1, 2, 3, 4, 5].map((n) => kernel.importImage(png(n))))
    const image = (asset: string) => ({ kind: 'image' as const, asset, width: 1, height: 1 })
    const media = [first!, second!, third!, person!].map(image)
    const spec = { kind: 'manga' as const, names: [hidden!], ocr: true }
    const r = { ...recipe(''), creation: { studio: { spec, media } } }
    const box: [number, number, number, number] = [0, 0, 1, 1]
    const page = { panels: [box], dialogue: [{ box, text: hidden!, speaker: hidden!, panel: 0 }], characters: [{ box, name: hidden! }] }
    const studioData = { pages: [page, page, page] }
    const result = { ...image(first!), made: { recipe: r, inputs: [], at: 1 }, extras: [image(third!), image(second!)], studioData }
    const id = await picture({ results: [result], name: '连环画' })
    const report = await kernel.importProject({ path: await exported() })
    expect(readImage((await kernel.session()).document.nodes[id])?.results).toEqual([result])
    expect((await readdir(join(report.dir, 'assets'))).sort()).toEqual([first, second, third, person].sort())
    const { key } = (await kernel.listProjects()).find((p) => p.dir === report.dir)!
    expect(await kernel.projectMedia(key)).toEqual([
      { ...image(first!), name: '连环画' },
      { ...image(third!), name: '连环画 · 结果 1 · 附件 1' },
      { ...image(second!), name: '连环画 · 结果 1 · 附件 2' },
    ])
  })

  it('refuses an import whose manifest omits a grouped output even if every listed file is present', async () => {
    const image = (n: number) => ({ kind: 'image', asset: `${sha(png(n))}.png`, width: 1, height: 1 })
    const params = { name: '线稿', size: 200, recipe: null, current: 0, results: [{ ...image(1), extras: [image(2)] }] }
    const a = { type: IMAGE, id: 'a', position: { x: 0, y: 0 }, params }
    const path = await bundleOf(entries({ project: { document: { nodes: { a }, edges: {} } } }))
    const before = await openDir()
    await expect(kernel.importProject({ path })).rejects.toThrow('清单缺少创作工具的成品或附加素材')
    expect(await openDir()).toBe(before)
  })

  it('refuses to export an incomplete multi-file result when an extra was removed from disk', async () => {
    const [main, extra] = await Promise.all([kernel.importImage(png(1)), kernel.importImage(png(2))])
    const extras = [{ kind: 'image' as const, asset: extra!, width: 1, height: 1 }]
    await picture({ results: [{ asset: main!, width: 1, height: 1, extras }] })
    await rm(join(await openDir(), 'assets', extra!))
    await expect(exported()).rejects.toThrow('附加素材丢失')
    expect(await readdir(join(dir, 'out'))).toEqual([])
  })

  it('keeps a hidden story node, shot order and picture links through export and import', async () => {
    const pictureId = await picture({ results: [] })
    const draft = { ...story, shots: story.shots.map((shot) => ({ ...shot, imageIds: shot.imageIds.map(() => pictureId) })) }
    const args = { put: [{ id: 'story/episode-1', params: draft }], remove: [] }
    const outcome = await kernel.execute({ command: 'film.save', args })
    if (!outcome.ok) throw new Error(outcome.message)
    const original = await openDir()

    const report = await kernel.importProject({ path: await exported() })
    const { nodes } = (await savedDocument(report.dir)) as { nodes: Record<string, { params: unknown }> }
    expect(nodes['story/episode-1']?.params).toEqual(draft)
    expect(await savedDocument(report.dir)).toEqual(await savedDocument(original))
  })

  it('keeps a series and media used only by its library when carrying a project to another folder', async () => {
    const asset = await kernel.importImage(png(1))
    const jetty = {
      id: 'jetty',
      source: { asset: asset!, kind: 'image' as const, name: '堤岸' },
      tags: ['港口'],
      origin: '',
      collection: '',
      created: 1,
    }
    const { film } = readFilm({})
    const episodes = [
      { ...film.episodes[0]!, story },
      { ...emptyEpisode('e2', '夜航'), story: { ...story, title: '夜航' } },
    ]
    const preferences = [{ id: 'look', kind: 'look' as const, text: '保留清晨的冷色调' }]
    const args = filmEdit(film, { ...film, episodes, materials: [jetty], preferences }, {}, 1)
    expect(await kernel.execute({ command: 'film.save', args })).toMatchObject({ ok: true })
    const report = await kernel.importProject({ path: await exported() })
    const { nodes } = (await savedDocument(report.dir)) as { nodes: Record<string, unknown> }
    expect(readFilm(nodes)).toEqual({ film: { entities: [], materials: [jetty], preferences, episodes }, unreadable: [] })
    expect(await readFile(join(report.dir, 'assets', asset!))).toEqual(Buffer.from(png(1)))
  })

  it('keeps files pinned only in another cut through cleanup, project reuse and a bundle', async () => {
    const [a, b] = await Promise.all([kernel.importImage(png(1)), kernel.importImage(png(2))])
    const first = { asset: a!, name: '海面', kind: 'image' as const }
    const second = { asset: b!, name: '灯塔', kind: 'image' as const }
    const picture = { inFrame: 0, frames: 24, speed: 1, fit: 'cover', transition: 'cut', transitionFrames: 0 } as const
    const grade = { exposure: 0.25, temperature: 0.1, contrast: 1, saturation: 0.8 }
    const source = { ...first, nodeId: 'gone' }
    const clip = { ...picture, id: 'shot', shotId: 'shot', source, volume: 1, grade, protected: true as const }
    const layer = { ...picture, id: 'layer', source: second, name: second.name, lane: 1, start: 12, volume: 0, excluded: true }
    const keyframes = [
      { frame: 0, opacity: 0, ease: 'smooth' as const },
      { frame: 12, opacity: 1 },
    ]
    const cut = { ...emptyCut('other'), clips: [clip], overlays: [{ ...layer, keyframes }] }
    const { film } = readFilm({})
    const episode = film.episodes[0]!
    const review = { id: 'note', cutId: cut.id, created: 1, text: '太暗', time: 0.5, author: '小派', assignee: '', status: 'open' as const }
    const reviews = [{ ...review, finding: { code: 'light' as const, item: clip.id } }]
    const episodes = [{ ...episode, cuts: [...episode.cuts, cut], reviews }]
    const args = filmEdit(film, { ...film, episodes }, {}, 1)
    expect(await kernel.execute({ command: 'film.save', args })).toMatchObject({ ok: true })
    expect(await kernel.cleanUnused()).toMatchObject({ count: 0 })
    const { key } = (await kernel.listProjects()).find((p) => p.open)!
    const report = await kernel.importProject({ path: await exported() })
    expect(await kernel.projectMedia(key)).toEqual([first, second])
    expect((await readdir(join(report.dir, 'assets'))).sort()).toEqual([a, b].sort())
    const { nodes } = (await savedDocument(report.dir)) as { nodes: Record<string, unknown> }
    expect(readFilm(nodes).film.episodes).toEqual(episodes)
  })

  it('moves what a project spent with its bundle, and opening it does not carry its pictures over again', async () => {
    const asset = await kernel.importImage(png(1))
    const made = { recipe: recipe('灯塔'), inputs: [], seed: 7, cost: { amount: 0.3, currency: 'CNY' } }
    await picture({ results: [{ asset: asset!, width: 1, height: 1, made }] })
    const project = await openDir()
    await kernel.newProject()
    const run = { at: 1, actor: 'user', kind: 'run', title: '生成', cost: [{ amount: 0.3, currency: 'CNY' }], estimated: false }
    const llm = { at: 2, actor: 'agent:a', kind: 'llm', title: '对话', cost: [{ amount: 0.01, currency: 'USD' }], estimated: true }
    await mkdir(join(project, 'agent'), { recursive: true })
    await writeFile(join(project, 'agent', 'ledger.jsonl'), [run, llm].map((e) => `${JSON.stringify(e)}\n`).join(''))
    await kernel.openProject(project)
    const spent = (await kernel.session()).spent
    expect(spent).not.toEqual([])

    const report = await kernel.importProject({ path: await exported() })
    expect((await kernel.session()).spent).toEqual(spent)
    const lines = (await readFile(join(report.dir, 'agent', 'ledger.jsonl'), 'utf8')).trim().split('\n')
    expect(lines.map((line) => (JSON.parse(line) as { title: string }).title)).toEqual(['生成', '对话'])
  })

  it('gives an export its name only once it is whole, and never that of a file there', async () => {
    const [source, temp, path] = [join(dir, 'a.png'), join(dir, '.temp'), join(dir, '灯塔.picreation')]
    await writeFile(source, png(1))
    const seen: boolean[] = []
    const asset = {
      id: `${sha(png(1))}.png`,
      get path() {
        seen.push(existsSync(path))
        return source
      },
    }
    const bundle = { manifest: {} as BundleManifest, project: Buffer.from('{}'), ledger: null, assets: [asset] }
    await saveBundle(bundle, temp, path)
    expect([seen, existsSync(temp)]).toEqual([[false], false])
    const whole = await readFile(path)
    await expect(saveBundle({ ...bundle, assets: [] }, temp, path)).rejects.toMatchObject({ code: 'EEXIST' })
    expect(await readFile(path)).toEqual(whole)
  })

  it('leaves unused files out of a bundle', async () => {
    const [used] = await Promise.all([kernel.importImage(png(1)), kernel.importImage(png(2))])
    await picture({ results: [{ asset: used!, width: 1, height: 1 }] })
    const { dir: imported } = await kernel.importProject({ path: await exported() })
    expect(await readdir(join(imported, 'assets'))).toEqual([used])
  })

  it('exports a project that is not the open one from its own folder', async () => {
    const asset = await kernel.importImage(png(1))
    await picture({ results: [{ asset: asset!, width: 1, height: 1 }] })
    const first = await openDir()
    await kernel.newProject()
    const out = join(dir, 'out')
    await mkdir(out)
    const { path } = await kernel.exportProject({ folder: out, dir: first })
    const report = await kernel.importProject({ path: path! })
    expect(await savedDocument(report.dir)).toEqual(await savedDocument(first))
    expect(report.pictures).toBe(1)
  })

  it('exports no closed project while a picture made for it is not in its file yet, but once it was opened', async () => {
    const id = await picture({ results: [] })
    const asset = await kernel.importImage(png(1))
    const first = await openDir()
    await kernel.newProject()
    const kept = await KeptRuns.open(KeptRuns.fileOf(join(dir, 'data'), first), () => undefined)
    await kept.finish({ node: id, results: [{ asset: asset!, width: 1, height: 1 }], shown: 1 }, {})
    const asked = { dir: first, folder: dir }
    await expect(kernel.exportProject(asked)).rejects.toThrow('这个项目有生成结果还没有保存：打开项目后再导出')
    await kernel.openProject(first)
    await kernel.newProject()
    const { dir: imported } = await kernel.importProject({ path: (await kernel.exportProject(asked)).path! })
    expect(await readdir(join(imported, 'assets'))).toEqual([asset])
  })

  it('keeps a project where it is until the last of its download is sent, though another opened meanwhile', async () => {
    const asset = await kernel.importImage(png(1))
    await picture({ results: [{ asset: asset!, width: 1, height: 1 }] })
    const first = await openDir()
    const { download } = await kernel.exportProject({})
    const going = Promise.withResolvers<void>()
    const pieces: Uint8Array[] = []
    const sent = kernel.download(download!.split('/').at(-2)!)!.send((piece) => {
      pieces.push(piece)
      return going.promise
    })
    await kernel.newProject()
    await expect(kernel.trashProject(first)).rejects.toThrow('请等待导出完成')
    going.resolve()
    await sent
    await kernel.trashProject(first)
    await writeFile(join(dir, 'sent.picreation'), Buffer.concat(pieces))
    expect(await kernel.importProject({ path: join(dir, 'sent.picreation') })).toMatchObject({ pictures: 1 })
  })

  it('answers for the same export when asked again under its job, as by the page that loads as another project opens', async () => {
    const out = join(dir, 'out')
    await mkdir(out)
    const asked = { folder: out, dir: await openDir(), job: 'one' }
    const first = kernel.exportProject(asked)
    await kernel.newProject()
    expect(await kernel.exportProject(asked)).toEqual(await first)
    expect(await readdir(out)).toHaveLength(1)
  })

  it('tells a server which project it exports, until that is done', async () => {
    const idle = { runs: 0, turns: 0, films: 0, exports: [], unsaved: false }
    await exported()
    expect(busyChanged.mock.calls).toEqual([[{ ...idle, exports: [await openDir()] }], [idle]])
  })

  it.each([
    ['an entry the manifest does not list', () => bundleOf(entries({ extra: 'notes.txt' })), /清单上没有/],
    ['a path that leaves the folder', () => bundleOf(entries({ extra: '../evil.png' })), /跳出目录/],
    ['an asset whose bytes are not the hash of its name', () => bundleOf(entries({ asset: png(2) })), /内容和名字对不上/],
    ['an asset whose size is not the one listed', () => bundleOf(entries({ bytes: 1 })), /大小和清单上的不一样/],
    ['a project of a newer format', () => bundleOf(entries({ project: { version: FORMAT + 1 } })), /更新应用后再打开/],
    ['a workflow file that is no JSON object', () => bundleOf(entries({ source: '["节点"]' })), /不是 JSON 对象/],
    ['a model with a different hash', () => bundleOf(entries({ model: { ...model(1), data: triangle(2) } })), /内容和名字对不上/],
    ['a non-model with its own hash', () => bundleOf(entries({ model: { id: `${sha(png(2))}.glb`, data: png(2) } })), /三维模型/],
    [
      'a model masquerading as media',
      () => bundleOf(entries({ model: { id: `${sha(triangle())}.png`, data: triangle() } })),
      /不能当作图片/,
    ],
    ['a model with no preview', () => bundleOf(entries({ model: model(1) })), /没有对应的项目预览/],
    [
      'a model over 96 MiB',
      () => bundleOf(entries({ manifest: { assets: [{ id: model(1).id, bytes: 96 * 1024 ** 2 + 1 }] } })),
      /超过 96 MB/,
    ],
    [
      'a workflow file over 16 MiB',
      () => bundleOf(entries({ source: JSON.stringify({ prompt: 'x'.repeat(SOURCE_BYTES) }) })),
      /超过 16 MB/,
    ],
    [
      'bytes that are no zip',
      async () => {
        const path = join(dir, 'picture.picreation')
        await writeFile(path, png(1))
        return path
      },
      /不认识这种压缩包/,
    ],
  ])('refuses a bundle with %s and leaves no folder behind', async (_, bundle, why) => {
    const before = await readdir(projects())
    await expect(kernel.importProject({ path: await bundle() })).rejects.toMatchObject({
      code: 'refused',
      message: expect.stringMatching(why),
    })
    expect(await readdir(projects())).toEqual(before)
  })

  it('imports the same bundle twice into two folders', async () => {
    const path = await bundleOf(entries())
    const one = await kernel.importProject({ path })
    const two = await kernel.importProject({ path })
    expect([one.dir, two.dir]).toEqual([join(projects(), '带来的'), join(projects(), '带来的 2')])
  })

  it('names a bundle imported where its name is taken as its folder, so the two tell apart', async () => {
    const path = await bundleOf(entries())
    await kernel.importProject({ path })
    const two = await kernel.importProject({ path })
    const saved = JSON.parse(await readFile(join(two.dir, 'project.json'), 'utf8')) as { name: string }
    expect([two.name, (await kernel.session()).project.name, saved.name]).toEqual(['带来的 2', '带来的 2', '带来的 2'])
  })

  it('reports models the library lacks with their sources', async () => {
    const missing = { ref: 'flux-dev', name: 'Flux', sha256: 'a'.repeat(64), sources: ['https://huggingface.co/acme/flux'], present: true }
    const report = await kernel.importProject({ path: await bundleOf(entries({ manifest: { models: [missing] } })) })
    expect(report.models).toEqual([{ ...missing, present: false }])
  })

  it('round-trips a project downloaded from the kernel and uploaded back, as a page does', async () => {
    const asset = await kernel.importImage(png(1))
    await picture({ results: [{ asset: asset!, width: 1, height: 1 }] })
    const server = await serve(kernel, { host: '127.0.0.1', port: 0 })
    try {
      const authorization = `Bearer ${TOKEN}`
      const { download } = await kernel.exportProject({})
      const got = await fetch(new URL(download!, server.url), { headers: { authorization } })
      expect(got.status).toBe(200)
      const sent = await fetch(`${server.url}projects/import`, {
        method: 'POST',
        headers: { authorization },
        body: await got.arrayBuffer(),
      })
      const { upload } = (await sent.json()) as { upload: string }
      const project = await openDir()
      const report = await kernel.importProject({ upload })
      expect(await savedDocument(report.dir)).toEqual(await savedDocument(project))
      expect(await readFile(join(report.dir, 'assets', asset!))).toEqual(await readFile(join(project, 'assets', asset!)))
    } finally {
      await server.close()
    }
  })

  it.each([
    [[], 200],
    [['view', 'edit'], 403],
  ])('answers an upload to /projects/import from a token with scopes %j with %i', async (scopes, status) => {
    const server = await serve(kernel, { host: '127.0.0.1', port: 0 })
    try {
      const token = scopes.length
        ? (
            (await kernel.admin('tokens.create', [{ name: '测试', kind: 'person', scopes, ttlMs: null }])) as {
              token: string
              principal: Principal
            }
          ).token
        : TOKEN
      const body = await readFile(await bundleOf(entries()))
      const res = await fetch(`${server.url}projects/import`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body })
      expect(res.status).toBe(status)
      if (status !== 200) return
      const { upload } = (await res.json()) as { upload: string }
      expect((await kernel.importProject({ upload })).dir).toBe(join(projects(), '带来的'))
      // The upload is gone once imported.
      expect(await readdir(join(dir, 'data', 'uploads'))).toEqual([])
    } finally {
      await server.close()
    }
  })
})

it.each<[string, (app: Kernel) => Promise<unknown>]>([
  ['the sample', (app) => app.openSampleBoard()],
  ['a project file', async (app) => app.importProject({ path: await bundleOf(entries()) })],
])('%s is refused while the projects folder the person chose is gone, which is not made', async (_, bring) => {
  const app = await createKernel({
    dataDir: join(dir, 'app'),
    projectsDir: appProjects(),
    version: '1.2.3',
    fakeBackend: true,
    sampleBoard: await bundleOf(entries()),
  })
  try {
    const before = (await app.session()).project.dir
    const gone = join(dir, '作品')
    await app.moveProjects(gone)
    await expect(bring(app)).rejects.toMatchObject({ code: 'folder-gone', message: '找不到项目文件夹「作品」' })
    expect([(await app.session()).project.dir, existsSync(gone)]).toEqual([before, false])
  } finally {
    await app.close()
  }
})

describe('the sample board', () => {
  it('opens as a new project each time and stays as the app shipped it', async () => {
    const board = await bundleOf(entries())
    const shipped = await readFile(board)
    const app = await createKernel({
      dataDir: join(dir, 'app'),
      projectsDir: appProjects(),
      version: '1.2.3',
      fakeBackend: true,
      sampleBoard: board,
    })
    try {
      const one = await app.openSampleBoard()
      const two = await app.openSampleBoard()
      expect([one.dir, two.dir]).toEqual([join(appProjects(), '带来的'), join(appProjects(), '带来的 2')])
      expect((await app.session()).project.dir).toBe(two.dir)
      expect(await readFile(board)).toEqual(shipped)
    } finally {
      await app.close()
    }
  })

  it.each<[string, (app: Kernel) => Promise<unknown>, boolean, (true | undefined)?]>([
    ['the empty project the app started in is deleted, not trashed', async () => undefined, false],
    [
      'an empty project whose one card was taken back is deleted, with the record of that',
      async (app) => {
        await app.execute({ command: 'node.create', args: { type: 'text', position: { x: 0, y: 0 }, params: { name: '片段', text: '' } } })
        await app.undo()
      },
      false,
    ],
    ['the empty project stays when the page asks to keep it', async () => undefined, true, true],
    [
      'a project with a picture stays',
      (app) =>
        app.execute({
          command: 'node.create',
          args: {
            type: IMAGE,
            position: { x: 0, y: 0 },
            params: { name: '图', recipe: recipe('灯塔'), current: 0, size: 200, steps: [], outputs: {}, results: [] },
          },
        }),
      true,
    ],
    ['an empty project once renamed stays', (app) => app.renameProject('海边'), true],
    [
      'an empty project with a file in its folder stays',
      async (app) => writeFile(join((await app.session()).project.dir, 'assets', 'note.txt'), '草稿'),
      true,
    ],
  ])('opened from a project: %s', async (_, before, kept, keep) => {
    const app = await createKernel({
      dataDir: join(dir, 'app'),
      projectsDir: appProjects(),
      version: '1.2.3',
      fakeBackend: true,
      sampleBoard: await bundleOf(entries()),
    })
    try {
      const started = (await app.session()).project.dir
      await before(app)
      await app.openSampleBoard(keep)
      const listed = (await app.listProjects()).map((p) => p.dir)
      const there = await stat(started).then(
        () => true,
        () => false,
      )
      // The trash folder is made by the first project moved there.
      const trashed = await readdir(join(appProjects(), '.trash')).then(
        (batches) => batches.length,
        () => 0,
      )
      expect({ listed, there, trashed }).toEqual({
        listed: kept ? [join(appProjects(), '带来的'), started] : [join(appProjects(), '带来的')],
        there: kept,
        trashed: 0,
      })
    } finally {
      await app.close()
    }
  })

  it('opens for a person kept to their own folder on a server, though the app’s board lies outside it', async () => {
    const root = join(dir, 'people', 'm')
    await mkdir(root, { recursive: true })
    const member: Principal = {
      id: 'm',
      name: '成员',
      kind: 'person',
      scopes: [...ROLES.member],
      account: 'm',
      root,
      createdAt: 0,
      expiresAt: null,
    }
    // On a server a member's own project's kernel makes projects in the member's projects folder.
    const app = await createKernel({
      dataDir: join(dir, 'app'),
      projectsDir: join(root, 'projects'),
      version: '1.2.3',
      principalHeader: true,
      sampleBoard: await bundleOf(entries()),
    })
    try {
      const report = (await app.dispatch('openSampleBoard', [], { principal: member })) as ImportReport
      // The member's page hears where it is from their own folder.
      expect([report.dir, (await app.session()).project.dir]).toEqual(['./projects/带来的', join(root, 'projects', '带来的')])
    } finally {
      await app.close()
    }
  })

  it('cannot be opened when the app came without one', async () => {
    await expect(kernel.openSampleBoard()).rejects.toMatchObject({ code: 'unavailable' })
  })

  it('the shipped board opens as 示例项目, the name the first run and the empty canvas offer it by', async () => {
    const app = await createKernel({
      dataDir: join(dir, 'app'),
      projectsDir: appProjects(),
      version: '1.2.3',
      fakeBackend: true,
      sampleBoard: fileURLToPath(new URL('../../../apps/desktop/resources/sample-board.picreation', import.meta.url)),
    })
    try {
      await app.openSampleBoard()
      expect((await app.session()).project.name).toBe('示例项目')
    } finally {
      await app.close()
    }
  })

  it('no two pictures of the shipped board come over each other with their control rows showing', async () => {
    const app = await createKernel({
      dataDir: join(dir, 'app'),
      projectsDir: appProjects(),
      version: '1.2.3',
      sampleBoard: fileURLToPath(new URL('../../../apps/desktop/resources/sample-board.picreation', import.meta.url)),
    })
    try {
      await app.openSampleBoard()
      const boxes = Object.values((await app.session()).document.nodes).flatMap((n) => {
        const p = readImage(n)
        return p ? [{ name: p.name, box: pictureFootprint(nodeRect(n, p)) }] : []
      })
      const overlaps = boxes.flatMap((a, i) =>
        boxes.slice(i + 1).flatMap((b) => (intersects(a.box, b.box) ? [`${a.name} × ${b.name}`] : [])),
      )
      expect({ pictures: boxes.length, overlaps }).toEqual({ pictures: 6, overlaps: [] })
    } finally {
      await app.close()
    }
  })

  it('the shipped board lacks only SDXL base, by its file’s hash, and every recipe runs once that file is downloaded', async () => {
    const shipped = fileURLToPath(new URL('../../../apps/desktop/resources/sample-board.picreation', import.meta.url))
    // sd_xl_base_1.0.safetensors, as Hugging Face lists it.
    const sha256 = '31e35c80fc4829d14f90153f4c74cd59c90b779f6afe05a74cd6120b893f7e5b'
    const app = await createKernel({
      dataDir: join(dir, 'app'),
      projectsDir: appProjects(),
      version: '1.2.3',
      fakeBackend: true,
      sampleBoard: shipped,
    })
    const requests = await RequestFolders.create()
    try {
      const report = await app.openSampleBoard()
      expect(report.models).toEqual([expect.objectContaining({ name: 'SDXL 1.0', sha256, present: false })])
      // What the download leaves: the file in the library under the hash the queue checked, and diffusers offering it by its path.
      const file = '/models/sd_xl_base_1.0.safetensors'
      const library: ModelEntry[] = [
        {
          id: `sha256:${sha256}`,
          sha256,
          path: file,
          copies: [],
          kind: 'model',
          architecture: 'sdxl',
          format: 'safetensors',
          size: 1,
          modified: 0,
          downloaded: true,
          source: {},
          card: { name: 'sd_xl_base_1.0' },
        },
      ]
      const backends = new Backends(
        () => ({ fields: [], values: {} }),
        () => undefined,
        requests,
      )
      backends.attach(
        [{ id: 'diffusers', name: 'Diffusers', plugin: 'picreation.backend-diffusers', version: '0.1.0' }],
        {} as BackendCalls,
      )
      backends.libraryModels(library)
      backends.catalog('diffusers', {
        ready: true,
        models: [{ id: file, name: 'sd_xl_base_1.0', tiers: ['standard'], file, family: 'sdxl' }],
        capabilities: ['text-to-image'],
        vaes: [],
        loras: [],
        samplers: [],
        schedulers: [],
        controls: [],
      })
      const info = backends.info(OWNER)
      expect(report.models.map((m) => hasModel(m, info, library))).toEqual([true])
      const recipes = Object.values((await app.session()).document.nodes).map((n) => readImage(n)?.recipe)
      expect(recipes.length).toBeGreaterThan(0)
      for (const recipe of recipes) expect(recipe && readiness(recipe, info, library, [])).toEqual({ ready: true })
    } finally {
      await app.close()
      await requests.close()
    }
  })

  it('the shipped board counts the SDXL fp16 diffusers folder the first run downloads as its model', async () => {
    const shipped = fileURLToPath(new URL('../../../apps/desktop/resources/sample-board.picreation', import.meta.url))
    // The folder's identity at Hugging Face revision 462165984030, from the site's listing.
    const identity = '5bc72210b5ed718e74f76a2c027c0863736fcfe6cba0aed04f7faa2aa216095c'
    const app = await createKernel({ dataDir: join(dir, 'app'), projectsDir: appProjects(), version: '1.2.3', sampleBoard: shipped })
    try {
      const report = await app.openSampleBoard()
      const folder: ModelEntry = {
        id: `sha256:${identity}`,
        sha256: identity,
        path: '/models/huggingface/stabilityai/stable-diffusion-xl-base-1.0',
        copies: [],
        kind: 'model',
        architecture: 'sdxl',
        format: 'folder',
        size: 1,
        modified: 0,
        downloaded: true,
        source: {},
        card: { name: 'stable-diffusion-xl-base-1.0' },
      }
      const none: BackendInfo = { models: [], runsOn: {}, backends: [] }
      expect(report.models.map((m) => hasModel(m, none, [folder]))).toEqual([true])
    } finally {
      await app.close()
    }
  })
})

describe('the models a bundle names', () => {
  const file = '/models/flux.safetensors'
  const entry: ModelEntry = {
    id: `sha256:${'b'.repeat(64)}`,
    sha256: 'b'.repeat(64),
    path: file,
    copies: [],
    kind: 'model',
    format: 'safetensors',
    size: 1,
    modified: 0,
    downloaded: true,
    source: { url: 'https://huggingface.co/acme/flux/resolve/main/flux.safetensors', page: 'https://huggingface.co/acme/flux' },
    card: { name: 'Flux Dev' },
  }
  const offers = { vaes: [], loras: [{ id: 'ink', name: '水墨' }], samplers: [], schedulers: [], controls: [] }
  const info: BackendInfo = {
    models: [{ id: 'flux', name: 'flux', file, tiers: ['high'], backend: 'comfy', capabilities: [] }],
    runsOn: {},
    backends: [{ id: 'comfy', name: 'ComfyUI', plugin: 'acme.comfy', ready: true, offers }],
  }

  it('records the hash, name and sources the library has for each model and LoRA a recipe names', async () => {
    const r = { ...recipe('灯塔'), model: 'flux', loras: [{ id: 'ink', strength: 1 }] }
    await picture({ recipe: r, results: [] })
    const needed = neededModels((await kernel.session()).document, info, [entry])
    expect(needed).toEqual([
      {
        ref: 'flux',
        name: 'Flux Dev',
        sha256: entry.sha256,
        autov2: 'bbbbbbbbbb',
        kind: 'model',
        sources: [entry.source.url, entry.source.page],
        present: true,
      },
      { ref: 'ink', name: '水墨', kind: 'lora', sources: [], present: true },
    ])
    // On a machine whose library lacks the file, a model known by its hash is missing even where a backend names it.
    expect(needed.map((m) => hasModel(m, info, []))).toEqual([false, true])
  })

  it('records the library’s hash, name and sources of a model offered by its hash and no file, as on a server', async () => {
    const ref = entry.id
    const server: BackendInfo = {
      ...info,
      models: [{ id: ref, name: 'flux', sha256: entry.sha256, tiers: ['high'], backend: 'comfy', capabilities: [] }],
    }
    await picture({ recipe: { ...recipe('灯塔'), model: ref }, results: [] })
    expect(neededModels((await kernel.session()).document, server, [entry])).toEqual([
      expect.objectContaining({ ref, name: 'Flux Dev', sha256: entry.sha256, sources: [entry.source.url, entry.source.page] }),
    ])
  })

  it.each([
    ['the library’s entry of its file', [entry], [], 'Flux Dev'],
    ['the provenance of what the picture made', [], [{ kind: 'model' as const, id: file, name: 'flux', sha256: 'b'.repeat(64) }], 'flux'],
  ])(
    'records the hash of a model no backend offers now, known from %s, and an import matches it by that hash',
    async (_, library, models, name) => {
      const r = { ...recipe('灯塔'), model: file }
      const provenance = { app: '1.0.0', backend: { id: 'comfy', plugin: 'acme.comfy', version: '1.0.0' }, models }
      await picture({
        recipe: r,
        results: [{ asset: `${'1'.repeat(64)}.png`, width: 8, height: 8, made: { recipe: r, inputs: [], seed: 1, provenance } }],
      })
      const none: BackendInfo = { models: [], runsOn: {}, backends: [] }
      const [needed] = neededModels((await kernel.session()).document, none, library)
      expect(needed).toMatchObject({ ref: entry.id, name, sha256: entry.sha256 })
      expect(JSON.stringify(needed)).not.toContain('/models')
      expect(hasModel(needed!, none, [{ ...entry, path: '/elsewhere/flux-dev.safetensors' }])).toBe(true)
    },
  )

  it.each([
    ['a model', 'remote-model'],
    ['a LoRA', 'ink'],
  ])('counts %s that only a remote machine’s backend offers as not there', (_, ref) => {
    const remote: BackendInfo = {
      models: [{ id: 'remote-model', name: 'remote', tiers: [], backend: 'comfy@m-a', capabilities: [] }],
      runsOn: {},
      backends: [{ id: 'comfy@m-a', name: 'ComfyUI（机房）', plugin: 'acme.comfy', ready: true, offers, machine: 'm-a' }],
    }
    expect(hasModel({ ref }, remote, [])).toBe(false)
  })

  it('counts a model as there when the library holds another format of it that the bundle lists', () => {
    const folder: ModelEntry = { ...entry, id: `sha256:${'f'.repeat(64)}`, sha256: 'f'.repeat(64), path: '/models/flux', format: 'folder' }
    const needed = { ref: `sha256:${'a'.repeat(64)}`, sha256: 'a'.repeat(64), alternates: [folder.id] }
    expect([hasModel(needed, info, [folder]), hasModel(needed, info, [entry])]).toEqual([true, false])
  })
})
