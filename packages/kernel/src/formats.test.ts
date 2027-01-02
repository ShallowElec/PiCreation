import type { NodeRecord, ProjectDocument } from '@picreation/core'
import { describe, expect, it } from 'vitest'
import { downgrade, FORMAT, migrate, type RawProject } from './formats'
import { readFilm } from './shared/film'
import { freshness, IMAGE, NOTHING_OFFERED, PROMPT, readImage, runBlocker, runRecipe, stepChain, type Recipe } from './shared/image'
import { newScene } from './shared/scene3d'
import { studioDefault, studioTitle, type Studio, type StudioMedia } from './shared/studio'
import { NOTE, TEXT, TEXT_OUT, type TextMode } from './shared/text'
import { boardClips, emptyCut } from './shared/timeline'

const asset = (n: number, ext = 'png') => `${n.toString(16).padStart(64, '0')}.${ext}`

const recipe: Recipe = {
  output: 'image',
  prompt: '灯塔',
  negative: '',
  model: 'moss',
  tier: 'high',
  vae: '',
  loras: [],
  sampler: 'euler',
  scheduler: 'moss',
  steps: 30,
  cfg: 3,
  shift: 5,
  seed: null,
  width: 512,
  height: 512,
  count: 1,
  duration: 5,
  fps: 24,
  strength: 0.6,
  control: { adapter: '', kind: 'depth', strength: 1, start: 0, end: 1 },
  refs: [],
}
const adjust = {
  kind: 'picreation.steps-basic:adjust',
  version: 1,
  settings: { crop: null, rotate: 90, flip: false, brightness: 0, contrast: 0, saturation: 0 },
}
const picture = (n: number, made?: object) => ({ asset: asset(n), width: 512, height: 512, ...(made ? { made } : {}) })

/** A project of the current format with nothing an older one cannot hold: two pictures, an edit step and a line. */
const plain: RawProject = {
  version: FORMAT,
  app: '0.3.0',
  name: '海边',
  document: {
    nodes: {
      a: {
        id: 'a',
        type: IMAGE,
        position: { x: 0, y: 0 },
        params: {
          name: '灯塔',
          recipe,
          results: [
            picture(1, { recipe, inputs: [], seed: 1 }),
            picture(2, { recipe, inputs: [{ role: 'reference', node: 'b', asset: asset(3) }], seed: 2 }),
          ],
          current: 1,
          size: 300,
          steps: [{ id: 's', on: true, ...adjust }],
          outputs: { s: { ...picture(4), made: { input: asset(2), step: adjust } } },
        },
      },
      b: {
        id: 'b',
        type: IMAGE,
        position: { x: 400, y: 0 },
        params: { name: '参考', recipe: null, results: [picture(3)], current: 0, size: 300 },
      },
    },
    edges: { e: { id: 'e', from: { node: 'b', port: 'image' }, to: { node: 'a', port: 'reference' } } },
  },
}

/** A file as the app reads it: each picture through its schema, so a field left at its default counts as there. */
function meaning(file: RawProject) {
  const document = file['document'] as { nodes: Record<string, NodeRecord>; edges: unknown }
  const nodes = Object.values(document.nodes).map((node) => {
    const params = readImage(node)
    if (!params) throw new Error(`node ${node.id} does not read as a picture`)
    return { ...node, params }
  })
  return { version: file.version, name: file['name'], nodes, edges: document.edges }
}

const below = Array.from({ length: FORMAT - 1 }, (_, i) => i + 1)

describe('designs in format 6', () => {
  const moss = 'picreation.backend-moss'
  const server = 'picreation.diffusion-servers'
  const ncnn = 'picreation.backend-ncnn'
  const regions = [
    { label: 'text', caption: '标题', text: '海边', bbox: [0.1, 0.2, 0.8, 0.4], palette: ['#123ABC'] },
    { label: 'text', caption: '', hidden: true, bbox: [0, 0, 1, 1] },
  ]
  const style = { palette: ['#ABCDEF'], background: '晚霞', lighting: '黄昏', medium: '水彩' }
  const other = { [moss]: { mode: 'fast' }, [server]: { quality: 1 }, [ncnn]: { tile: 2 }, 'acme.other': { regions, style } }
  const { nodes, edges } = plain['document'] as ProjectDocument
  const card = (id: string, params: object) => ({ ...nodes[id]!, params: { ...nodes[id]!.params, ...params } })

  it('moves the card and every generation independently, keeping the shown picture current and round-tripping every other value', () => {
    const plugins = {
      ...other,
      [moss]: { ...other[moss], regions },
      [server]: { ...other[server], style, snapback: 'off' },
      [ncnn]: { ...other[ncnn], transparent: false },
    }
    const current = { ...recipe, plugins }
    const first = { ...recipe, seed: 1, plugins: { [ncnn]: { transparent: true } } }
    const results = [
      picture(1, { recipe: first, inputs: [], seed: 1 }),
      picture(2, { recipe: current, inputs: [{ role: 'reference', node: 'b', asset: asset(3) }], seed: 2 }),
    ]
    const a = card('a', { recipe: current, results })
    const b = card('b', { results: [picture(3, { recipe: first, inputs: [] })] })
    const old = { ...plain, version: 6, document: { nodes: { a, b }, edges } }
    const up = migrate(old)
    const doc = up['document'] as ProjectDocument
    const revised = { ...recipe, plugins: other, creation: { regions, style, snapback: 'off', transparent: false } }
    const earlier = { ...recipe, seed: 1, creation: { transparent: true } }
    expect(readImage(doc.nodes['a'])?.recipe).toEqual(revised)
    expect(readImage(doc.nodes['a'])?.results.map((r) => r.made?.recipe)).toEqual([earlier, revised])
    expect(readImage(doc.nodes['b'])?.results[0]?.made?.recipe).toEqual(earlier)
    expect(freshness(doc, 'a')).toBe('fresh')
    expect(downgrade(up, 6)).toEqual({ file: old, lost: [] })
  })

  it('keeps explicit design choices, ignores a second set of boxes and quarantines damaged fields without losing sound ones', () => {
    const damaged = { [moss]: { regions: [{ bbox: 'bad' }] }, [server]: { style: { palette: ['red'] } } }
    const plugins = { ...damaged, [server]: { ...damaged[server], regions, snapback: 'off' }, [ncnn]: { transparent: true } }
    const creation = { transparent: false }
    const a = card('a', { recipe: { ...recipe, plugins, creation } })
    const up = migrate({ version: 6, document: { nodes: { a }, edges: {} } })
    expect(pictureOf(up)?.recipe).toEqual({ ...recipe, plugins: damaged, creation: { transparent: false, snapback: 'off' } })
  })

  it('reports only the colors beyond the old palette limits, keeping the boxes, lettering and rest of the style usable', () => {
    const palette = Array.from({ length: 17 }, (_, i) => `#${String(i).padStart(6, '0')}`)
    const box = { ...regions[0]!, palette: palette.slice(0, 7) }
    const creation = { style: { ...style, palette }, regions: [box] }
    const a = card('a', { recipe: { ...recipe, creation } })
    const down = downgrade({ ...plain, document: { nodes: { a }, edges: {} } }, 6)
    expect(down.lost.sort()).toEqual(['1 个超出上限的全图颜色', '2 个超出上限的区域颜色'])
    expect(pictureOf(migrate(down.file))?.recipe?.creation).toEqual({
      style: { ...style, palette: palette.slice(0, 16) },
      regions: [{ ...box, palette: palette.slice(0, 5) }],
    })
  })
})

it('retains ordinary audio and recordings on rollback, but never lets an old app rerun a bound reading as sound', () => {
  const audio = { ...recipe, output: 'audio', prompt: '风声', model: 'reader' }
  const reading = { ...audio, speech: { backend: 'desk', plugin: 'tts' } }
  const take = { asset: asset(8, 'wav'), width: 1024, height: 256, kind: 'audio', duration: 1.5, liked: true }
  const made = { recipe: reading, inputs: [], at: 1 }
  const old = { ...take, asset: asset(9, 'wav'), made: { ...made, recipe: audio } }
  const params = { name: '对白', size: 256, current: 0, recipe: reading, results: [{ ...take, made }, old] }
  const a = { id: 'a', type: IMAGE, position: { x: 0, y: 0 }, params }
  const b = { ...a, id: 'b', params: { ...params, recipe: audio, results: [old] } }
  const original = { ...plain, document: { nodes: { a, b }, edges: {} } }
  const down = downgrade(original, 11)
  expect(down.lost).toEqual([expect.stringContaining('配音参数和引擎绑定'), expect.stringContaining('配音生成记录和引擎绑定')])
  const up = migrate(down.file)
  const doc = up['document'] as ProjectDocument
  expect(doc.nodes['b']).toEqual(b)
  expect(readImage(doc.nodes['a'])).toMatchObject({ recipe: null, results: [take, old] })
  expect(readImage(doc.nodes['a'])!.results[0]!.made).toBeUndefined()
  expect(readImage(doc.nodes['b'])!.recipe?.speech).toBeUndefined()
  expect(downgrade(original, 10).lost).toEqual(down.lost)
  expect(() => migrate({ ...original, version: 11 })).toThrow('配音数据')
  expect(() =>
    downgrade({ ...plain, document: { nodes: { a: { ...a, params: { ...params, recipe: { ...reading, speech: {} } } } } } }, 11),
  ).toThrow('配音数据')
})

const placed = { name: '船', position: [1, 0, 0], rotation: [5, 20, 0], scale: 0.8 }
const paint = { color: '#AABBCC', roughness: 0, metalness: 0.7, relief: 0.2 }

it('keeps the selected edit, all variants and their costs when rolling back the protection on a turn’s choices', () => {
  const { nodes, edges } = plain['document'] as ProjectDocument
  const made = { input: asset(2), step: adjust, at: 42, kept: true, cost: { amount: 0.5, currency: 'CNY' } }
  const chosen = picture(4, made)
  const earlier = picture(5, { ...made, at: 12 })
  const outputsNow = { s: { ...chosen, variants: [chosen, earlier] } }
  const a = { ...nodes['a']!, params: { ...nodes['a']!.params, outputs: outputsNow } }
  const file = { ...plain, document: { nodes: { ...nodes, a }, edges } }
  const old = downgrade(file, 13)
  expect(old.lost).toEqual(['1 个编辑步骤的撤销保护（保留现有结果，旧版再次预览时可能清除旧结果）'])
  const { kept: _, ...paid } = made
  const expected = picture(4, paid)
  const outputs = { s: { ...expected, variants: [expected, picture(5, { ...paid, at: 12 })] } }
  expect((old.file['document'] as ProjectDocument).nodes['a']!.params['outputs']).toEqual(outputs)
  expect(migrate(old.file)).toEqual({ ...old.file, version: FORMAT })
  expect(outputsNow.s.variants.map((v) => v.made)).toEqual([made, { ...made, at: 12 }])
})

describe('3D scenes in format 13', () => {
  const image = { kind: 'image' as const, ...picture(1) }
  const model = { ...image, asset: asset(2), mesh: asset(3, 'glb') }
  const second = { ...image, asset: asset(4), mesh: asset(5, 'glb') }
  const render = { ...image, asset: asset(6), mesh: asset(7, 'glb'), liked: true }
  const scene = (objects: object[]) => ({
    ...recipe,
    creation: { studio: { spec: { ...newScene(), objects }, media: [model, second, image] } },
  })
  const fileOf = (current: object, results: object[]) => {
    const params = { name: '船', size: 256, current: 0, recipe: current, results }
    return { ...plain, document: { nodes: { a: { id: 'a', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} } }
  }
  const withHistory = (current: object) => fileOf(current, [{ ...render, made: { recipe: current, inputs: [], at: 3 } }])

  it.each([11, 12])('preserves the look of format %i, marking only the texture that replaced the entire surface', (version) => {
    const withTexture = (extra: object) =>
      scene([
        { ...placed, material: paint },
        { ...placed, material: { ...paint, texture: 2, ...extra } },
      ])
    const old = { ...withHistory(withTexture({})), version }
    const current = migrate(old)
    expect(current).toEqual(withHistory(withTexture({ replaceSurface: true })))
    expect(pictureOf(current)?.recipe).toEqual(withTexture({ replaceSurface: true }))
    expect(downgrade(current, version)).toEqual({ file: old, lost: [] })
  })

  it('keeps every model, manual transform and explicit channel on live and historical scenes when going back to 12', () => {
    const { metalness: _metalness, ...first } = paint
    const { roughness: _roughness, ...other } = paint
    const current = scene([
      { ...placed, autoLevel: true, material: first },
      { ...placed, autoLevel: false, material: { ...other, texture: 2 } },
    ])
    const old = scene([
      { ...placed, material: { ...first, metalness: 0 } },
      { ...placed, material: { ...other, texture: 2, roughness: 0.6 } },
    ])
    const down = downgrade(withHistory(current), 12)
    expect(down.file).toEqual({ ...withHistory(old), version: 12 })
    expect(down.lost).toEqual([
      expect.stringMatching(/^2 .*自动调平/),
      expect.stringMatching(/^2 .*金属度/),
      expect.stringMatching(/^2 .*粗糙度/),
      expect.stringMatching(/^2 .*换贴图/),
    ])
    expect(pictureOf(migrate(down.file))?.results[0]?.mesh).toBe(render.mesh)
  })

  it.each(['trellis2', 'pixal3d'] as const)('keeps %s models but offers no way to rerun them as TripoSR in 12', (engine) => {
    const old = { ...recipe, creation: { studio: studioDefault('model3d', image) } }
    const current = { ...recipe, model: `studio:${engine}`, creation: { studio: studioDefault('model3d', image, engine) } }
    const earlier = { ...model, made: { recipe: old, inputs: [], at: 1 } }
    const results = [{ ...render, made: { recipe: current, inputs: [], at: 2 } }, earlier, second]
    const down = downgrade(fileOf(current, results), 12)
    expect(down.lost).toEqual([expect.stringMatching(/1024.*旧版无法重跑/), expect.stringMatching(/1024.*保留预览和模型/)])
    expect(pictureOf(migrate(down.file))).toMatchObject({ recipe: null, results: [render, earlier, second] })
    expect(pictureOf(down.file)?.results[0]?.made).toBeUndefined()
    expect(pictureOf(downgrade(fileOf(old, results), 12).file)?.recipe).toEqual(old)
  })
})

it('keeps 3D previews and compatible attachments in format 10 but removes models and every way of rerunning their recipes', () => {
  const image = { kind: 'image' as const, ...picture(1) }
  const modelRecipe = { ...recipe, creation: { studio: studioDefault('model3d', image) } }
  const preview = { ...image, asset: asset(2) }
  const model = { ...preview, mesh: asset(3, 'glb') }
  const studio = studioDefault('scene3d', model)
  const spec = { ...studio.spec, objects: [{ ...placed, material: paint }], output: 'video' }
  const sceneRecipe = { ...recipe, output: 'video', creation: { studio: { ...studio, spec } } }
  const video = {
    kind: 'video',
    asset: asset(4, 'webm'),
    poster: asset(5),
    width: 768,
    height: 768,
    fps: 12,
    duration: 3,
    liked: true,
    extras: [image, preview],
    studioData: { words: [{ text: '船', start: 0, end: 1 }] },
  }
  const earlier = picture(7, { recipe, inputs: [], at: 1 })
  const results = [
    earlier,
    { ...model, made: { recipe: modelRecipe, inputs: [], at: 2 } },
    { ...video, mesh: asset(6, 'glb'), made: { recipe: sceneRecipe, inputs: [], at: 3 } },
    { ...preview, mesh: asset(8, 'glb') },
  ]
  const a = { id: 'a', type: IMAGE, position: { x: 0, y: 0 }, params: { name: '船', size: 200, current: 2, recipe: sceneRecipe, results } }
  const draft = { ...a, id: 'draft', params: { ...a.params, current: 0, recipe: modelRecipe, results: [] } }
  const original = { ...plain, document: { nodes: { a, draft }, edges: {} } }
  const official = { ...original, version: 11 }
  expect(migrate(official)).toEqual(original)
  expect(downgrade(original, 11)).toEqual({ file: official, lost: [] })
  const { file, lost } = downgrade(original, 10)
  expect(lost).toEqual([
    `1 张「${studioTitle.scene3d}」卡片的参数和输入素材（旧版无法重跑）`,
    `1 条「${studioTitle.model3d}」生成记录（保留成品，无法复用参数）`,
    '3 份可复用的 3D 模型引用（保留渲染成品，恢复备份前请勿清理未使用的文件）',
    `1 条「${studioTitle.scene3d}」生成记录（保留成品，无法复用参数）`,
    `1 份「${studioTitle.model3d}」草稿（旧版只能保留空卡片）`,
  ])
  const doc = file['document'] as ProjectDocument
  expect(doc.nodes['a']?.params).toEqual({ ...a.params, recipe: null, results: [earlier, preview, video, preview] })
  expect(readImage(doc.nodes['draft'])).toMatchObject({ recipe: null, results: [] })
  expect(pictureOf(migrate(file))?.results[2]).toEqual(video)
  const older = downgrade(original, 6)
  expect(older.lost).toEqual([...lost, '1 份台词时码', '2 份附加素材引用（恢复备份前请勿清理未使用的文件）'])
  const { studioData: _data, extras: _extras, ...render } = video
  expect(pictureOf(migrate(older.file))?.results).toEqual([earlier, preview, render, preview])
})

describe('local studio operations in format 10', () => {
  const image = { kind: 'image' as const, ...picture(1) }
  const second = { ...image, asset: asset(2) }
  const video = { ...image, kind: 'video' as const, asset: asset(3, 'webm'), poster: asset(4), duration: 2, fps: 23.976 }
  const audio = { ...image, kind: 'audio' as const, asset: asset(5, 'wav'), duration: 2 }
  const card = (id: string, params: object) => ({ id, type: IMAGE, position: { x: 0, y: 0 }, params })

  it.each<[Studio['spec'], string, StudioMedia[], StudioMedia]>([
    [{ kind: 'ink', style: 1 }, '智能提线', [image], second],
    [{ kind: 'pins', mode: 'points', size: 0.2, opacity: 1, points: [{ x: 0, y: 0 }] }, '多点追踪', [video], video],
    [{ kind: 'vector' }, '矢量化', [image], second],
    [{ kind: 'align', transcript: '私密原文', language: 'zh' }, '台词对齐', [video], audio],
    [{ kind: 'voice', description: '清亮', language: 'zh' }, '声音设计', [], audio],
    [{ kind: 'grade', strength: 0.9 }, '参考调色', [video, image], video],
    [{ kind: 'tryon', category: 'tops', photo: 'flat-lay', steps: 30, free: true }, '虚拟试衣', [image, second], image],
    [{ kind: 'matte', background: 'transparent', color: '#ffffff' }, '人像精抠', [video, image], video],
    [{ kind: 'clean', grow: 4, window: 30, scale: 0.5 }, '视频消除', [video, image], video],
    [{ kind: 'manga', names: [], ocr: true }, '漫画拆解', [image], second],
    [{ kind: 'tween', count: 2, fps: 12 }, '线稿补间', [image, second], video],
    [{ kind: 'keyer', hint: 'none', lowMemory: true }, '绿幕抠像', [video], video],
  ])('removes both ways to rerun %j in format 9, keeping the file and earlier settings', (spec, title, media, output) => {
    const next = { ...recipe, creation: { studio: { spec, media } }, output: output.kind }
    const earlier = picture(6, { recipe, inputs: [], at: 1 })
    const made = { recipe: next, inputs: [], at: 2 }
    const params = { name: '渡轮', size: 200, current: 0, recipe: next, results: [] }
    const results = [earlier, { ...output, liked: true, made }, { ...output, made: { ...made, at: 3 } }]
    const a = card('a', { ...params, current: 1, results })
    const original = { ...plain, document: { nodes: { a, draft: card('draft', params) }, edges: {} } }
    expect(pictureOf(original)?.results[1]?.made?.recipe).toEqual(next)
    const { file, lost } = downgrade(original, 9)
    expect(lost).toEqual([
      `1 张「${title}」卡片的参数${media.length ? '和输入素材' : ''}（旧版无法重跑）`,
      `2 条「${title}」生成记录（保留成品，无法复用参数）`,
      `1 份「${title}」草稿（旧版只能保留空卡片）`,
    ])
    const doc = file['document'] as ProjectDocument
    expect(readImage(doc.nodes['a'])).toMatchObject({ recipe: null, current: 1, results: [earlier, { ...output, liked: true }, output] })
    expect(
      readImage(doc.nodes['a'])
        ?.results.slice(1)
        .map((r) => r.made),
    ).toEqual([undefined, undefined])
    expect(runBlocker(doc, 'draft', NOTHING_OFFERED)).toBe('导入的图片不需要生成')
  })

  it('removes only format 10 analysis even on detached results, keeping older analysis and ordered attachments until format 8', () => {
    const old = { lines: [{ text: '船', box: [0, 0, 1, 1], score: 1 }] }
    const art = {
      width: 10,
      height: 10,
      paths: [{ d: 'M 0 0 L 1 1', stroke: '#000000', fill: 'none', weight: 1, opacity: 1, rule: 'evenodd' }],
    }
    const words = [{ text: '台词', start: 0, end: 1 }]
    const pages = [{ panels: [], characters: [], dialogue: [] }]
    const extras = [second, image]
    const results = [
      { ...image, studioData: { ...old, art } },
      { ...audio, studioData: { words } },
      { ...video, studioData: { pinFrames: [[[0, 0, true]]] } },
      { ...image, studioData: { lut: 'A'.repeat(39304) } },
      { ...image, studioData: { pages }, extras },
    ]
    const params = { name: '素材', size: 200, current: 4, recipe, results }
    const a = card('a', params)
    const original = { ...plain, document: { nodes: { a }, edges: {} } }
    const { file, lost } = downgrade(original, 9)
    expect(lost).toEqual(['1 份可编辑矢量图', '1 份台词时码', '1 组多点追踪轨迹', '1 份调色查找表', '1 份漫画分格与对白'])
    expect(pictureOf(file)?.results).toEqual([{ ...image, studioData: old }, audio, video, image, { ...image, extras }])
    expect(downgrade(original, 8).lost).toEqual([...lost, '1 份文字识别与校对结果', '2 份附加素材引用（恢复备份前请勿清理未使用的文件）'])
  })
})

it('leaves a new studio draft as an empty card in format 8, never a plain text generation on the same model', () => {
  const image = { ...picture(1), kind: 'image' }
  const studio = { spec: { kind: 'fusion', roles: ['主角', '场景'] }, media: [image, { ...image, asset: asset(2) }] }
  const params = { name: '渡轮', size: 200, current: 0, results: [], recipe: { ...recipe, model: 'klein', creation: { studio } } }
  const a = { id: 'a', type: IMAGE, position: { x: 0, y: 0 }, params }
  const { file, lost } = downgrade({ ...plain, document: { nodes: { a }, edges: {} } }, 8)
  expect(lost).toEqual(['1 份「多图角色设定」草稿（旧版只能保留空卡片）'])
  const doc = file['document'] as ProjectDocument
  expect(readImage(doc.nodes['a'])).toMatchObject({ recipe: null, results: [], name: '渡轮' })
  expect(runBlocker(doc, 'a', NOTHING_OFFERED)).toBe('导入的图片不需要生成')
})

it('strips the new recipe and private recognition records from format 8, not the image, likes or earlier settings', () => {
  const media = [{ ...picture(1), kind: 'image' }]
  const studio = { spec: { kind: 'ocr', expected: '私人原文' }, media }
  const next = { ...recipe, creation: { studio } }
  const earlier = picture(1, { recipe, inputs: [], at: 1 })
  const read = { ...picture(1, { recipe: next, inputs: [], at: 2 }), liked: true }
  const studioData = { lines: [{ box: [0, 0, 1, 1], text: '识别结果', score: 0.9 }] }
  const params = { name: '校对', size: 200, current: 1, recipe: next, results: [earlier, { ...read, studioData }] }
  const a = { id: 'a', type: IMAGE, position: { x: 0, y: 0 }, params }
  const { file, lost } = downgrade({ ...plain, document: { nodes: { a }, edges: {} } }, 8)
  expect(lost).toEqual([
    '1 张「文字校对」卡片的参数和输入素材（旧版无法重跑）',
    '1 条「文字校对」生成记录（保留成品，无法复用参数）',
    '1 份文字识别与校对结果',
  ])
  expect((file['document'] as ProjectDocument).nodes['a']!.params).toEqual({
    ...params,
    recipe: null,
    results: [earlier, { ...picture(1), liked: true }],
  })
})

const { id: cutId, ...empty } = emptyCut('cut-1')
const cutKey = `cut/episode-2/${cutId}`
const source = { asset: asset(1), kind: 'image', name: '灯塔' }
const clip = { id: 'c', source, inFrame: 0, frames: 72, speed: 1, fit: 'cover', volume: 1, transition: 'cut', transitionFrames: 0 }
const sound = {
  id: 's',
  start: ['c', 2],
  frames: 24,
  track: 'dialogue',
  inFrame: 0,
  volume: 1,
  fadeIn: 0,
  fadeOut: 0,
  source: { asset: asset(2, 'wav'), kind: 'audio', name: '船笛' },
}
const caption = { id: 't', start: ['s', 0], frames: 24, text: '航行', soundId: 's' }
const base = { ...empty, created: 1, clips: [clip], sounds: [sound], captions: [caption] }
const review = {
  cutId,
  created: 3,
  time: 1,
  text: '视线反了',
  author: '小派',
  assignee: '',
  status: 'changed',
  clip: { id: 'c', time: 1 },
}
const output = {
  cutId,
  name: '成片',
  created: 1,
  frames: 24,
  fps: 24,
  audio: true,
  black: [],
  video: { asset: asset(3, 'mp4'), kind: 'video', name: '成片', fps: 29.97 },
  stills: [source, source, source],
}
const record = (id: string, params: object) => ({ id, type: id.split('/')[0]!, position: { x: 0, y: 0 }, params })
const project = (params: object, others: object = {}) => ({
  ...plain,
  document: { nodes: { [cutKey]: record(cutKey, params), ...others }, edges: {} },
})

describe('editing records in format 12', () => {
  const overlay = { ...clip, id: 'layer', name: '灯塔', lane: 2, start: 10 }
  const grade = { exposure: 0.5, temperature: 0, contrast: 1, saturation: 1 }
  const spatial = { pan: 0.2, distance: 0.5 }
  const effects = [{ type: 'sharpen', amount: 0.5 }]
  const adjustment = { id: 'a', name: '锐化', start: 2, frames: 12, effects }
  const marker = { id: 'mark', name: '开始', kind: 'marker', start: 0, frames: 1 }

  it.each([6, 7, 8, 9, 10, 11])('preserves an official format %i cut and leaves a compatible file alone on rollback', (version) => {
    const old = { ...project(base), version }
    expect(migrate(old)).toEqual(project(base))
    expect(downgrade(migrate(old), version)).toEqual({ file: old, lost: [] })
    expect(downgrade(old, 11)).toEqual({ file: old, lost: [] })
  })

  it.each([
    [7, { overlays: [overlay], captionStyle: { size: 5 } }],
    [8, { clips: [{ ...clip, grade, protected: true }] }],
    [9, { sounds: [{ ...sound, retime: { reverse: true } }] }],
    [10, { captions: [{ ...caption, positions: [{ frame: 0, x: 0.2, y: 0.8 }] }] }],
  ] as const)('recognizes experimental format %i by its editing fields, not the number', (version, additions) => {
    const current = project({ ...base, ...additions })
    const old = { ...current, version }
    expect(migrate(old)).toEqual(current)
    expect(readFilm(current.document.nodes).unreadable).toEqual([])
    const rollback = downgrade(current, 11)
    expect(rollback.file).toEqual({ ...project(base), version: 11 })
    expect(downgrade(old, 11)).toEqual(rollback)
  })

  it.each([{ version: 2 }, { id: 'cut/episode-2/other' }, { type: 'image' }])(
    'refuses ambiguous editing records (%j) rather than replacing them with an older cut',
    (change) => {
      const node = { ...record(cutKey, { ...base, overlays: [overlay] }), ...change }
      const current = { ...plain, document: { nodes: { [cutKey]: node }, edges: {} } }
      expect(() => migrate({ ...current, version: 7 })).toThrow('无法确认项目中的剪辑数据')
      expect(() => downgrade(current, 11)).toThrow('无法确认项目中的剪辑数据')
    },
  )

  it.each([1, 2, 3, 4, 5])('refuses a cut in format %i before films were introduced', (version) => {
    expect(() => migrate({ ...project(base), version })).toThrow('项目格式与剪辑数据不符')
  })

  it.each([6, 11])('refuses to guess when format %i contains records neither writer could have saved there', (version) => {
    const unknown = { ...project({ ...base, overlays: [overlay] }), version }
    expect(() => migrate(unknown)).toThrow('项目格式与剪辑数据不符')
    expect(() => downgrade(unknown, 5)).toThrow('项目格式与剪辑数据不符')
  })

  it('moves legacy designs on experimental cards and their generations without changing a studio recipe or plugin node', () => {
    const plugins = { 'picreation.backend-ncnn': { transparent: true, tile: 4 } }
    const oldRecipe = { ...recipe, plugins }
    const studio = studioDefault('model3d', { kind: 'image', ...picture(2) })
    const design = { ...recipe, creation: { studio }, plugins }
    const a = (r: object) => ({
      ...record('a', { recipe: r, results: [picture(1, { recipe: r }), picture(2, { recipe: design })] }),
      type: IMAGE,
    })
    const plugin = { ...record('tool', { overlays: 'other', direction: true }), type: 'acme/tool' }
    const old = project({ ...base, chapters: [marker] }, { a: a(oldRecipe), plugin })
    const revised = { ...recipe, creation: { transparent: true }, plugins: { 'picreation.backend-ncnn': { tile: 4 } } }
    expect(migrate({ ...old, version: 10 })).toEqual(project({ ...base, chapters: [marker] }, { a: a(revised), plugin }))
    const official = project(base, { a: a(oldRecipe), plugin })
    expect(migrate({ ...official, version: 10 })).toEqual(official)
  })

  it('keeps fixed media, timing, speed, links and title text, reporting losses on every track separately', () => {
    const key = { frame: 0, volume: 0.2 }
    const next = { frame: 12, volume: 1 }
    const transform = { x: 0.1, y: -0.1, scale: 1, rotation: 0, opacity: 1 }
    const mask = { shape: 'ellipse', x: 0.5, y: 0.5, width: 1, height: 1, keys: [{ frame: 12, x: 0.3, y: 0.4 }] }
    const template = { id: 'intro', source: 'other', part: 'intro' }
    const master = { gain: 2, denoise: true, enhance: false, duck: [key, next] }
    const picture = { ...clip, source: output.video, inFrame: 5, speed: 1.25, zoom: 2, panX: 0.2 }
    const linked = { ...sound, speed: 0.75 }
    const title = { id: 'h', text: '海边', start: 0, frames: 24 }
    const current = project({
      ...base,
      clips: [
        {
          ...picture,
          group: 'all',
          transform,
          keyframes: [{ ...key, ease: 'smooth' }, next],
          protected: true,
          grade,
          effects: [{ type: 'mask', mask }],
          retime: { reverse: true, phase: 0.5 },
          transition: 'match',
          transitionFrames: 12,
          template,
          spatial,
        },
      ],
      overlays: [{ ...overlay, effects, blend: 'screen', retime: { freeze: true }, template, spatial, source: picture.source }],
      sounds: [
        {
          ...linked,
          lane: 2,
          group: 'all',
          master,
          keyframes: [{ ...key, curves: { volume: ['in', 0.2, 0.7] } }, next],
          retime: { curve: [{ frame: 0, speed: 2 }], preservePitch: false },
          spatial: { pan: 0, distance: 0, keys: [{ frame: 6, ...spatial }] },
        },
      ],
      captions: [
        { ...caption, animation: { type: 'highlight' }, timings: [{ from: 0, to: 2, start: 0, end: 20 }] },
        { ...title, lane: 1, style: { color: '#FFF0BE' }, animation: { type: 'credits' }, positions: [{ frame: 0, x: 0.2, y: 0.8 }] },
      ],
      chapters: [{ id: 'a', kind: 'chapter', name: '出海', start: 0, frames: 60 }, marker],
      templateLinks: [{ ...template, sourceCut: 'source', items: ['c', 'layer'], stamp: 'x'.repeat(43) }],
      direction: '缓慢推进',
      memory: [{ key: '灯塔', value: '外墙红色' }],
      cast: [{ speaker: '船长', model: 'speech', voice: 'deep' }],
      adjustments: [adjustment],
      effectPresets: [{ name: '锐化', effects }],
      captionStyle: { font: 'mono' },
    })
    const { file, lost } = downgrade(current, 11)
    expect(file).toEqual({ ...project({ ...base, clips: [picture], sounds: [linked], captions: [caption, title] }), version: 11 })
    expect(lost.toSorted()).toEqual(
      [
        '1 个叠加画面片段',
        '1 个调整图层',
        '1 个效果预设',
        '1 个带遮罩的画面效果',
        '1 个画面效果',
        '1 个片段的混合模式',
        '1 个片段的倒放',
        '1 个片段的定格',
        '1 个片段的亚帧偏移',
        '1 个片段的变调设置',
        '1 条变速曲线',
        '1 个转场（改为硬切）',
        '1 个标题动画',
        '1 个字幕动画',
        '1 个章节',
        '1 个标记',
        '1 份导演意图',
        '1 条创作记忆',
        '1 个角色的配音设置',
        '1 条跨集模板关联',
        '2 个片段的模板标记',
        '3 个片段的空间声像',
        '1 段文字的逐词时间',
        '1 段文字的位置关键帧',
        '1 个片段的保护',
        '1 个片段的调色',
        '1 个片段的声音处理',
        '2 个片段的关键帧缓动',
        '1 套默认字幕样式',
        '2 个片段的编组',
        '1 个片段的画面变换',
        '2 个片段的关键帧',
        '1 段声音的独立轨道',
        '1 个标题的独立轨道（文字保留为字幕）',
        '1 个字幕样式',
      ].sort(),
    )
    expect(downgrade(current, 7).lost).toEqual([...lost, '1 处影片素材的原始帧率（保留剪辑和导出帧率）'])
  })

  it('does not count neutral controls as a loss or flatten a supported dissolve', () => {
    const old = { ...clip, transition: 'dissolve', transitionFrames: 8 }
    const retime = { reverse: false, freeze: false, preservePitch: true, phase: 0 }
    const current = project({ ...base, clips: [{ ...old, effects: [], blend: 'normal', retime }], adjustments: [], effectPresets: [] })
    expect(downgrade(current, 11)).toEqual({ file: { ...project({ ...base, clips: [old] }), version: 11 }, lost: [] })
  })

  const board = [{ id: 's1', frames: 24 }]
  const before = { ...empty, created: 0, board, clips: boardClips(board) }
  const graded = (fields: object) => ({ clips: [{ ...before.clips[0], ...fields }] })
  const transition = (kind: string) => graded({ transition: kind, transitionFrames: 6 })
  it.each([
    ['push', transition('push'), '个推拉转场'],
    ['pull', transition('pull'), '个推拉转场'],
    ['wipe', transition('wipe'), '个转场（改为硬切）'],
    ['zoom', transition('zoom'), '个转场（改为硬切）'],
    ['blur', transition('blur'), '个转场（改为硬切）'],
    ['flash', transition('flash'), '个转场（改为硬切）'],
    ['match', transition('match'), '个转场（改为硬切）'],
    ['grade', graded({ grade }), '个片段的调色'],
    ['spatial key', graded({ spatial }), '个片段的空间声像'],
    ['adjustment', { adjustments: [adjustment] }, '个调整图层'],
    ['marker', { chapters: [marker] }, '个标记'],
  ] as const)('does not resume following the storyboard when the only edit lost is a %s', (_, edit, loss) => {
    const { file, lost } = downgrade(project({ ...before, ...edit }), 11)
    expect(file).toEqual({ ...project({ ...before, edited: true }), version: 11 })
    expect(lost).toEqual([`1 ${loss}`])
  })

  it('keeps overlay-only footage in the bin once, without replacing an existing material or losing the original frame rate', () => {
    const existing = `material/${output.video.asset}`
    const card = record(existing, { source, tags: [], collection: '', origin: '导入', created: 1 })
    const layer = { ...overlay, source: output.video }
    const current = project({ ...empty, created: 0, overlays: [layer, { ...layer, id: 'second' }] }, { [existing]: card })
    const { file, lost } = downgrade(current, 11)
    const { nodes } = file['document'] as ProjectDocument
    expect(nodes[existing]).toEqual(card)
    const { film, unreadable } = readFilm(nodes)
    expect(unreadable).toEqual([])
    expect(film.episodes.find((episode) => episode.id === 'episode-2')?.cuts[0]).toMatchObject({ edited: true, clips: [] })
    expect(film.materials.map((m) => m.source)).toEqual([output.video, source])
    expect(lost).toEqual(['2 个叠加画面片段'])
  })

  it.each(['wardrobe', 'space', 'anatomy', 'motion', 'flicker', 'story', 'direction', 'gaze'])(
    'keeps the anchored review but removes its %s finding and the private preferences',
    (code) => {
      const key = 'review/episode-2/note'
      const finding = { code, item: 'c', ignored: true, itemFile: source.asset, referenceFile: asset(8) }
      const pref = record('preference/a', { kind: 'look', text: '暖色' })
      const current = project(base, { [key]: record(key, { ...review, finding }), [pref.id]: pref })
      expect(migrate({ ...current, version: 10 })).toEqual(current)
      const { file, lost } = downgrade(current, 11)
      const { nodes } = file['document'] as ProjectDocument
      expect(nodes[key]).toEqual(record(key, review))
      expect(nodes[pref.id]).toBeUndefined()
      expect(readFilm(nodes).film.materials.map((m) => m.source.asset)).toEqual([asset(8)])
      expect(lost).toEqual(['1 条批注的检查信息', '1 条创作偏好'])
    },
  )

  it('keeps exported media, subtitles and compatible warnings, not output settings or new visual checks', () => {
    const key = 'export/episode-2/movie'
    const old = { ...output, subtitles: '原文', warnings: [{ code: 'black', message: '黑场' }] }
    const warnings = [...old.warnings, { code: 'subject-crop', message: '主体裁切' }, { code: 'visual-unchecked', message: '未检查' }]
    const current = project(base, { [key]: record(key, { ...old, range: { start: 12, end: 36 }, quality: 'high', warnings }) })
    expect(migrate({ ...current, version: 7 })).toEqual(current)
    expect(downgrade(current, 11)).toEqual({
      file: { ...project(base, { [key]: record(key, old) }), version: 11 },
      lost: ['1 条导出记录的范围或画质设置', '2 条导出画面检查提示'],
    })
  })
})

it('drops only film source frame rates for format 7, leaving the cut, export, picture and plugin rates intact', () => {
  const old = { asset: asset(9, 'mp4'), kind: 'video', name: '画面', duration: 4 }
  const video = { ...old, fps: 29.97 }
  const still = { asset: asset(8), kind: 'image', name: '封面' }
  const { source: _file, inFrame: _start, ...own } = sound
  const records = (source: typeof old, cover: typeof still & { fps?: number }) => ({
    material: { type: 'material', params: { source } },
    entity: { type: 'entity', params: { revisions: [{ references: [source, still] }, { references: [source] }] } },
    [cutKey]: record(cutKey, {
      ...base,
      clips: [{ ...clip, source }, ...boardClips([{ id: 'shot', frames: 24 }])],
      sounds: [
        { ...sound, source },
        { ...own, id: 'own', start: ['shot', 0, 'picture', 'own'] },
      ],
    }),
    'export/e/x': record('export/e/x', { ...output, fps: 30, video: source, stills: [cover, still, still] }),
    picture: { type: IMAGE, params: { recipe, results: [video] } },
    plugin: { type: 'acme.example/picture', params: { source: video } },
  })
  const nodes = records(video, { ...still, fps: 24 })
  const { file, lost } = downgrade({ ...plain, document: { nodes, edges: {} } }, 7)
  expect(file['document']).toEqual({ nodes: records(old, still), edges: {} })
  expect(lost).toEqual(['7 处影片素材的原始帧率（保留剪辑和导出帧率）'])
})

it('takes away every record of a film on the way to format 5, saying how many of each are lost', () => {
  const ids = [
    ...['story/episode-1', 'story/episode-2', 'episode/episode-1', 'episode/episode-2', 'story-version/episode-1/v1'],
    ...['cut/episode-1/cut-1', 'shot/episode-1/s1', 'review/episode-1/r1', 'export/episode-1/x1'],
    ...['suggestion/episode-1/g1', 'story-request/episode-1', 'entity/lin', 'material/pier'],
  ]
  const { fps: _fps, ...video } = output.video
  const params: Record<string, object> = { cut: base, review, export: { ...output, video } }
  const film = Object.fromEntries(ids.map((id) => [id, record(id, params[id.split('/')[0]!] ?? {})]))
  const { nodes, edges } = plain['document'] as ProjectDocument
  const { file, lost } = downgrade({ ...plain, document: { nodes: { ...nodes, ...film }, edges } }, 5)
  expect(file['document']).toEqual({ nodes, edges })
  expect(lost).toEqual([
    ...['2 份剧本与分镜', '1 个剪辑', '1 个设定', '1 个素材', '2 个剧集', '1 个镜头', '1 条批注'],
    ...['1 个剧本版本', '1 个分镜建议', '1 个分镜请求', '1 条导出记录'],
  ])
})

it('keeps, down to format 5, the results of the run a step shows, and says how many of its other runs are lost', () => {
  const { nodes, edges } = plain['document'] as ProjectDocument
  const result = (n: number, at: number, seed: number) => ({ ...picture(n), made: { input: asset(2), step: adjust, seed, at } })
  const variants = [result(6, 9, 6), result(4, 5, 4), result(5, 5, 5)]
  const a = { ...nodes['a']!, params: { ...nodes['a']!.params, outputs: { s: { ...result(4, 5, 4), variants } } } }
  const { file, lost } = downgrade({ ...plain, document: { nodes: { ...nodes, a }, edges } }, 5)
  const kept = (file['document'] as ProjectDocument).nodes['a']?.params['outputs']
  const run = [
    { ...picture(4), seed: 4 },
    { ...picture(5), seed: 5 },
  ]
  expect({ kept, lost }).toEqual({ kept: { s: { ...result(4, 5, 4), variants: run } }, lost: ['1 个编辑步骤的旧结果'] })
})

it('keeps, down to format 5, the result a step’s present settings made, though another was chosen or made since', () => {
  const { nodes, edges } = plain['document'] as ProjectDocument
  const other = { ...adjust, settings: { ...adjust.settings, contrast: 0.5 } }
  const result = (n: number, at: number, step: object) => ({ ...picture(n), made: { input: asset(2), step, at } })
  const [now, since] = [result(4, 5, adjust), result(6, 9, other)]
  const params = { ...nodes['a']!.params, steps: [{ id: 's', on: true, ...adjust }], outputs: { s: { ...since, variants: [since, now] } } }
  const { file } = downgrade({ ...plain, document: { nodes: { ...nodes, a: { ...nodes['a']!, params } }, edges } }, 5)
  expect((file['document'] as ProjectDocument).nodes['a']?.params['outputs']).toEqual({ s: now })
})

it('leaves out of format 5 what a tool was set to and did not run, and says so', () => {
  const { nodes, edges } = plain['document'] as ProjectDocument
  const step = { id: 's', on: true, ...adjust }
  const a = { ...nodes['a']!, params: { ...nodes['a']!.params, steps: [step, { ...step, id: 'd', on: false, draft: 'owner' }] } }
  const { file, lost } = downgrade({ ...plain, document: { nodes: { ...nodes, a }, edges } }, 5)
  expect([(file['document'] as ProjectDocument).nodes['a']?.params['steps'], lost]).toEqual([[step], ['1 个还没运行的编辑']])
})

it('gives a picture that followed its shot the shot’s words in format 5, which has no shots', () => {
  const words = { source: '', people: '', scene: '', sound: '', duration: '', references: '', imageIds: [] }
  const shot = { id: 's1', number: '1', action: '渡轮靠岸', ...words }
  const story = { title: '', script: '', shots: [shot] }
  const { nodes, edges } = plain['document'] as ProjectDocument
  const a = nodes['a']!
  const ofShot = { shotId: 's1', shotSince: 5, lastWords: true }
  const follows = { ...a, params: { ...a.params, ...ofShot, recipe: { ...recipe, prompt: '' } } }
  const film = { id: 'story/episode-1', type: 'story', position: { x: 0, y: 0 }, params: story }
  const { file } = downgrade({ ...plain, document: { nodes: { ...nodes, a: follows, [film.id]: film }, edges } }, 5)
  const { shotSince, lastWords, recipe: kept } = readImage((file['document'] as ProjectDocument).nodes['a'])!
  expect([kept?.prompt, shotSince, lastWords]).toEqual(['渡轮靠岸', undefined, undefined])
})

describe('downgrade', () => {
  it.each(below)('has a down step for every format below the current one (%i)', (to) => {
    expect(downgrade(plain, to).file.version).toBe(to)
  })

  it.each(below)('round-trips a project without lossy content down to format %i and up', (to) => {
    const { file, lost } = downgrade(plain, to)
    expect(lost).toEqual([])
    expect(meaning(migrate(file))).toEqual(meaning(plain))
  })

  it.each([
    {
      to: 5,
      params: { recipe: { ...recipe, control: { ...recipe.control, from: 'picture' } } },
      edge: 'control',
      lost: ['1 组参数的构图输入图片'],
    },
    {
      to: 2,
      params: {
        recipe: { ...recipe, output: 'video' },
        results: [
          picture(1),
          {
            kind: 'video',
            ...picture(5, { recipe: { ...recipe, output: 'video' }, inputs: [], seed: 1, cost: { amount: 1, currency: 'USD' } }),
            poster: asset(6),
          },
          { kind: 'audio', asset: asset(7, 'wav'), width: 512, height: 64, duration: 3 },
        ],
      },
      edge: 'first',
      lost: ['1 个视频结果', '1 个声音结果', '1 组视频参数', '1 条首帧或尾帧连线'],
    },
    {
      to: 1,
      params: { recipe: { ...recipe, shift: 7, control: { ...recipe.control, adapter: 'canny' } } },
      edge: 'reference',
      lost: ['1 组参数的偏移', '1 组参数的构图设置'],
    },
    {
      to: 2,
      params: { results: [picture(1, { recipe, inputs: [], seed: 1, cost: { amount: 0.04, currency: 'USD' } })] },
      edge: 'reference',
      lost: ['1 条花费记录'],
    },
  ])('says what going down to format $to drops: $lost', ({ to, params, edge, lost }) => {
    const nodes = plain['document'] as { nodes: Record<string, NodeRecord> }
    const a = nodes.nodes['a'] as NodeRecord
    const file = {
      ...plain,
      document: {
        nodes: { ...nodes.nodes, a: { ...a, params: { ...a.params, current: 0, ...params } } },
        edges: { e: { id: 'e', from: { node: 'b', port: 'image' }, to: { node: 'a', port: edge } } },
      },
    }
    expect(downgrade(file, to).lost.sort()).toEqual([...lost].sort())
  })

  describe('to format 4', () => {
    const { nodes, edges } = plain['document'] as ProjectDocument
    /** `plain` with a note, and text t's `words` joining picture a's prompt by `mode`; none for a line drawn before joins. */
    const joined = (mode: TextMode | undefined, words = '水彩'): RawProject => ({
      ...plain,
      document: {
        nodes: {
          ...nodes,
          a: { ...nodes['a']!, params: { ...nodes['a']!.params, ...(mode && { textMode: mode }) } },
          t: { id: 't', type: TEXT, position: { x: 0, y: 400 }, params: { name: '提示词片段 1', text: words } },
          n: { id: 'n', type: NOTE, position: { x: 400, y: 400 }, params: { name: '便签 1', text: '客户要暖色' } },
        },
        edges: { ...edges, p: { id: 'p', from: { node: 't', port: TEXT_OUT }, to: { node: 'a', port: PROMPT } } },
      },
    })
    const prompt = (file: RawProject) => {
      const doc = file['document'] as ProjectDocument
      return runRecipe(doc, 'a', readImage(doc.nodes['a'])!.recipe!).prompt
    }

    it.each<[TextMode | undefined, string]>([
      ['after', '水彩'],
      ['before', '水彩'],
      ['replace', '水彩'],
      [undefined, '水彩'],
      ['replace', '一幅{prompt}的水彩画'],
      [undefined, '一幅{prompt}的水彩画'],
    ])('leaves a picture fed by a text joining it by %s with 「%s」 drawn from the same prompt', (mode, words) => {
      const file = joined(mode, words)
      expect(prompt(downgrade(file, 4).file)).toBe(prompt(file))
    })

    it.each<[TextMode, string, string[]]>([
      ['after', '水彩', ['1 条和图片提示词拼接的连线', '1 张便签']],
      ['replace', '一幅{prompt}的水彩画', ['1 条和图片提示词拼接的连线', '1 张便签']],
      ['replace', '水彩', ['1 张便签']],
    ])('says what going down drops with a line joining by %s with 「%s」: %s', (mode, words, lost) => {
      const down = downgrade(joined(mode, words), 4)
      expect(down.lost).toEqual(lost)
      expect(Object.keys((down.file['document'] as ProjectDocument).nodes)).toEqual(['a', 'b', 't'])
    })
  })

  it('goes on showing a picture once the video it showed is dropped', () => {
    const nodes = plain['document'] as { nodes: Record<string, NodeRecord> }
    const a = nodes.nodes['a'] as NodeRecord
    const results = [picture(1), picture(2), { kind: 'video', ...picture(5), poster: asset(6) }, picture(8)]
    const file = {
      ...plain,
      document: { ...(plain['document'] as object), nodes: { a: { ...a, params: { ...a.params, results, current: 2 } } } },
    }
    const params = (downgrade(file, 2).file['document'] as { nodes: Record<string, NodeRecord> }).nodes['a']?.params
    expect(params).toMatchObject({ results: [picture(1), picture(2), picture(8)], current: 1 })
  })
})

/** The four kinds of step format 3 had, with settings of each. */
const OLD = {
  inpaint: { kind: 'inpaint', mask: asset(9), prompt: '', strength: 0.8, seed: 3 },
  outpaint: { kind: 'outpaint', pad: { left: 64, top: 0, right: 0, bottom: 0 }, prompt: '海浪', seed: null },
  upscale: { kind: 'upscale', factor: 2, strength: 0.3, seed: null },
  adjust: { kind: 'adjust', crop: { x: 0, y: 0, w: 0.5, h: 1 }, rotate: 90, flip: true, brightness: 0.1, contrast: 0, saturation: 0 },
}

/** A project of format 3 whose one picture went through `edit`, with its output current. */
function format3(edits: Record<string, unknown>[]): RawProject {
  const steps = edits.map((edit, i) => ({ id: `s${i}`, on: true, ...edit }))
  const outputs = Object.fromEntries(
    edits.map((edit, i) => [`s${i}`, { ...picture(10 + i), made: { input: asset(i === 0 ? 1 : 9 + i), edit, seed: 4, at: 5 } }]),
  )
  const params = { name: '灯塔', recipe, results: [picture(1, { recipe, inputs: [], seed: 1 })], current: 0, size: 300, steps, outputs }
  return {
    version: 3,
    app: '0.3.0',
    name: '海边',
    document: { nodes: { a: { id: 'a', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} },
  }
}
const pictureOf = (file: RawProject) => readImage((file['document'] as { nodes: Record<string, NodeRecord> }).nodes['a'])

describe('edit steps of format 3', () => {
  it.each(Object.entries(OLD))('open as steps of steps-basic and stay current: %s', (name, edit) => {
    const { kind: _, ...settings } = edit
    const p = pictureOf(migrate(format3([edit])))
    expect(p?.steps).toEqual([
      {
        id: 's0',
        on: true,
        kind: `picreation.steps-basic:${name}`,
        version: 1,
        settings: name === 'inpaint' ? { ...settings, count: 1 } : settings,
      },
    ])
    expect(stepChain(p!).map((l) => l.fresh)).toEqual([true])
  })

  it.each(Object.entries(OLD))('come back as they were from the down step: %s', (_, edit) => {
    const old = format3([edit])
    expect(downgrade(migrate(old), 3)).toEqual({ file: old, lost: [] })
  })

  it.each([
    ['as they were with one result by the model the app picks', { count: 1, model: '' }, []],
    [
      'without the count and the model they name, which it lists',
      { count: 3, model: 'sdxl' },
      ['1 个编辑步骤的数量', '1 个编辑步骤的模型'],
    ],
  ])('steps of the version that names a model come back %s', (_, added, lost) => {
    const { kind: _kind, ...settings } = OLD.outpaint
    const call = { kind: 'picreation.steps-basic:outpaint', version: 2, settings: { ...settings, ...added } }
    const file = migrate(format3([OLD.outpaint]))
    const nodes = (file['document'] as { nodes: Record<string, NodeRecord> }).nodes
    const output = { ...picture(10), made: { input: asset(1), step: call, seed: 4, at: 5 } }
    const params = { ...nodes['a']!.params, steps: [{ id: 's0', on: true, ...call }], outputs: { s0: output } }
    const down = downgrade({ ...file, document: { nodes: { a: { ...nodes['a']!, params } }, edges: {} } }, 3)
    expect(down).toEqual({ file: format3([OLD.outpaint]), lost })
  })

  it('the down step lists steps of other plugins as lost, and drops them with their outputs', () => {
    const current = migrate(format3([OLD.upscale]))
    const nodes = (current['document'] as { nodes: Record<string, NodeRecord> }).nodes
    const params = nodes['a']!.params as { steps: unknown[]; outputs: Record<string, unknown> }
    const blur = (id: string) => ({ id, on: true, kind: 'acme.tools:blur', version: 1, settings: { radius: 2 } })
    const made = { ...picture(20), made: { input: asset(10), step: { kind: 'acme.tools:blur', version: 1, settings: { radius: 2 } } } }
    const file = {
      ...current,
      document: {
        nodes: {
          a: {
            ...nodes['a']!,
            params: { ...params, steps: [...params.steps, blur('b1'), blur('b2')], outputs: { ...params.outputs, b1: made } },
          },
        },
        edges: {},
      },
    }
    const { file: down, lost } = downgrade(file, 3)
    expect(lost).toEqual(['2 个其他插件的编辑步骤'])
    expect(down).toEqual(format3([OLD.upscale]))
  })
})
