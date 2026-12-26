import { createHash } from 'node:crypto'
import type * as FsPromises from 'node:fs/promises'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stacked, type ProjectDocument } from '@picreation/core'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { triangle } from './fakeMesh'
import { FORMAT } from './formats'
import { fileSays } from './label/file'
import { Project, writeAtomic } from './project'
import { aiLabel, labelledPicture } from './shared/aiLabel'
import { defaultRecipe, NOTHING_OFFERED, readImage } from './shared/image'

/** The file that is on another disk than the project, and what stops its copy from there once a part of it is written. */
const far = vi.hoisted(() => ({ file: '', stop: undefined as AbortController | undefined }))
const beforeWrite = vi.hoisted(() => ({ once: undefined as (() => Promise<void>) | undefined }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof FsPromises>()
  return {
    ...fs,
    rename: (async (from, to) => {
      if (from === far.file) throw Object.assign(new Error('EXDEV: cross-device link not permitted, rename'), { code: 'EXDEV' })
      await fs.rename(from, to)
    }) as typeof fs.rename,
    writeFile: (async (to, data, options) => {
      const once = beforeWrite.once
      if (once) {
        beforeWrite.once = undefined
        await once()
      }
      if (far.stop) await fs.writeFile(to, 'a part')
      far.stop?.abort()
      await fs.writeFile(to, data, options)
    }) as typeof fs.writeFile,
  }
})

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-project-'))
})
afterEach(async () => {
  Object.assign(far, { file: '', stop: undefined })
  beforeWrite.once = undefined
  await rm(dir, { recursive: true, force: true })
})

/** Bytes the project takes for a PNG: the signature, then something that tells pictures apart. */
const png = (shade: number) => Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, shade)
const node = { id: 'n', type: 'image', position: { x: 1, y: 2 }, params: { name: '灯塔' } }
const story = {
  id: 'story/episode-1',
  type: 'story',
  position: { x: -10000, y: -10000 },
  params: {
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
  },
}

describe('Project', () => {
  it('creates a project in an empty folder and reopens what was saved', async () => {
    const created = await Project.open(dir, '海边', '0.1.0')
    await created.save({ nodes: { n: node }, edges: {} })
    const reopened = await Project.open(dir, 'ignored', '0.1.0')
    expect(reopened.name).toBe('海边')
    expect(reopened.document.nodes['n']).toEqual(node)
  })

  it('reopens a hidden story node with its shot order and picture links', async () => {
    const picture = { ...node, id: 'picture' }
    await (await Project.open(dir, '海边', '0.1.0')).save({ nodes: { [story.id]: story, picture }, edges: {} })

    const reopened = await Project.open(dir, 'ignored', '0.1.0')
    const restored = reopened.document.nodes[story.id]
    expect(restored).toEqual(story)
    expect((restored?.params['shots'] as { id: string; imageIds: string[] }[]).map((shot) => [shot.id, shot.imageIds])).toEqual([
      ['shot-2', ['picture']],
      ['shot-1', []],
    ])
  })

  it('reopens each node with the stacking order it was saved with, and one saved without an order without one', async () => {
    const under = { ...node, id: 'u', order: -1 }
    await (await Project.open(dir, 'p', '0.1.0')).save({ nodes: { n: node, u: under }, edges: {} })
    const { nodes } = (await Project.open(dir, 'p', '0.1.0')).document
    expect(nodes).toEqual({ n: node, u: under })
    expect(stacked(nodes).map((n) => n.id)).toEqual(['u', 'n'])
  })

  it('writes only the newest document of those asked for while a save runs, and tells each once its own is in the file', async () => {
    const project = await Project.open(dir, 'p', '0.1.0')
    const written: number[] = []
    const shade = (n: number) => ({
      nodes: { n: { ...node, params: { n, toJSON: () => (written.push(n), { n }) } } } as unknown as ProjectDocument['nodes'],
      edges: {},
    })
    const inFile = async () => JSON.parse(await readFile(join(dir, 'project.json'), 'utf8')) as { document: ProjectDocument }
    const first = project.save(shade(0))
    // It is on its way once the call has returned.
    await Promise.resolve()
    const later = [1, 2, 3, 4].map((n) => project.save(shade(n)).then(inFile))
    await first
    expect((await Promise.all(later)).map((file) => file.document.nodes['n']?.params)).toEqual(Array(4).fill({ n: 4 }))
    expect(written).toEqual([0, 4])
  })

  it('keeps saving after a save fails', async () => {
    const project = await Project.open(dir, 'p', '0.1.0')
    // A folder where project.json should be makes the write fail.
    await rm(join(dir, 'project.json'))
    await mkdir(join(dir, 'project.json'))
    await expect(project.save({ nodes: {}, edges: {} })).rejects.toThrow()
    await rm(join(dir, 'project.json'), { recursive: true })
    await project.save({ nodes: { n: node }, edges: {} })
    expect((await Project.open(dir, 'p', '0.1.0')).document.nodes['n']).toEqual(node)
  })

  it('leaves nothing of a file that could not be written', async () => {
    await mkdir(join(dir, 'taken', 'by a folder'), { recursive: true })
    await expect(writeAtomic(join(dir, 'taken'), 'a file')).rejects.toThrow()
    expect(await readdir(dir)).toEqual(['taken'])
  })

  it('says in words that a project file is damaged, keeping what is wrong with it behind that', async () => {
    await writeFile(join(dir, 'project.json'), '{"name": "灯塔')
    const error = await Project.open(dir, 'p', '0.1.0').catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 'refused', message: '项目文件已损坏，无法读取', cause: expect.any(SyntaxError) as unknown })
  })

  it('names the project file when it cannot be read, as when it is a folder', async () => {
    await mkdir(join(dir, 'project.json'))
    await expect(Project.open(dir, 'p', '0.1.0')).rejects.toThrow(`${join(dir, 'project.json')}: EISDIR`)
  })

  it('stores a picture once however often it is added, under the hash of its bytes', async () => {
    const project = await Project.open(dir, 'p', '0.1.0')
    const first = await project.putAsset(png(10))
    expect(await project.putAsset(png(10))).toBe(first)
    expect(await project.putAsset(png(200))).not.toBe(first)
    expect(await readdir(join(dir, 'assets'))).toHaveLength(2)
    expect(first).toMatch(/^[0-9a-f]{64}\.png$/)
  })

  it('stores a model independently of its job file, reuses it and restores a trashed copy on demand', async () => {
    const project = await Project.open(dir, 'p', '0.1.0')
    const file = join(dir, 'scene.glb')
    const bytes = triangle()
    const id = `${createHash('sha256').update(bytes).digest('hex')}.glb`
    await writeFile(file, bytes)
    expect(await project.putMesh(file)).toBe(id)
    expect(await project.putMesh(file)).toBe(id)
    await rm(file)
    expect(await readdir(join(dir, 'assets'))).toEqual([id])
    await project.trashFiles([id])
    expect(await readFile(project.assetPath(id)!)).toEqual(bytes)
  })

  it('restores a model from the trash when reopening the original backup after a downgrade', async () => {
    const project = await Project.open(dir, '船', '1.0.0')
    const file = join(dir, 'scene.glb')
    const bytes = triangle()
    await writeFile(file, bytes)
    const mesh = await project.putMesh(file)
    await rm(file)
    const preview = { asset: await project.putAsset(png(1)), width: 64, height: 64 }
    const params = { name: '船', recipe: null, results: [{ ...preview, mesh }], current: 0, size: 200 }
    await project.save({ nodes: { n: { ...node, params } }, edges: {} })
    await Project.downgrade(dir, 10)
    await project.trashFiles([mesh])
    await writeFile(join(dir, 'project.json'), await readFile(join(dir, `project.v${FORMAT}.json`)))
    const restored = await Project.open(dir, '船', '1.0.0')
    expect(readImage(restored.document.nodes['n'])?.results).toEqual([{ ...preview, mesh }])
    expect(await readFile(join(dir, 'assets', mesh))).toEqual(bytes)
  })

  it('keeps mesh storage separate from ordinary imports and never publishes an invalid model', async () => {
    const project = await Project.open(dir, 'p', '0.1.0')
    const file = join(dir, 'scene.glb')
    await writeFile(file, triangle())
    await expect(project.putFile(file)).rejects.toThrow('格式无法打开')
    await expect(project.putAsset(triangle())).rejects.toThrow('not a PNG')
    await writeFile(file, png(1))
    await expect(project.putMesh(file)).rejects.toMatchObject({ code: 'invalid' })
    expect(await readdir(join(dir, 'assets'))).toEqual([])
  })

  it('refuses bytes that are not a picture', async () => {
    const project = await Project.open(dir, 'p', '0.1.0')
    await expect(project.putAsset(new TextEncoder().encode('#!/bin/sh'))).rejects.toThrow('not a PNG')
  })

  describe('storing what a model made', async () => {
    const photo = await sharp({ create: { width: 4, height: 3, channels: 3, background: 'red' } })
      .png()
      .toBuffer()
    const label = (id: string) => aiLabel('PiCreation', id)
    async function stored(bytes: Uint8Array) {
      const warned: string[] = []
      const project = await Project.open(dir, 'p', '0.1.0', (message) => warned.push(message))
      const file = join(dir, 'made')
      await writeFile(file, bytes)
      const ids = [await project.putFile(file, label), await project.putFile(file, label)]
      return { ids, path: project.assetPath(ids[0]!)!, warned }
    }

    it('writes its AI label, which names it by the hash it came with, and stores the same file once', async () => {
      const { ids, path, warned } = await stored(photo)
      expect(await fileSays(path)).toEqual({ label: label(createHash('sha256').update(photo).digest('hex').slice(0, 32)) })
      expect(ids[1]).toBe(ids[0])
      expect([await readdir(join(dir, 'assets')), warned]).toEqual([[ids[0]], []])
    })

    const chunk = (type: string) => Buffer.from(`${type}\x04\0\0\0data`, 'latin1')
    const CUT_OFF = Buffer.from('\0\0\0\x0cftypisom\0\0\0\x20mdatwhat was', 'latin1')
    it.each<[string, Uint8Array, string[]]>([
      ['a file its platform labelled', await labelledPicture(photo, aiLabel('platform', '7')), []],
      ['a sound with content credentials', Buffer.concat([Buffer.from('RIFF\x1c\0\0\0WAVE'), chunk('data'), chunk('C2PA')]), []],
      ['a video cut off in the middle, which the log says', CUT_OFF, ['kept a file without its AI label: a damaged MP4']],
    ])('keeps %s byte for byte', async (_, bytes, said) => {
      const { path, warned } = await stored(bytes)
      expect(Buffer.compare(await readFile(path), bytes)).toBe(0)
      expect([...new Set(warned)]).toEqual(said)
    })
  })

  describe('takes in a film', () => {
    let project: Project
    let film: string
    const bytes = Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3, ...Array<number>(12).fill(7))
    const held = async () => [await readdir(join(dir, 'assets')), (await readdir(dir)).includes('film.webm')]
    beforeEach(async () => {
      project = await Project.open(dir, 'p', '0.1.0')
      film = join(dir, 'film.webm')
      await writeFile(film, bytes)
    })

    it('without holding it twice', async () => {
      const id = await project.takeFile(film, new AbortController().signal)
      expect(await held()).toEqual([[id], false])
    })

    it('from another disk', async () => {
      far.file = film
      const id = await project.takeFile(film, new AbortController().signal)
      expect(await readdir(join(dir, 'assets'))).toEqual([id])
      expect(await readFile(project.assetPath(id)!)).toEqual(Buffer.from(bytes))
    })

    it.each(['before it is moved', 'while it is copied from another disk'])('leaving nothing of it when it is stopped %s', async (when) => {
      const stop = new AbortController()
      if (when === 'before it is moved') stop.abort()
      else Object.assign(far, { file: film, stop })
      await expect(project.takeFile(film, stop.signal)).rejects.toThrow('aborted')
      expect(await held()).toEqual([[], true])
    })
  })

  it.each(['../project.json', 'a.png', `${'0'.repeat(64)}.exe`])('gives no file for the id %j', async (id) => {
    expect((await Project.open(dir, 'p', '0.1.0')).assetPath(id)).toBeNull()
  })

  it('brings a project saved in an older format up to date, and keeps the original beside it', async () => {
    const recipe = { prompt: '灯塔', vae: 'auto', clipSkip: 2, steps: 4 }
    const v1 = {
      version: 1,
      name: '旧项目',
      document: {
        nodes: { n: { id: 'n', type: 'image', position: { x: 0, y: 0 }, params: { recipe, results: [{ made: { recipe } }] } } },
        edges: {},
      },
    }
    await writeFile(join(dir, 'project.json'), JSON.stringify(v1))
    const project = await Project.open(dir, 'p', '0.2.0')
    const params = project.document.nodes['n']?.params as { recipe: Record<string, unknown>; results: { made: { recipe: unknown } }[] }
    expect(params.recipe).toEqual({
      prompt: '灯塔',
      vae: '',
      steps: 4,
      shift: 5,
      control: { adapter: '', kind: 'depth', strength: 1, start: 0, end: 1 },
    })
    expect(params.results[0]?.made.recipe).toEqual(params.recipe)
    expect(JSON.parse(await readFile(join(dir, 'project.v1.json'), 'utf8'))).toEqual(v1)
    expect(JSON.parse(await readFile(join(dir, 'project.json'), 'utf8'))).toMatchObject({ version: FORMAT, app: '0.2.0' })
  })

  it('backs up both sides of a format 6 upgrade and previews losses without changing the saved project', async () => {
    const file = join(dir, 'project.json')
    const base = defaultRecipe({ model: 'm', tier: 'high', width: 512, height: 512, count: 1 }, NOTHING_OFFERED, '渡轮')
    const recipe = { ...base, plugins: { 'picreation.diffusion-servers': { snapback: 'on', mode: 'studio' } } }
    const result = { asset: `${'a'.repeat(64)}.png`, width: 512, height: 512 }
    const params = { name: '渡轮', recipe, results: [result], current: 0, size: 200 }
    const old = JSON.stringify({ version: 6, name: '海边', document: { nodes: { n: { ...node, params } }, edges: {} } })
    await writeFile(file, old)
    const project = await Project.open(dir, 'p', '1.0.0')
    expect(await readFile(join(dir, 'project.v6.json'), 'utf8')).toBe(old)
    const opened = readImage(project.document.nodes['n'])!.recipe!
    expect(opened).toEqual({ ...base, creation: { snapback: 'on' }, plugins: { 'picreation.diffusion-servers': { mode: 'studio' } } })
    const motion = {
      subject: '渡轮',
      points: [
        { x: 0, y: 0.5, t: 0 },
        { x: 1, y: 0.4, t: 1 },
      ],
    }
    const next = { ...opened, creation: { ...opened.creation, motion } }
    const drawing = { kind: 'lineart', strokes: [], base: `${'b'.repeat(64)}.png` }
    const results = [
      { ...result, drawing },
      { ...result, made: { recipe: next, inputs: [], seed: 7 } },
    ]
    await project.save({ nodes: { n: { ...node, params: { ...params, recipe: next, results } } }, edges: {} })
    const saved = await readFile(file, 'utf8')
    const loss = ['2 组参数的运动路径', '1 份可编辑的控制图源稿']
    expect(await Project.downgradeLoss(dir, 6)).toEqual(loss)
    expect(await readFile(file, 'utf8')).toBe(saved)
    expect(await Project.downgrade(dir, 6)).toEqual(loss)
    expect(await readFile(join(dir, `project.v${FORMAT}.json`), 'utf8')).toBe(saved)
    const older = JSON.parse(await readFile(file, 'utf8')) as { version: number; document: ProjectDocument }
    expect(older.version).toBe(6)
    expect(older.document.nodes['n']?.params).toEqual({
      ...params,
      results: [result, { ...result, made: { recipe, inputs: [], seed: 7 } }],
    })
  })

  it('keeps an original that takes the same backup name while a downgrade is starting', async () => {
    const current = JSON.stringify({ version: FORMAT, name: '新稿', document: { nodes: {}, edges: {} } })
    const other = JSON.stringify({ version: FORMAT, name: '初稿', document: { nodes: {}, edges: {} } })
    await writeFile(join(dir, 'project.json'), current)
    const first = join(dir, `project.v${FORMAT}.json`)
    beforeWrite.once = () => writeFile(first, other, { flag: 'wx' })
    await Project.downgrade(dir, 9)
    expect(await readFile(first, 'utf8')).toBe(other)
    const second = (await readdir(dir)).find((name) => name.startsWith(`project.v${FORMAT}.`) && join(dir, name) !== first)
    expect(await readFile(join(dir, second!), 'utf8')).toBe(current)
  })

  it('preserves both originals when a project moves between the same formats twice', async () => {
    const file = join(dir, 'project.json')
    const before = JSON.stringify({ version: 6, name: '初稿', document: { nodes: {}, edges: {} } })
    await writeFile(file, before)
    const first = await Project.open(dir, 'p', '1.0.0')
    await first.save({ nodes: { n: node }, edges: {} })
    const edited = await readFile(file, 'utf8')
    await Project.downgrade(dir, 6)
    const returned = await readFile(file, 'utf8')
    await Project.open(dir, 'p', '1.1.0')
    const reopened = await readFile(file, 'utf8')
    await Project.downgrade(dir, 6)
    const backups = (await readdir(dir)).filter((name) => name.startsWith('project.v'))
    const originals = await Promise.all(backups.map((name) => readFile(join(dir, name), 'utf8')))
    expect(originals.sort()).toEqual([before, edited, returned, reopened].sort())
  })

  it('previews a rollback to format 7 and keeps the composite, video and ordinary settings, with both originals backed up', async () => {
    const file = join(dir, 'project.json')
    const base = defaultRecipe({ model: 'm', tier: 'high', width: 512, height: 512, count: 1 }, NOTHING_OFFERED, '渡船')
    const recipe = { ...base, creation: { transparent: true } }
    const image = { kind: 'image' as const, asset: `${'1'.repeat(64)}.png`, width: 512, height: 512 }
    const video = { ...image, kind: 'video' as const, asset: `${'2'.repeat(64)}.mp4`, duration: 2, fps: 24, poster: image.asset }
    const oldParams = { name: '渡船', recipe, current: 0, size: 240, results: [image] }
    const old = JSON.stringify({ version: 7, name: '海边', document: { nodes: { n: { ...node, params: oldParams } }, edges: {} } })
    await writeFile(file, old)
    const project = await Project.open(dir, 'p', '1.0.0')
    expect(await readFile(join(dir, 'project.v7.json'), 'utf8')).toBe(old)
    expect(project.document.nodes['n']!.params).toEqual(oldParams)
    const studio = { spec: { kind: 'layerd' as const, layers: 2 }, media: [{ ...image, asset: `${'3'.repeat(64)}.png` }] }
    const next = { ...recipe, creation: { ...recipe.creation, studio } }
    const made = { recipe: { ...base, creation: { studio } }, inputs: [], seed: 5, at: 20 }
    const layers = [{ asset: `${'4'.repeat(64)}.png`, name: '船', x: 0, y: 0, scale: 1, opacity: 1, visible: false }]
    const tracking = {
      mask: { ...video, asset: `${'5'.repeat(64)}.mp4` },
      points: [
        { x: 0, y: 0, t: 0 },
        { x: 1, y: 0, t: 1 },
      ],
    }
    const params = {
      ...oldParams,
      recipe: next,
      results: [
        { ...image, made, layers },
        { ...video, tracking },
      ],
    }
    await project.save({ nodes: { n: { ...node, params } }, edges: {} })
    const saved = await readFile(file, 'utf8')
    const loss = await Project.downgradeLoss(dir, 7)
    expect(loss).toEqual([
      '2 组创作工具参数和输入素材（旧版只能按普通参数重跑）',
      '1 组可编辑图层（保留合成图）',
      '1 组追踪蒙版和轨迹（保留结果视频）',
    ])
    expect(await readFile(file, 'utf8')).toBe(saved)
    expect(await Project.downgrade(dir, 7)).toEqual(loss)
    expect(await readFile(join(dir, `project.v${FORMAT}.json`), 'utf8')).toBe(saved)
    const older = JSON.parse(await readFile(file, 'utf8')) as { version: number; document: ProjectDocument }
    expect(older.version).toBe(7)
    expect(older.document.nodes['n']!.params).toEqual({ ...oldParams, results: [{ ...image, made: { ...made, recipe: base } }, video] })
  })

  it('keeps format 8 layers and recipes, and a recoverable format 9 original even through a second downgrade', async () => {
    const file = join(dir, 'project.json')
    const base = defaultRecipe({ model: 'm', tier: 'high', width: 512, height: 512, count: 1 }, NOTHING_OFFERED, '船')
    const image = { kind: 'image' as const, asset: `${'1'.repeat(64)}.png`, width: 512, height: 512 }
    const media = [{ ...image, asset: `${'2'.repeat(64)}.png` }]
    const layers = [{ asset: `${'3'.repeat(64)}.png`, name: '船', x: 0, y: 0, scale: 1, opacity: 1, visible: true }]
    const recipe = { ...base, creation: { studio: { spec: { kind: 'layerd' as const, layers: 2 }, media } } }
    const first = { ...image, made: { recipe, inputs: [], at: 1 }, layers }
    const params = { name: '船', recipe, current: 0, size: 240, results: [first] }
    const old = JSON.stringify({ version: 8, name: '海边', document: { nodes: { n: { ...node, params } }, edges: {} } })
    await writeFile(file, old)
    const project = await Project.open(dir, 'p', '1.0.0')
    expect(await readFile(join(dir, 'project.v8.json'), 'utf8')).toBe(old)
    expect(project.document.nodes['n']?.params).toEqual(params)
    const next = { ...base, creation: { studio: { spec: { kind: 'concept', query: 'boat', threshold: 0.5, limit: 3 }, media } } }
    const extras = [{ ...image, asset: `${'4'.repeat(64)}.png` }]
    const studioData = { instances: [{ box: [0, 0, 1, 1], score: 0.94 }] }
    const second = { ...image, layers, made: { recipe: next, inputs: [], at: 2 }, extras, studioData }
    const updated = { ...params, current: 1, results: [first, second] }
    await project.save({ nodes: { n: { ...node, params: updated } }, edges: {} })
    const current = await readFile(file, 'utf8')
    expect(await Project.downgrade(dir, 9)).toEqual([])
    const saved = await readFile(file, 'utf8')
    expect(JSON.parse(saved)).toEqual({ ...JSON.parse(current), version: 9 })
    const loss = await Project.downgradeLoss(dir, 8)
    expect(loss).toEqual([
      '1 条「语义选区」生成记录（保留成品，无法复用参数）',
      '1 组语义选区数据',
      '1 份附加素材引用（恢复备份前请勿清理未使用的文件）',
    ])
    expect(await readFile(file, 'utf8')).toBe(saved)
    expect(await Project.downgrade(dir, 8)).toEqual(loss)
    const older = JSON.parse(await readFile(file, 'utf8')) as { version: number; document: ProjectDocument }
    expect(older.version).toBe(8)
    expect(older.document.nodes['n']!.params).toEqual({ ...updated, results: [first, { ...image, layers }] })
    await Project.open(dir, 'p', '1.0.0')
    expect(await Project.downgrade(dir, 8)).toEqual([])
    expect(await readFile(join(dir, 'project.v8.json'), 'utf8')).toBe(old)
    expect(await readFile(join(dir, 'project.v9.json'), 'utf8')).toBe(saved)
    expect(await readFile(join(dir, `project.v${FORMAT}.json`), 'utf8')).toBe(current)
  })

  it('round-trips a format 9 project exactly and preserves both backups after a new operation on the same card', async () => {
    const file = join(dir, 'project.json')
    const image = { kind: 'image' as const, asset: `${'1'.repeat(64)}.png`, width: 512, height: 512 }
    const media = [{ ...image, asset: `${'2'.repeat(64)}.png` }]
    const base = defaultRecipe({ model: 'm', tier: 'high', width: 512, height: 512, count: 1 }, NOTHING_OFFERED)
    const recipe = { ...base, creation: { studio: { spec: { kind: 'ocr', expected: '林' }, media } } }
    const lines = [{ box: [0, 0, 1, 1], text: '林', score: 1 }]
    const prior = { ...image, made: { recipe, inputs: [], at: 1 }, studioData: { lines } }
    const params = { name: '校对', size: 200, current: 0, recipe, results: [prior] }
    const old = { version: 9, app: '1.0.0', name: '海边', document: { nodes: { n: { ...node, params } }, edges: {} } }
    await writeFile(file, JSON.stringify(old))
    await Project.open(dir, 'p', old.app)
    const upgraded = await readFile(file, 'utf8')
    expect(JSON.parse(upgraded)).toEqual({ ...old, version: FORMAT })
    expect(await Project.downgrade(dir, 9)).toEqual([])
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(old)
    const project = await Project.open(dir, 'p', old.app)
    const manga = { ...base, creation: { studio: { spec: { kind: 'manga', names: [], ocr: true }, media: [...media, image] } } }
    const pages = [
      { panels: [], characters: [], dialogue: [{ box: [0, 0, 1, 1], text: '私密对白' }] },
      { panels: [], characters: [], dialogue: [] },
    ]
    const extra = { ...image, asset: `${'3'.repeat(64)}.png` }
    const next = { ...image, made: { recipe: manga, inputs: [], at: 2 }, studioData: { pages }, extras: [extra] }
    const changed = { ...params, results: [prior, next] }
    await project.save({ nodes: { n: { ...node, params: changed } }, edges: {} })
    const saved = await readFile(file, 'utf8')
    const lost = ['1 条「漫画拆解」生成记录（保留成品，无法复用参数）', '1 份漫画分格与对白']
    expect(await Project.downgradeLoss(dir, 9)).toEqual(lost)
    expect(await readFile(file, 'utf8')).toBe(saved)
    expect(await Project.downgrade(dir, 9)).toEqual(lost)
    const down = JSON.parse(await readFile(file, 'utf8')) as { document: ProjectDocument }
    expect(down.document.nodes['n']?.params).toEqual({ ...params, results: [prior, { ...image, extras: [extra] }] })
    expect(await readFile(join(dir, 'project.v9.json'), 'utf8')).toBe(JSON.stringify(old))
    const backup = `project.v${FORMAT}`
    expect(await readFile(join(dir, `${backup}.json`), 'utf8')).toBe(upgraded)
    const second = (await readdir(dir)).find((name) => name.startsWith(`${backup}.`) && name !== `${backup}.json`)
    expect(await readFile(join(dir, second!), 'utf8')).toBe(saved)
  })

  it('keeps a backup of the newer file when downgrading', async () => {
    await (await Project.open(dir, '海边', '0.3.0')).save({ nodes: { n: node }, edges: {} })
    const newer = await readFile(join(dir, 'project.json'), 'utf8')
    expect(await Project.downgrade(dir, 2)).toEqual([])
    expect(await readFile(join(dir, `project.v${FORMAT}.json`), 'utf8')).toBe(newer)
    expect(JSON.parse(await readFile(join(dir, 'project.json'), 'utf8'))).toMatchObject({ version: 2, name: '海边' })
  })

  // File and folder settings name programs to run and folders to read, so a project someone sends must not set them.
  it('carries no plugin settings, so path settings stay machine settings', async () => {
    const settings = { 'picreation.backend-moss': { enginePath: '/tmp/evil' } }
    await writeFile(
      join(dir, 'project.json'),
      JSON.stringify({ version: FORMAT, name: 'x', document: { nodes: {}, edges: {} }, plugins: settings, settings }),
    )
    const project = await Project.open(dir, 'p', '0.1.0')
    await project.save(project.document)
    expect(Object.keys(JSON.parse(await readFile(join(dir, 'project.json'), 'utf8'))).sort()).toEqual([
      'app',
      'document',
      'name',
      'version',
    ])
  })

  it('refuses a project saved by a later version of the app, and says to update', async () => {
    await writeFile(join(dir, 'project.json'), JSON.stringify({ version: 99, app: '9.0.0', name: 'x', document: { nodes: {}, edges: {} } }))
    await expect(Project.open(dir, 'p', '0.1.0')).rejects.toThrow('这个项目来自 PiCreation 9.0.0：更新应用后再打开')
    expect(JSON.parse(await readFile(join(dir, 'project.json'), 'utf8'))).toMatchObject({ version: 99 })
  })

  describe('its trash', () => {
    const stamp = (msAgo: number) => new Date(Date.now() - msAgo).toISOString().replace(/\D/g, '').slice(0, 14)
    const DAY = 24 * 60 * 60 * 1000
    const id = (shade: number) => `${String(shade).padStart(64, '0')}.png`

    async function trashed(batch: string, asset: string): Promise<void> {
      await mkdir(join(dir, 'trash', batch), { recursive: true })
      await writeFile(join(dir, 'trash', batch, asset), png(1))
    }

    it('removes trash older than 30 days on open', async () => {
      await Project.open(dir, 'p', '0.1.0')
      const [old, recent] = [stamp(31 * DAY), stamp(29 * DAY)]
      await trashed(old, id(1))
      await trashed(recent, id(2))
      await Project.open(dir, 'p', '0.1.0')
      expect(await readdir(join(dir, 'trash'))).toEqual([recent])
    })

    it('puts a trashed file the document uses back as the project opens, so an old batch does not take it', async () => {
      const shows = { ...node, params: { name: '灯塔', results: [{ asset: id(1), width: 1, height: 1 }] } }
      await (await Project.open(dir, 'p', '0.1.0')).save({ nodes: { n: shows }, edges: {} })
      await trashed(stamp(31 * DAY), id(1))
      await Project.open(dir, 'p', '0.1.0')
      expect(await readFile(join(dir, 'assets', id(1)))).toEqual(Buffer.from(png(1)))
    })
  })
})
