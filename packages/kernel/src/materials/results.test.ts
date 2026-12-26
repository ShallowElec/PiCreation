import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { z } from 'zod'
import { FORMAT } from '../formats'
import { defaultRecipe, IMAGE, type Result } from '../shared/image'
import { materialQuerySchema } from '../shared/materials'
import { KernelError } from '../shared/rpc'
import { oklabOf } from './colour'
import type { FileFacts, Materials } from './materials'
import type { ListedProject } from './results'
import { bytesOf, facts, openLibrary, reads } from './testing'

let dir = ''
let materials: Materials
/** The projects as the project list tells of them. */
let listed: ListedProject[] = []
const projects = vi.fn(() => Promise.resolve(listed))
/** The files made so far, by their hash. */
const files = new Map<string, string>()
let saves = 0

const recipe = defaultRecipe(
  { model: 'moss-image', tier: 'high', width: 1024, height: 768, count: 1 },
  { models: [], samplers: [], schedulers: [], capabilities: [], controls: [] },
)

/** The id in a project of a file called `name`. */
function assetOf(name: string): string {
  const hash = createHash('sha256').update(bytesOf(name)).digest('hex')
  files.set(hash, name)
  return hash + extname(name)
}

/** A result, the file `name`, made at `at` with `used`, a model and what goes with it. */
const result = (name: string, at: number, prompt = '', used: string[] = [], said: Partial<Result> & { seed?: number } = {}): Result => {
  const { seed, ...rest } = said
  const models = used.map((model, n) => ({ kind: n === 0 ? ('model' as const) : ('lora' as const), id: `file:${n}`, name: model }))
  const provenance = { app: '1.0.0', backend: { id: 'b', plugin: 'p', version: '1' }, models }
  const made = { recipe: { ...recipe, prompt }, inputs: [], at, provenance, ...(seed === undefined ? {} : { seed }) }
  return { asset: assetOf(name), width: 1024, height: 768, made, ...rest }
}

/** Saves the project `name`, its cards by node, each called as said and with its results, whose files are there. */
async function save(name: string, cards: Record<string, [name: string, ...results: Result[]]>): Promise<ListedProject> {
  const at = join(dir, '项目', name)
  await mkdir(join(at, 'assets'), { recursive: true })
  const nodes = Object.entries(cards).map(([id, [card, ...results]]) => {
    const params = { name: card, recipe, results, current: 0, size: 100 }
    return [id, { id, type: IMAGE, position: { x: 0, y: 0 }, params }]
  })
  for (const [, ...results] of Object.values(cards))
    for (const { asset } of results) await writeFile(join(at, 'assets', asset), bytesOf(files.get(asset.slice(0, 64))!))
  await writeFile(
    join(at, 'project.json'),
    JSON.stringify({ version: FORMAT, name, document: { nodes: Object.fromEntries(nodes), edges: {} } }),
  )
  const project = { key: createHash('sha256').update(at).digest('hex').slice(0, 16), dir: at, name, modified: ++saves }
  listed = [project, ...listed.filter((other) => other.dir !== at)]
  return project
}

const search = (query: z.input<typeof materialQuerySchema> = {}) => materials.search(materialQuerySchema.parse({ in: 'results', ...query }))
/** The files a search finds. */
const found = (query?: z.input<typeof materialQuerySchema>) => search(query).tiles.map((tile) => files.get(tile.hash))
const idOf = (name: string) => search().tiles.find((tile) => files.get(tile.hash) === name)!.id

/** Has the projects looked through as a page that opens does, and waits until all that is in them was read. */
async function settle(): Promise<void> {
  await materials.refresh()
  await vi.waitFor(() => expect([materials.state().looking, materials.state().left]).toEqual([undefined, 0]))
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-results-'))
  listed = []
  facts.clear()
  files.clear()
  reads.length = 0
  materials = await openLibrary(join(dir, 'library'), { projects })
})

afterEach(async () => {
  await materials.close()
  await rm(dir, { recursive: true, force: true })
})

it('lists what the runs of the projects made, the newest first, and counts none of it among what is kept', async () => {
  const photo: Result = { asset: assetOf('照片.png'), width: 10, height: 10 }
  const lost = result('丢失.png', 9)
  const { dir: at } = await save('灯塔', { a: ['海边', result('雾.png', 1), result('浪.png', 3), lost], b: ['旅行', photo] })
  await rm(join(at, 'assets', lost.asset))
  await save('城市', { a: ['夜景', result('街.mp4', 2, '', [], { kind: 'video' })] })
  await settle()
  expect(search().tiles.map((tile) => [files.get(tile.hash), tile.name, tile.kind])).toEqual([
    ['浪.png', '海边', 'image'],
    ['街.mp4', '夜景', 'video'],
    ['雾.png', '海边', 'image'],
  ])
  expect([materials.state().counts, found({ in: 'all' })]).toEqual([{ all: 0, unsorted: 0, bin: 0, results: 3 }, []])
})

it('has the shape of a result before its file was read, but for a sound, whose size is its strip’s', async () => {
  const unread = new Promise<FileFacts>(() => undefined)
  for (const name of ['雾.png', '潮声.wav']) facts.set(name, unread)
  await save('灯塔', {
    a: ['海边', result('雾.png', 2), result('潮声.wav', 1, '', [], { kind: 'audio', width: 512, height: 96, duration: 4 })],
  })
  await materials.refresh()
  await vi.waitFor(() => expect(materials.state()).toMatchObject({ counts: { results: 2 }, left: 2 }))
  const [picture, sound] = search().tiles
  expect(picture).toMatchObject({ state: 'waiting', width: 1024, height: 768 })
  expect([sound, sound?.width]).toMatchObject([{ kind: 'audio', state: 'waiting', duration: 4 }, undefined])
})

it.each<[string, z.input<typeof materialQuerySchema>, string[]]>([
  ['words of its prompt', { text: '灯塔 黄昏' }, ['雾.png']],
  ['its card’s name', { text: '夜景' }, ['街.png']],
  ['its model', { text: 'flux' }, ['街.png', '雾.png']],
  ['a LoRA it was made with', { text: '水墨' }, ['街.png']],
  ['its seed', { text: '90210' }, ['雾.png']],
  ['its project’s name and a word of its own', { text: '短片 灯塔' }, ['雾.png']],
  ['喜欢', { facets: { liked: ['liked'] } }, ['街.png']],
  ['its colour', { colour: '#d02020' }, ['雾.png']],
  ['when it was made', { since: 150 }, ['街.png']],
])('finds a result by %s', async (_, query, expected) => {
  facts.set('雾.png', { width: 1024, height: 768, colours: [{ ...oklabOf('#d02020'), share: 0.6 }] })
  await save('短片', { a: ['海边', result('雾.png', 100, '黄昏的灯塔', ['FLUX.2 Klein'], { seed: 90210 })] })
  await save('城市', { a: ['夜景', result('街.png', 200, '雨夜的街道', ['FLUX.2 Klein', '水墨'], { liked: true })] })
  await settle()
  expect(found(query)).toEqual(expected)
})

it('orders results by the names of their cards as they are said', async () => {
  await save('灯塔', { a: ['夜景', result('街.png', 1)], b: ['海边 10', result('雾.png', 2)], c: ['海边 9', result('浪.png', 3)] })
  await settle()
  expect(found({ order: 'name' })).toEqual(['浪.png', '雾.png', '街.png'])
})

it('finds results that look like a material, and materials that look like a result', async () => {
  facts.set('雾.png', { width: 1024, height: 768, look: '0000000000000000' })
  facts.set('浪.png', { width: 1024, height: 768, look: 'ffffffff00000000' })
  facts.set('参考.png', { width: 1024, height: 768, look: '0000000000000003' })
  await save('灯塔', { a: ['海边', result('雾.png', 1), result('浪.png', 2)] })
  await writeFile(join(dir, '参考.png'), bytesOf('参考.png'))
  const [added] = await materials.add([{ path: join(dir, '参考.png'), how: 'dropped' }])
  await settle()
  expect(found({ like: { id: (added as { id: string }).id } })).toEqual(['雾.png'])
  expect(search({ in: 'all', like: { id: idOf('雾.png') } }).tiles.map((tile) => tile.name)).toEqual(['参考'])
})

it('shows a file once that several cards have, and as liked when one of them has it so', async () => {
  const fog = result('雾.png', 1, '黄昏')
  await save('灯塔', { a: ['海边', fog], b: ['海边 副本', { ...fog, liked: true }] })
  await save('灯塔 副本', { a: ['海边', fog] })
  await settle()
  expect(search()).toMatchObject({ tiles: [{ liked: true }], total: 1, facets: { liked: { liked: 1 } } })
  expect([found({ text: '副本 黄昏' }), materials.state().counts.results]).toEqual([['雾.png'], 1])
})

it('follows what is made, liked, renamed and deleted once the project is saved, and reads one again only then', async () => {
  const [fog, wave] = [result('雾.png', 1), result('浪.png', 2)]
  facts.set('浪.png', { width: 1024, height: 768 })
  const before = await save('灯塔', { a: ['海边', fog, wave] })
  await settle()
  const small = () => readdir(join(dir, 'library', 'derived', '512'))
  expect(await small()).toEqual([`${wave.asset.slice(0, 64)}.webp`])
  await save('灯塔', { a: ['大海', { ...fog, liked: true }], b: ['街道', result('街.png', 3)] })
  const saved = listed
  listed = [before]
  await settle()
  expect(found()).toEqual(['浪.png', '雾.png'])
  listed = saved
  await settle()
  expect(search().tiles.map((tile) => [files.get(tile.hash), tile.name, tile.liked])).toEqual([
    ['街.png', '街道', undefined],
    ['雾.png', '大海', true],
  ])
  expect([found({ text: '海边' }), found({ text: '大海' })]).toEqual([[], ['雾.png']])
  await vi.waitFor(async () => expect(await small()).toEqual([]))
  await materials.refresh()
  await vi.waitFor(() => expect(materials.state().looking).toBeUndefined())
  expect(reads.toSorted()).toEqual(['浪.png', '街.png', '雾.png'])
})

it('knows what is in a project that was moved without reading its files again', async () => {
  const { dir: from } = await save('灯塔', { a: ['海边', result('雾.png', 1)] })
  await settle()
  await rename(from, join(dir, '搬走'))
  listed = [{ ...listed[0]!, key: 'fedcba9876543210', dir: join(dir, '搬走') }]
  await settle()
  expect([found(), reads]).toEqual([['雾.png'], ['雾.png']])
  expect((await materials.file(assetOf('雾.png').slice(0, 64)))?.path).toBe(join(dir, '搬走', 'assets', assetOf('雾.png')))
})

it.each<[string, Partial<ListedProject>]>([
  ['someone else shares', { owner: '小林' }],
  ['is gone', { missing: true }],
  ['this app cannot read', { problem: '由更新版本的 PiCreation 保存' }],
])('leaves out what is in a project that %s', async (_, said) => {
  await save('灯塔', { a: ['海边', result('雾.png', 1)] })
  await settle()
  listed = [{ ...listed[0]!, ...said }]
  await settle()
  expect([found(), materials.state().counts.results]).toEqual([[], 0])
})

it('leaves out a picture that was brought in with the settings it was made with elsewhere', async () => {
  const brought = { ...result('街.png', 0), made: { recipe, inputs: [], seed: 7 } }
  await save('灯塔', { a: ['海边', result('雾.png', 1), brought] })
  await settle()
  expect(found()).toEqual(['雾.png'])
})

it('goes on with the other projects when one breaks between being listed and being read', async () => {
  await save('城市', { a: ['夜景', result('街.png', 1)] })
  const { dir: at } = await save('灯塔', { a: ['海边', result('雾.png', 2)] })
  await writeFile(join(at, 'project.json'), '{')
  await settle()
  expect(found()).toEqual(['街.png'])
})

it('dates a result from before runs noted when they were by its file', async () => {
  const old = result('雾.png', 0)
  delete old.made!.at
  const { dir: at } = await save('灯塔', { a: ['海边', old, result('浪.png', 2_000)] })
  await utimes(join(at, 'assets', old.asset), 1, 1)
  await settle()
  expect([found(), materials.details([idOf('雾.png')])[0]?.added]).toEqual([['浪.png', '雾.png'], 1_000])
})

it('forgets a result whose file went before it was read, and reads those after it', async () => {
  let read = (_: FileFacts) => {}
  facts.set('浪.png', new Promise((resolve) => (read = resolve)))
  const fog = result('雾.png', 2)
  const { dir: at } = await save('灯塔', { a: ['海边', result('浪.png', 3), fog, result('街.png', 1)] })
  await materials.refresh()
  await vi.waitFor(() => expect(reads).toEqual(['浪.png']))
  await rm(join(at, 'assets', fog.asset))
  read({})
  await vi.waitFor(() => expect([materials.state().left, found()]).toEqual([0, ['浪.png', '街.png']]))
})

it('tells which results could not be read, and reads one again when asked', async () => {
  facts.set('雾.png', new KernelError('refused', '图片已损坏'))
  await save('灯塔', { a: ['海边', result('雾.png', 1)] })
  await settle()
  const id = idOf('雾.png')
  expect([materials.problems(), materials.state().failed]).toEqual([[{ id, name: '海边', reason: '图片已损坏' }], 1])
  facts.clear()
  materials.retry([id])
  await vi.waitFor(() => expect(search().tiles).toMatchObject([{ state: 'ready' }]))
})

it('reads an older design from the saved index when a result is inspected or brought into the library', async () => {
  await save('灯塔', { a: ['海边', result('雾.png', 1)] })
  await settle()
  const id = idOf('雾.png')
  await materials.close()
  const index = new DatabaseSync(join(dir, 'library', 'index.sqlite'))
  try {
    const old = { ...recipe, plugins: { 'picreation.backend-ncnn': { transparent: true, tile: 2 } } }
    index.prepare('UPDATE result SET recipe = ? WHERE id = ?').run(JSON.stringify(old), id)
  } finally {
    index.close()
  }
  await materials.open()
  await settle()
  const expected = { ...recipe, creation: { transparent: true }, plugins: { 'picreation.backend-ncnn': { tile: 2 } } }
  expect(materials.details([id])[0]?.recipe).toEqual(expected)
  expect((await materials.results.find(id))?.recipe).toEqual(expected)
})

it('keeps a result with its recipe and where it was made, whatever becomes of its project', async () => {
  const project = await save('灯塔', { a: ['海/边.v2', result('雾.png', 1, '黄昏的灯塔', ['FLUX.2 Klein'], { seed: 7 })] })
  await settle()
  const id = idOf('雾.png')
  const card = { key: project.key, name: '灯塔', node: 'a' }
  const asset = assetOf('雾.png')
  expect(materials.details([id])).toMatchObject([
    { name: '海/边.v2', made: { prompt: '黄昏的灯塔' }, result: { project: card, asset, model: 'FLUX.2 Klein', seed: 7 } },
  ])
  const [added] = await materials.add([{ result: id }])
  const kept = (added as { id: string }).id
  expect(materials.details([id])[0]?.result?.material).toBe(kept)
  listed = []
  await rm(project.dir, { recursive: true })
  await settle()
  expect(materials.details([id, kept])).toMatchObject([
    { name: '海/边.v2', recipe: { prompt: '黄昏的灯塔' }, sources: [{ how: 'result', title: '海/边.v2', project: card }] },
  ])
  expect([materials.state().counts, (await materials.file(asset.slice(0, 64)))?.path]).toMatchObject([
    { all: 1, results: 0 },
    join(dir, 'library', 'blobs', asset),
  ])
})

it.each([
  ['while the library is open', (from: string, to: string) => materials.results.move(from, to)],
  [
    'before the library opens',
    async (from: string, to: string) => {
      await materials.close()
      await materials.results.move(from, to)
      await materials.open()
    },
  ],
  [
    'twice while the library does not open, each time before the app ends',
    async (from: string, to: string) => {
      await materials.close()
      const index = new DatabaseSync(join(dir, 'library', 'index.sqlite'))
      const { user_version: version } = index.prepare('PRAGMA user_version').get()!
      // As a newer app would have left it.
      index.exec('PRAGMA user_version = 99')
      const between = join(dir, '中途')
      for (const [at, next] of [
        [from, between],
        [between, to],
      ] as const) {
        materials = await openLibrary(join(dir, 'library'), { projects })
        await materials.results.move(at, next)
        await materials.close()
      }
      index.exec(`PRAGMA user_version = ${String(version)}`)
      index.close()
      materials = await openLibrary(join(dir, 'library'), { projects })
    },
  ],
])('leads to a project that is moved %s, from what was kept of it and from what is listed', async (_, move) => {
  const project = await save('灯塔', { a: ['海边', result('雾.png', 2), result('浪.png', 1)] })
  await settle()
  const [kept] = (await materials.add([{ result: idOf('雾.png') }])) as { id: string }[]
  const dir2 = join(dir, '别处')
  await rename(project.dir, dir2)
  await move(project.dir, dir2)
  const key = createHash('sha256').update(dir2).digest('hex').slice(0, 16)
  const card = { key, name: '灯塔', node: 'a' }
  const listedAs = `${key}/a/${assetOf('浪.png')}`
  expect(materials.details([kept!.id, listedAs])).toMatchObject([{ sources: [{ project: card }] }, { result: { project: card } }])
  // Told again at the next start, it would take along what was made in another project in that folder since.
  expect(await readdir(join(dir, 'library'))).not.toContain('moves.json')
  listed = [{ ...project, key, dir: dir2 }]
  await settle()
  expect([found(), idOf('浪.png')]).toEqual([['雾.png', '浪.png'], listedAs])
  expect((await materials.file(assetOf('浪.png').slice(0, 64)))?.path).toBe(join(dir2, 'assets', assetOf('浪.png')))
})

it('leads from what was kept of a project to where it was moved, though it was found there before that was told', async () => {
  const project = await save('灯塔', { a: ['海边', result('雾.png', 1)] })
  await settle()
  const [kept] = (await materials.add([{ result: idOf('雾.png') }])) as { id: string }[]
  const moved = await save('别处', { a: ['海边', result('雾.png', 1)] })
  listed = [moved]
  await settle()
  await materials.results.move(project.dir, moved.dir)
  expect(materials.details([kept!.id])).toMatchObject([{ sources: [{ project: { key: moved.key } }] }])
  expect([found(), idOf('雾.png')]).toEqual([['雾.png'], `${moved.key}/a/${assetOf('雾.png')}`])
})

it('keeps a result that was saved a moment ago, and says so when there is no such result', async () => {
  const { key } = await save('灯塔', { a: ['海边', result('雾.png', 1)] })
  const ids = ['雾.png', '浪.png'].map((name) => ({ result: `${key}/a/${assetOf(name)}` }))
  expect(await materials.add(ids)).toEqual([{ id: expect.any(String), was: 'new' }, { reason: '这个结果已经不在项目里了' }])
})

it('looks through no project before a page has shown the library, and through all of them whenever it opens after that', async () => {
  projects.mockClear()
  await save('灯塔', { a: ['海边', result('雾.png', 1)] })
  const reopen = async () => {
    await materials.close()
    materials = await openLibrary(join(dir, 'library'), { projects })
  }
  await reopen()
  expect(projects).not.toHaveBeenCalled()
  await settle()
  await save('灯塔', { a: ['海边', result('雾.png', 1), result('浪.png', 2)] })
  await reopen()
  await vi.waitFor(() => expect([found(), materials.state().left]).toEqual([['浪.png', '雾.png'], 0]))
  expect(reads).toEqual(['雾.png', '浪.png'])
})
