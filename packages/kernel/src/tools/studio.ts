/** Resolve the agent's handles to a frozen studio recipe. Only the ordinary generate tool may run it. */
import { equal } from '@picreation/core'
import { studioSpecSchema, studioToolSchema, type StudioSpec } from '@picreation/plugin-api'
import { z } from 'zod'
import { OWNER } from '../auth'
import { computeRefusal, localStudio, selectedOffering } from '../computeTarget'
import { nameIn } from '../plain'
import { filmId, readFilm } from '../shared/film'
import { inputEdges, ownRecipe, placeOf, readImage, studioRecipe, type Offering, type Recipe } from '../shared/image'
import { letteringOf } from '../shared/regions'
import { KernelError } from '../shared/rpc'
import { shotAt } from '../shared/shotPlaces'
import { moveSize, projectTrack, studioNeedsPrompt, studioSummary, studioTitle, type Studio } from '../shared/studio'
import { TEXT, textParamsSchema } from '../shared/text'
import { asked } from './asked'
import { hasPlaces } from './creation'
import type { EditToolsOptions } from './edit'
import { handle } from './handles'
import type { ToolContext } from './registry'
import {
  extraField,
  extraOf,
  inspected,
  measured,
  mediaField,
  requireFile,
  resultFields,
  sourceCard,
  sourceOf,
  trackedPath,
} from './studioMedia'

const fieldNames = {
  source: '原文',
  action: '动作',
  people: '人物',
  scene: '场景',
  camera: '运镜',
  sound: '声音',
  size: '景别',
  name: '名称',
  notes: '说明',
  variant: '变体',
}
const modes = {
  guide: '引导',
  strict: '保留区域外的原像素',
  light: '光源',
  background: '背景图',
  paint: '蒙版重绘',
  repair: '局部修复',
  dub: '重建声音',
}
const textSource = z
  .union([
    z.strictObject({
      shot: asked('分镜', handle('h')),
      field: asked('原文', z.enum(['source', 'action', 'people', 'scene', 'camera', 'sound', 'size']), {
        words: fieldNames,
      }),
    }),
    z.strictObject({
      setting: asked('设定', handle('b')),
      version: asked('设定版本', handle('v').optional()),
      field: asked('原文', z.enum(['name', 'notes', 'variant']), { words: fieldNames }),
    }),
    z.strictObject({ text: asked('提示词片段', handle('x')) }),
  ])
  .describe('Copy a text card or an exact field from read_film full:true. A setting defaults to its current version.')
const roleSource = z
  .strictObject({ ...resultFields, role: asked('复用第几份素材的用途', z.int().positive()) })
  .describe('Reuse a fusion or reference role by media position (from 1). Omit result for live settings.')
type TextSource = z.infer<typeof textSource | typeof roleSource>

const layoutSource = z
  .strictObject({
    layout: asked('布局卡片', handle('p')),
    result: resultFields.result,
    only: asked('仅取文字框', z.array(z.int().positive()).min(1).max(12).optional()),
  })
  .describe('Visible MOSS text boxes, top to bottom then left to right. Omit result for the live layout. only picks box numbers from 1.')
const detectedBox = z
  .union([
    z.strictObject({ ...resultFields, line: asked('识别行', z.int().positive()) }),
    z.strictObject({ ...resultFields, instance: asked('选区序号', z.int().positive()) }),
  ])
  .describe('Take a normalized box from the selected result (default current): line or instance, from 1.')

const annotation = z.getDiscriminatedOption(studioSpecSchema, 'annotate').shape
const director = z.getDiscriminatedOption(studioSpecSchema, 'direct').shape
const reference = z.getDiscriminatedOption(studioSpecSchema, 'reference').shape
const layerD = z.getDiscriminatedOption(studioSpecSchema, 'layerd').shape
const layered = z.getDiscriminatedOption(studioSpecSchema, 'layered').shape
const track = z.getDiscriminatedOption(studioSpecSchema, 'track').shape
const relight = z.getDiscriminatedOption(studioSpecSchema, 'relight').shape
const portrait = z.getDiscriminatedOption(studioSpecSchema, 'portrait').shape
const move = z.getDiscriminatedOption(studioSpecSchema, 'move').shape
const ocr = z.getDiscriminatedOption(studioSpecSchema, 'ocr').shape
const retype = z.getDiscriminatedOption(studioSpecSchema, 'retype').shape
const concept = z.getDiscriminatedOption(studioSpecSchema, 'concept').shape
const videoEdit = z.getDiscriminatedOption(studioSpecSchema, 'videoEdit').shape
const remake = z.getDiscriminatedOption(studioSpecSchema, 'remake').shape
const separate = z.getDiscriminatedOption(studioSpecSchema, 'separate').shape
const colorize = z.getDiscriminatedOption(studioSpecSchema, 'colorize').shape
const fusion = z.getDiscriminatedOption(studioSpecSchema, 'fusion').shape
const retarget = z.getDiscriminatedOption(studioSpecSchema, 'retarget').shape
const spatial = z.getDiscriminatedOption(studioSpecSchema, 'spatial').shape
const lip = z.getDiscriminatedOption(studioSpecSchema, 'lip').shape
const lettering = retype.edits.element.shape
const conform = asked(
  '允许适配视频规格',
  videoEdit.conform.describe('Only with consent: adapt to 24 fps and 32-pixel grid; pad the tail to 17*k+5 frames, then trim back.'),
)
const shot = reference.shots.element.shape
const op = <T extends z.ZodType>(field: T) => asked('创作工具', field, { words: studioTitle })
const spec = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: op(annotation.kind),
    mode: asked('模式', annotation.mode, { words: modes }),
    marks: asked(
      '批注',
      annotation.marks.describe(
        'Original image first, then references. Distinct #RRGGBB per mark. Give opposite corners for circle or start/end for arrow. Strict preserves pixels outside circles and brushes, not arrows. reference is a zero-based media index.',
      ),
      { count: '处' },
    ),
  }),
  z.strictObject({
    kind: op(director.kind),
    segments: asked(
      '关键帧之间',
      z
        .array(director.segments.element.extend({ prompt: z.union([director.segments.element.shape.prompt, textSource]) }))
        .min(1)
        .max(11)
        .describe(
          '2–12 ordered images. One segment per adjacent pair, 17*k+5 frames (22, 39, 56, …) at 24 fps, sharing boundaries, up to 60 seconds. With audio:true put one audio file last.',
        ),
      { count: '段' },
    ),
    audio: asked('使用参考音频', director.audio),
  }),
  z.strictObject({
    kind: op(reference.kind),
    subjects: asked(
      '素材用途',
      z
        .array(reference.subjects.element.extend({ role: z.union([reference.subjects.element.shape.role, textSource, roleSource]) }))
        .min(1)
        .max(15)
        .describe('One per input, zero-based index: up to 9 images then 3 videos then 3 audios. Check video/audio support first.'),
      { count: '项' },
    ),
    shots: asked(
      '分镜',
      z
        .array(
          reference.shots.element.extend({
            camera: z.union([shot.camera, textSource]),
            action: z.union([shot.action, textSource]),
            dialogue: z.union([shot.dialogue.unwrap(), textSource]).optional(),
          }),
        )
        .min(1)
        .max(12)
        .describe('In seconds, in order, no overlap. speaker is a zero-based image index with dialogue.'),
      { count: '个镜头' },
    ),
    seconds: asked('片长（秒）', reference.seconds),
  }),
  z.strictObject({
    kind: op(ocr.kind),
    expected: asked(
      '校对原文',
      z
        .union([ocr.expected.unwrap(), textSource, layoutSource])
        .optional()
        .describe('One image. Compare against these lines in reading order. Omit to read without comparison.')
        .meta({ writeOnly: true }),
    ),
  }),
  z.strictObject({
    kind: op(retype.kind),
    edits: asked(
      '改字位置',
      z
        .union([
          z
            .array(
              z.strictObject({
                box: z.union([lettering.box, detectedBox]),
                text: z.union([lettering.text, textSource]).meta({ writeOnly: true }),
              }),
            )
            .min(1)
            .max(12),
          layoutSource,
        ])
        .describe('One image. Replace 1–12 single lines at [left,top,right,bottom], or use visible MOSS text and boxes in one batch.'),
      { count: '处' },
    ),
    verify: asked('识别并核对成图', retype.verify),
    repairs: asked(
      '最多再修几次',
      retype.repairs.describe('Extra attempts only on OCR mismatch. Set 0 without verification. Inspect final lines and warnings.'),
    ),
  }),
  z.strictObject({
    kind: op(concept.kind),
    query: asked(
      '选区内容',
      concept.query.describe(
        'Translate the target to a short English noun phrase, e.g. "red umbrella". One image in, matched layers and aligned mask extras out.',
      ),
    ),
    threshold: asked('最低置信度', concept.threshold),
    limit: asked('最多选取对象数', concept.limit),
  }),
  z.strictObject({
    kind: op(videoEdit.kind),
    mode: asked(
      '模式',
      videoEdit.mode.describe('Video then matching still or video mask. For dub use the video alone; supply a prompt in every mode.'),
      { words: modes },
    ),
    invert: asked('反转蒙版', videoEdit.invert),
    grow: asked('扩张像素', videoEdit.grow),
    feather: asked('羽化像素', videoEdit.feather),
    strength: asked('重绘强度', videoEdit.strength),
    lock: asked('保留对白时间（秒）', videoEdit.lock.describe('Dub only: [start,end] in seconds for the original dialogue.')),
    conform,
  }),
  z.strictObject({
    kind: op(remake.kind),
    frames: asked(
      '关键帧',
      remake.frames.describe('Video then one edited image per frame, matching source size. Increasing zero-based indices at 24 fps.'),
    ),
    conform,
  }),
  z.strictObject({
    kind: op(separate.kind),
    visual: asked(
      '画面引导',
      separate.visual.describe(
        'Audio or video first. For visual guidance, video then a matching mask. Prompt describes the wanted sound; extra 1 is the residual.',
      ),
      { words: { none: '无', image: '静态蒙版', video: '逐帧蒙版' } },
    ),
    anchors: asked(
      '时间标记',
      separate.anchors.describe('Time spans in seconds. Mark desired sounds positive and unwanted sounds negative; [] for prompt only.'),
      { count: '段' },
    ),
  }),
  z.strictObject({
    kind: op(colorize.kind),
    closeGaps: asked('闭合线稿缺口', colorize.closeGaps),
    propagate: asked(
      '逐张传色',
      colorize.propagate.describe(
        'Colored reference, matching line drawing, then 1–12 line drawings to color. Propagate corrections to later frames.',
      ),
    ),
    corrections: asked(
      '颜色修正',
      colorize.corrections.describe('index counts target drawings from 0, x,y select a region. [] for no corrections.'),
      { count: '处' },
    ),
  }),
  z.strictObject({
    kind: op(fusion.kind),
    roles: asked(
      '参考图用途',
      z
        .array(z.union([fusion.roles.element, textSource, roleSource]))
        .min(1)
        .max(4)
        .describe('One role per image in order, e.g. face, wardrobe, background. Guides likeness, not an identity guarantee.'),
      { count: '张' },
    ),
  }),
  z.strictObject({
    kind: op(retarget.kind),
    steps: asked('采样步数', retarget.steps.describe('Character image then full-body movement video.')),
  }),
  z.strictObject({
    kind: op(spatial.kind),
    path: asked(
      '运镜',
      spatial.path.describe('2–12 different views of the same scene. Returns a video, camera matrices and one depth map per input.'),
      { words: { push: '推进', orbit: '环绕', slide: '平移' } },
    ),
    amount: asked('运镜幅度', spatial.amount),
    seconds: asked('片长（秒）', spatial.seconds),
  }),
  z.strictObject({
    kind: op(lip.kind),
    face: asked(
      '人脸框',
      z.union([lip.face, detectedBox]).describe('Video, then dubbing audio. Select the face in the video with [left,top,right,bottom].'),
    ),
    offset: asked('配音偏移（秒）', lip.offset.describe('Positive delays the new audio.')),
  }),
  z.strictObject({ kind: op(layerD.kind), layers: asked('最多拆分层数', layerD.layers) }),
  z.strictObject({
    kind: op(layered.kind),
    layers: asked('目标层数', layered.layers),
    resolution: asked('拆层分辨率', layered.resolution),
  }),
  z.strictObject({
    kind: op(track.kind),
    points: asked(
      '追踪点',
      track.points.describe(
        'One video. Mark the target positive on frame 0; add positive or negative corrections on later zero-based frames.',
      ),
      { count: '个' },
    ),
    effect: asked('效果', track.effect, {
      words: {
        mask: '蒙版',
        blur: '模糊背景',
        blurSubject: '模糊主体',
        tintSubject: '主体着色',
        tintBackground: '背景着色',
        caption: '跟随字幕',
        spotlight: '聚光',
        cutout: '透明抠像',
      },
    }),
    color: asked('颜色', track.color),
    caption: asked('跟随字幕', track.caption.describe('Single line, 1–80 characters. Required and allowed only for caption.')),
    amount: asked('效果强度或字号', track.amount.describe('Text size for caption, otherwise effect strength.')),
  }),
  z.strictObject({
    kind: op(relight.kind),
    mode: asked('模式', relight.mode.describe('RGBA foreground, plus a second image for background mode.'), { words: modes }),
    x: asked('光源横坐标', relight.x),
    y: asked('光源纵坐标', relight.y),
    color: asked('颜色', relight.color),
    strength: asked('光照强度', relight.strength),
  }),
  z.strictObject({
    kind: op(portrait.kind),
    face: asked('人脸框', portrait.face.describe('Image face: [left,top,right,bottom].')),
    driverFace: asked('驱动人脸框', portrait.driverFace.describe('Required only with an additional driver video.')),
    yaw: asked('左右转头', portrait.yaw),
    pitch: asked('抬头低头', portrait.pitch),
    roll: asked('歪头', portrait.roll),
    gazeX: asked('视线左右', portrait.gazeX.describe('Positive looks right. Defaults to 0.')),
    gazeY: asked('视线上下', portrait.gazeY.describe('Positive looks down. Defaults to 0.')),
    smile: asked('微笑', portrait.smile),
    eyes: asked('眼睛', portrait.eyes),
    mouth: asked('嘴部', portrait.mouth),
    motion: asked('驱动强度', portrait.motion),
  }),
  z.strictObject({
    kind: op(move.kind),
    steps: asked('步数', move.steps),
    tracks: asked(
      '原生轨迹',
      z
        .array(
          move.tracks.element.extend({
            points: z
              .union([move.tracks.element.shape.points, handle('p')])
              .describe(
                'Output x,y,t in [0,1] with increasing time from 0 to 1, or a p handle to project a tracking result into the center crop. Points outside the crop are clamped to its edges.',
              ),
          }),
        )
        .min(1)
        .max(8),
      { count: '条' },
    ),
  }),
])

export const studioInput = z
  .strictObject({
    extract: asked(
      '另存附加结果',
      extraField.optional().describe('Create a standalone card from a 1-based extra. Only name may accompany extract.'),
    ),
    item: asked(
      '修改卡片',
      handle('p').optional().describe('Edit this existing studio card. Omit to create a new card without touching the sources.'),
    ),
    reuse: asked(
      '复用配方',
      handle('p')
        .optional()
        .describe('Copy a studio recipe and frozen inputs. Supply new media to reuse a pose, directions or layout on other subjects.'),
    ),
    result: asked(
      '恢复第几个结果的参数',
      z.int().positive().optional().describe('Restore the recipe saved with this 1-based result of reuse or item, including its seed.'),
    ),
    model: asked('模型', z.string().min(1).optional().describe('Local model id with this creative.studio.kind from find_models.'), {
      named: true,
    }),
    runsOn: asked(
      '运行于',
      z.string().min(1).optional().describe('Choose a local backend from find_models for this model and keep the choice.'),
      { named: true },
    ),
    prompt: asked(
      '提示词',
      z
        .union([z.string(), textSource])
        .optional()
        .describe(
          `Required for ${studioToolSchema.shape.kind.options.filter(studioNeedsPrompt).join(', ')}. For direct, put directions in segments.`,
        ),
    ),
    media: asked(
      '冻结素材',
      z
        .array(mediaField)
        .min(1)
        .max(15)
        .optional()
        .describe('All inputs in order, usually just one image. Use project handles only, never file paths or hashes.'),
      { count: '份' },
    ),
    spec: spec.optional().describe('Replace the operation. Geometry is normalized from the top left. Omit to keep item or reuse settings.'),
    name: asked('名称', z.string().trim().min(1).max(240).optional()),
  })
  .refine(
    (a) =>
      a.extract ? Object.keys(a).every((key) => key === 'extract' || key === 'name') : a.item || a.reuse || (a.model && a.spec && a.media),
    'For a new card give model, spec and media, reuse a studio card, or give extract alone with an optional name.',
  )
type Args = z.infer<typeof studioInput>

function recipeAt(ctx: ToolContext, id: string, result?: number) {
  const p = inspected(ctx, id)
  return result === undefined ? p.recipe : p.results[result - 1]?.made?.recipe
}

function words(ctx: ToolContext, source: string | TextSource): string {
  if (typeof source === 'string') return source
  const { nodes } = ctx.session.bus.document
  if ('text' in source) {
    const node = nodes[source.text]
    if (node?.type === TEXT && equal(node, ctx.handles.seen(source.text))) {
      const parsed = textParamsSchema.safeParse(node.params)
      if (parsed.success) return parsed.data.text
    }
    throw new KernelError('conflict', 'Read this text card with inspect_item before copying its words.')
  }
  if ('role' in source) {
    const spec = recipeAt(ctx, source.card, source.result)?.creation?.studio?.spec
    const index = source.role - 1
    const role =
      spec?.kind === 'fusion'
        ? spec.roles[index]
        : spec?.kind === 'reference'
          ? spec.subjects.find((s) => s.index === index)?.role
          : undefined
    if (!role) throw new KernelError('invalid', 'No such role. Check the media order with inspect_item.')
    return role
  }
  if ('shot' in source) {
    const place = shotAt(nodes, source.shot)
    if (place) {
      const story = filmId('story', place.episode.id)
      if (equal(ctx.handles.seen(story)?.params['shots'], nodes[story]?.params['shots'])) return place.shot[source.field] ?? ''
    }
  } else {
    const entity = readFilm(nodes).film.entities.find((e) => e.id === source.setting)
    const key = filmId('entity', source.setting)
    const version = entity?.revisions.find((v) => v.id === (source.version ?? entity.current))
    if (entity && version && equal(ctx.handles.seen(key), nodes[key])) return source.field === 'name' ? entity.name : version[source.field]
  }
  throw new KernelError('conflict', 'The shot, setting or version is no longer available as read. Call read_film with full:true again.')
}

function layoutOf(ctx: ToolContext, { layout, result, only }: z.infer<typeof layoutSource>) {
  const recipe = recipeAt(ctx, layout, result)
  const entries = recipe ? letteringOf(recipe) : []
  if (!entries.length) throw new KernelError('invalid', 'No visible text boxes. Check the live or saved layout with inspect_item.')
  if (!only) return entries
  if (new Set(only).size !== only.length || only.some((n) => n > entries.length))
    throw new KernelError('invalid', `Choose distinct text box numbers from 1 to ${entries.length}.`)
  return only.map((n) => entries[n - 1]!)
}

function boxOf(ctx: ToolContext, box: z.infer<typeof detectedBox | typeof lettering.box>) {
  if (Array.isArray(box)) return box
  const p = inspected(ctx, box.card)
  const data = p.results[box.result === undefined ? p.current : box.result - 1]?.studioData
  const found = 'line' in box ? data?.lines?.[box.line - 1] : data?.instances?.[box.instance - 1]
  if (!found) throw new KernelError('invalid', 'No such detected box. Check the selected result with inspect_item.')
  return found.box
}

function resolveSpec(ctx: ToolContext, s: z.infer<typeof spec>, media: Studio['media'], warnings?: string[]): StudioSpec {
  switch (s.kind) {
    case 'ocr': {
      const { expected } = s
      if (expected === undefined) return { kind: s.kind }
      const text =
        typeof expected === 'object' && 'layout' in expected
          ? layoutOf(ctx, expected)
              .map((e) => e.text)
              .join('\n')
          : words(ctx, expected)
      return { kind: s.kind, expected: text }
    }
    case 'retype':
      return {
        ...s,
        edits: Array.isArray(s.edits)
          ? s.edits.map(({ box, text }) => ({ box: boxOf(ctx, box), text: words(ctx, text) }))
          : layoutOf(ctx, s.edits),
      }
    case 'fusion':
      return { ...s, roles: s.roles.map((role) => words(ctx, role)) }
    case 'lip':
      return { ...s, face: boxOf(ctx, s.face) }
    case 'direct':
      return { ...s, segments: s.segments.map((p) => ({ ...p, prompt: words(ctx, p.prompt) })) }
    case 'reference':
      return {
        ...s,
        subjects: s.subjects.map((v) => ({ ...v, role: words(ctx, v.role) })),
        shots: s.shots.map(({ action, camera, dialogue, ...v }) => ({
          ...v,
          action: words(ctx, action),
          camera: words(ctx, camera),
          ...(dialogue !== undefined && { dialogue: words(ctx, dialogue) }),
        })),
      }
    case 'move': {
      const { width, height } = moveSize(media)
      const tracks = s.tracks.map(({ points, ...track }) => {
        if (typeof points !== 'string') return { ...track, points }
        const source = trackedPath(ctx, points)
        const path = projectTrack(source.points, source.mask.width / source.mask.height, width / height)
        if (path.clipped)
          warnings?.push(`${nameIn(track.name)}: points clamped to the center crop: ${path.clipped}. Check the path before running.`)
        return { ...track, points: path.points }
      })
      return { ...s, tracks }
    }
    case 'concept':
    case 'videoEdit':
    case 'remake':
    case 'separate':
    case 'colorize':
    case 'retarget':
    case 'spatial':
    case 'annotate':
    case 'layerd':
    case 'layered':
    case 'portrait':
    case 'relight':
    case 'track':
      return s
  }
}

function studioCards({ item, reuse, media, spec, extract }: Args, ctx: ToolContext): string[] {
  if (extract) return [extract.card]
  const paths = spec?.kind === 'move' ? spec.tracks.flatMap((t) => (typeof t.points === 'string' ? [t.points] : [])) : []
  return [
    ...new Set([item, reuse, ...(media ?? []).map((ref) => sourceCard(ctx, ref)), ...paths].filter((id): id is string => id !== undefined)),
  ]
}

/** A plan's approval covers the exact prose and material records used, even past the excerpt in its question. */
export function studioTargets(args: Args, ctx: ToolContext) {
  const ids = new Set(studioCards(args, ctx))
  const { nodes } = ctx.session.bus.document
  const add = (word: string | TextSource | undefined) => {
    if (!word || typeof word === 'string') return
    if ('text' in word) ids.add(word.text)
    else if ('role' in word) ids.add(word.card)
    else if ('setting' in word) ids.add(filmId('entity', word.setting))
    else {
      const place = shotAt(nodes, word.shot)
      if (place) ids.add(filmId('story', place.episode.id))
    }
  }
  add(args.prompt)
  const spec = args.spec
  if (spec?.kind === 'direct') for (const segment of spec.segments) add(segment.prompt)
  if (spec?.kind === 'fusion') spec.roles.forEach(add)
  if (spec?.kind === 'ocr' && typeof spec.expected === 'object') {
    if ('layout' in spec.expected) ids.add(spec.expected.layout)
    else add(spec.expected)
  }
  if (spec?.kind === 'retype') {
    if (!Array.isArray(spec.edits)) ids.add(spec.edits.layout)
    else
      for (const { box, text } of spec.edits) {
        if (!Array.isArray(box)) ids.add(box.card)
        add(text)
      }
  }
  if (spec?.kind === 'lip' && !Array.isArray(spec.face)) ids.add(spec.face.card)
  if (spec?.kind === 'reference') {
    for (const subject of spec.subjects) add(subject.role)
    for (const shot of spec.shots) {
      add(shot.camera)
      add(shot.action)
      add(shot.dialogue)
    }
  }
  for (const ref of args.media ?? []) {
    if (typeof ref !== 'string') continue
    const key = filmId('material', ref)
    if (nodes[key]) ids.add(key)
  }
  return [...ids]
}

function original(ctx: ToolContext, { item, reuse, result }: Args): Recipe | undefined {
  const from = reuse ?? item
  if (!from) {
    if (result) throw new KernelError('invalid', 'Name the card with reuse or item before choosing a result.')
    return
  }
  const card = inspected(ctx, from)
  const made = result ? card.results[result - 1]?.made : undefined
  const recipe = result ? made?.recipe : card.recipe
  if (!recipe?.creation?.studio)
    throw new KernelError('invalid', 'No saved studio recipe here. Inspect the card and choose a studio result or use media instead.')
  if (!made) return recipe
  const restored = from === item ? ownRecipe(ctx.session.bus.document, from, made) : recipe
  return made.seed === undefined ? restored : { ...restored, seed: made.seed }
}

/** Resolve the same model and place for the approval and again after reading the source files. */
export function studioSelection(ctx: ToolContext, args: Args, available: Offering) {
  if (ctx.compute === 'cloud' || ctx.compute === 'remote') throw computeRefusal(ctx.compute)
  const model = args.model ?? original(ctx, args)!.model
  const place = args.runsOn ?? (hasPlaces(available) ? placeOf(available, model) : undefined)
  const info = selectedOffering(available, 'local', place)
  const engine = info.backends.find((b) => b.id === place)
  const offer = info.models.find((m) => m.id === model && m.backend === place)
  if (!offer || !localStudio(offer, engine))
    throw new KernelError(
      'invalid',
      'Choose a model on this machine with find_models and runsOn. Studio recipes never fall back to remote or billed backends.',
    )
  return { model, info }
}

export function studioFacts(args: Args, ctx: ToolContext): string[] {
  if (args.extract) return [`将「${nameIn(extraOf(ctx, args.extract).name)}」另存为新卡片，保留原结果；本次不运行`]
  const { item, media, reuse, result } = args
  const previous = readImage(ctx.session.bus.document.nodes[reuse ?? item ?? ''])
  const saved = (result ? previous?.results[result - 1]?.made?.recipe : previous?.recipe)?.creation?.studio
  const kind = args.spec?.kind ?? saved?.spec.kind
  const facts = [`${item ? '修改现有' : '新建'}${kind ? studioTitle[kind] : '创作'}卡片，保留原素材；本次不运行`]
  if (media) facts.push(`素材顺序：${media.map((ref) => `「${nameIn(sourceOf(ctx, ref).name)}」`).join('、')}`)
  else if (saved) facts.push(`沿用已保存的 ${saved.media.length} 份素材`)
  if (!args.spec && saved) facts.push(studioSummary(saved))
  if (typeof args.prompt === 'object') facts.push(`取用项目原文：${nameIn(words(ctx, args.prompt))}`)
  const spec = args.spec
  if (spec?.kind === 'ocr' && spec.expected) facts.push('将识别到的文字与指定原文逐行核对')
  if (spec?.kind === 'retype') {
    const count = Array.isArray(spec.edits) ? spec.edits.length : layoutOf(ctx, spec.edits).length
    facts.push(`替换 ${count} 处文字，${spec.verify ? `识别成图后最多再修 ${spec.repairs} 次` : '不自动复检'}`)
  }
  if (spec?.kind === 'fusion') spec.roles.forEach((role, i) => facts.push(`图 ${i + 1}：${nameIn(words(ctx, role))}`))
  if ((spec?.kind === 'videoEdit' || spec?.kind === 'remake') && spec.conform)
    facts.push('允许按需转换为每秒 24 帧、宽高适配 32 像素网格，补齐尾帧后裁回原时长')
  if (spec?.kind === 'move')
    for (const t of spec.tracks) if (typeof t.points === 'string') facts.push(`「${nameIn(t.name)}」使用视频追踪结果`)
  if (spec?.kind === 'annotate')
    for (const m of spec.marks)
      facts.push(`${m.color}：${nameIn(m.text)}${m.reference === undefined ? '' : `（参考第 ${m.reference + 1} 张）`}`)
  if (spec?.kind === 'direct') for (const s of spec.segments) facts.push(`${s.frames} 帧：${nameIn(words(ctx, s.prompt))}`)
  if (spec?.kind === 'reference')
    for (const s of spec.shots)
      facts.push(`${s.start}–${s.end} 秒：${nameIn(words(ctx, s.action))}${s.dialogue ? ` · ${nameIn(words(ctx, s.dialogue))}` : ''}`)
  return facts
}

export async function studioDraft(ctx: ToolContext, args: Args, options: EditToolsOptions) {
  const { item } = args
  const { bus } = ctx.session
  const doc = bus.document
  const account = ctx.account ?? OWNER
  if (item && (!inspected(ctx, item).recipe?.creation?.studio || inputEdges(doc, item).length))
    throw new KernelError(
      'invalid',
      'Only a studio card without incoming image lines can be edited here. Omit item to make a separate card.',
    )
  const base = original(ctx, args)
  const saved = base?.creation?.studio
  const model = args.model ?? base!.model
  const kind = (args.spec ?? saved!.spec).kind
  const prompt = args.prompt === undefined ? (base?.prompt ?? '') : words(ctx, args.prompt)
  const sources = args.media?.map((ref) => sourceOf(ctx, ref))
  const media: Studio['media'] = sources ? [] : saved!.media
  if (sources)
    for (const file of sources) {
      ctx.signal.throwIfAborted()
      media.push(await measured(ctx, file, options.mediaInfo, kind !== 'reference'))
    }
  const warnings: string[] = []
  const spec = args.spec ? resolveSpec(ctx, args.spec, media, warnings) : saved!.spec
  const studio: Studio = { media, spec }
  const source = await options.keptSource(model, account)
  const available = options.catalog(account)
  const { info } = studioSelection(ctx, args, available)
  let recipe: Recipe
  try {
    recipe = studioRecipe(base ?? options.newRecipe(prompt, account), model, studio, prompt, info)
  } catch (error) {
    throw new KernelError('invalid', `Cannot use these settings: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (source) recipe = { ...recipe, source }
  const cards = studioCards(args, ctx)
  if (bus.document !== doc) {
    if (
      cards.some((id) => doc.nodes[id] !== bus.document.nodes[id]) ||
      args.media?.some((ref, i) => !equal(sources?.[i], sourceOf(ctx, ref))) ||
      (args.spec && !equal(spec, resolveSpec(ctx, args.spec, media))) ||
      (args.prompt !== undefined && prompt !== words(ctx, args.prompt))
    )
      throw new KernelError('conflict', 'A source changed. Call inspect_item or read_film again before using it.')
  }
  for (const file of media) requireFile(ctx, file.asset)
  return { recipe, studio, cards, available, warnings }
}
