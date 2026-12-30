/** Resolve the agent's handles to a frozen studio recipe. Only the ordinary generate tool may run it. */
import { equal } from '@picreation/core'
import { pathNodes, studioSpecSchema, studioToolSchema, type StudioSpec } from '@picreation/plugin-api'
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
  studioResult,
  trackedPath,
  trackField,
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
const ink = z.getDiscriminatedOption(studioSpecSchema, 'ink').shape
const pins = z.getDiscriminatedOption(studioSpecSchema, 'pins').shape
const vector = z.getDiscriminatedOption(studioSpecSchema, 'vector').shape
const align = z.getDiscriminatedOption(studioSpecSchema, 'align').shape
const voice = z.getDiscriminatedOption(studioSpecSchema, 'voice').shape
const grade = z.getDiscriminatedOption(studioSpecSchema, 'grade').shape
const tryon = z.getDiscriminatedOption(studioSpecSchema, 'tryon').shape
const matte = z.getDiscriminatedOption(studioSpecSchema, 'matte').shape
const clean = z.getDiscriminatedOption(studioSpecSchema, 'clean').shape
const manga = z.getDiscriminatedOption(studioSpecSchema, 'manga').shape
const tween = z.getDiscriminatedOption(studioSpecSchema, 'tween').shape
const keyer = z.getDiscriminatedOption(studioSpecSchema, 'keyer').shape
const model3d = z.getDiscriminatedOption(studioSpecSchema, 'model3d').shape
const stage = z.getDiscriminatedOption(studioSpecSchema, 'scene3d')
const scene3d = stage.shape
const camera = scene3d.camera.shape
const pathStyle = vector.art.unwrap().shape.paths.element.shape
const pathEdit = z
  .strictObject({
    path: asked('路径序号', z.int().positive()),
    fill: asked('填色', pathStyle.fill.optional()),
    stroke: asked('描边颜色', pathStyle.stroke.optional()),
    weight: asked('描边宽度', pathStyle.weight.optional()),
    opacity: asked('不透明度', pathStyle.opacity.optional()),
    rule: asked('填充规则', pathStyle.rule.optional(), { words: { evenodd: '奇偶', nonzero: '非零' } }),
    node: asked(
      '修改节点',
      z
        .strictObject({
          at: asked('节点序号', z.int().positive()),
          values: asked('绝对坐标', z.array(z.number().min(-65536).max(65536)).min(2).max(6)),
        })
        .optional(),
    ),
  })
  .refine((edit) => Object.keys(edit).length > 1, 'Give a change to this path.')
const artField = z.strictObject({
  ...resultFields,
  edits: asked(
    '路径修改',
    z
      .array(pathEdit)
      .min(1)
      .max(512)
      .optional()
      .describe(
        'In order. Path and node numbers start at 1. Replace absolute node coordinates (M/L: 2, Q: 4, C: 6). No SVG or path strings.',
      ),
  ),
})
const lettering = retype.edits.element.shape
const conform = asked(
  '允许适配视频规格',
  videoEdit.conform.describe('Only with consent: adapt to 24 fps and 32-pixel grid; pad the tail to 17*k+5 frames, then trim back.'),
)
const shot = reference.shots.element.shape
const op = <T extends z.ZodType>(field: T) => asked('创作工具', field, { words: studioTitle })
const spec = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: op(model3d.kind),
    resolution: asked('网格分辨率', model3d.resolution.describe('TRELLIS.2 and Pixal3D: 1024. TripoSR: 96, 128, 192 or 256.')),
    texture: asked('贴图分辨率', model3d.texture.describe('PBR: 1024 or 2048 px. TripoSR also supports 512 or 0 for vertex colors.')),
    fill: asked('主体占比', model3d.fill.describe('Subject fill ratio, usually 0.91 for PBR or 0.85 for TripoSR.')),
    background: asked(
      '建模背景',
      model3d.background.describe(
        'One still, 32–8192 px per side and ≤4096² pixels. Use remove for PBR. TripoSR also accepts alpha (require transparency) or keep (isolated subject on a neutral backdrop).',
      ),
      { words: { remove: '自动去背景', alpha: '使用透明通道', keep: '保留背景' } },
    ),
  }),
  stage.safeExtend({
    kind: op(scene3d.kind),
    objects: asked(
      '场景物体',
      scene3d.objects.describe(
        'One GLB result per object in media order, then one image per replacement texture in object order, then optional single-person motion video. material.texture and rig.motion are absolute zero-based media indices. ' +
          'Right-handed XYZ, Y up, +Z toward viewer. Each imported model or assembly is centered on the floor at t=0 with longest side 2 before placement. Intrinsic XYZ degrees. Color #RRGGBB multiplies albedo; relief is derived from luminance. ' +
          'Use autoLevel:true to correct a reliable static base before manual transforms. Omit roughness and metalness to keep their source maps and factors; a number overrides that channel. Omit replaceSurface unless restoring a legacy texture swap. ' +
          'Bind at most one upright, unrigged humanoid. joints: [] to auto-fit or 18 local points before placement: hips,chest,neck,head,leftShoulder,leftElbow,leftWrist,rightShoulder,rightElbow,rightWrist,leftHip,leftKnee,leftAnkle,leftToe,rightHip,rightKnee,rightAnkle. Anatomical left is +X. ' +
          'Motion: 64–4096 px per side, 1–60 fps, ≤60 s. Shorter clips hold the last pose. travel follows root movement; mirror swaps sides.',
      ),
      { count: '个' },
    ),
    camera: asked(
      '相机',
      scene3d.camera.safeExtend({
        position: asked('机位', camera.position.describe('Must differ from target in X or Z.')),
        target: asked('相机目标', camera.target),
        fov: asked('垂直视角（度）', camera.fov),
        orbit: asked(
          '环绕角度（度）',
          camera.orbit.describe('Around world Y at the target. At frame f (time f/fps) rotate by orbit*f/max(1,seconds*fps-1) degrees.'),
        ),
      }),
    ),
    lights: asked(
      '方向光',
      scene3d.lights.describe('0–3 directional lights pointing from nonzero position to origin. Colors are sRGB #RRGGBB.'),
      { count: '盏' },
    ),
    ambient: asked('环境光强度', scene3d.ambient),
    background: asked('背景颜色', scene3d.background),
    floor: asked('显示地面', scene3d.floor),
    width: asked('渲染宽度', scene3d.width.describe('Even pixels.')),
    height: asked('渲染高度', scene3d.height.describe('Even pixels.')),
    output: asked(
      '渲染结果',
      scene3d.output.describe(
        'PNG or silent WebM plus a GLB of objects, materials, rig and animation. Camera, lights and floor stay in the editable recipe.',
      ),
      { words: { image: '图片', video: '无声视频' } },
    ),
    fps: asked('每秒帧数', scene3d.fps),
    seconds: asked('时长（秒）', scene3d.seconds),
    frame: asked('定帧位置（从 0 开始）', scene3d.frame.describe('Still frame from 0 to seconds*fps-1.')),
  }),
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
              .union([move.tracks.element.shape.points, trackField])
              .describe(
                'Output x,y,t in [0,1] with increasing time from 0 to 1, or {card,pin,result?,firstFrame?,lastFrame?} for a visible pins interval. A tracking card handle projects its full path into the center crop, clamping outside points to its edges.',
              ),
          }),
        )
        .min(1)
        .max(8),
      { count: '条' },
    ),
  }),
  z.strictObject({
    kind: op(ink.kind),
    style: asked(
      '提线风格',
      ink.style.describe('1–12 images. 0 for clean lines, 1 for detail. First drawing plus extras in input order.'),
      { words: { 0: '简洁', 1: '细致' } },
    ),
  }),
  z.strictObject({
    kind: op(pins.kind),
    points: asked(
      '首帧追踪点',
      pins.points.describe(
        'One video. Distinct points on frame 0. For stamp add an image and use one point; for surface add an image and mark TL, TR, BR, BL clockwise.',
      ),
      { count: '个点' },
    ),
    mode: asked('追踪模式', pins.mode, { words: { points: '标记', stamp: '贴纸', surface: '平面贴图' } }),
    size: asked('贴纸宽度占比', pins.size),
    opacity: asked('不透明度', pins.opacity),
  }),
  z.strictObject({
    kind: op(vector.kind),
    art: asked(
      '复用矢量图',
      artField.optional().describe('One image. Omit art to trace it; render a previous result with optional edits instead of retracing.'),
    ),
  }),
  z.strictObject({
    kind: op(align.kind),
    transcript: asked(
      '台词原文',
      z
        .union([align.transcript, textSource])
        .describe('One audio or video up to 300 seconds. Supply the exact spoken words.')
        .meta({ writeOnly: true }),
    ),
    language: asked('台词语言', align.language),
  }),
  z.strictObject({
    kind: op(voice.kind),
    description: asked(
      '声音描述',
      z
        .union([voice.description, textSource])
        .describe('Describe an original voice. Set media:[] and give the dialogue as prompt (up to 1500 characters). No voice sample.')
        .meta({ writeOnly: true }),
    ),
    language: asked('台词语言', voice.language),
  }),
  z.strictObject({
    kind: op(grade.kind),
    strength: asked('调色强度', grade.strength.describe('Image or video, then a reference image. With lut omit the reference.')),
    lut: asked('复用调色表', z.strictObject(resultFields).optional().describe('Reuse the unblended look from a grade result.')),
  }),
  z.strictObject({
    kind: op(tryon.kind),
    category: asked('服装类型', tryon.category.describe('Person image first, garment image second.'), {
      words: { tops: '上装', bottoms: '下装', 'one-pieces': '连身装' },
    }),
    photo: asked('服装照片', tryon.photo, { words: { 'flat-lay': '平铺', model: '模特上身' } }),
    steps: asked('采样步数', tryon.steps),
    free: asked('无需分割', tryon.free),
  }),
  z.strictObject({
    kind: op(matte.kind),
    background: asked(
      '背景',
      matte.background.describe(
        'Video, matching first-frame mask (image or video), then a still only for image background. Extras: alpha, foreground.',
      ),
      { words: { transparent: '透明', image: '图片', color: '纯色' } },
    ),
    color: asked('背景颜色', matte.color),
  }),
  z.strictObject({
    kind: op(clean.kind),
    grow: asked('蒙版扩张像素', clean.grow.describe('Video then a matching still or video mask.')),
    window: asked('处理窗口（帧）', clean.window),
    scale: asked('推理缩放比例', clean.scale.describe('Processing resolution only; preserves original output size.')),
  }),
  z.strictObject({
    kind: op(manga.kind),
    names: asked('角色姓名', manga.names.describe('1–12 pages in order, then one photo per name. Use [] without character references.')),
    ocr: asked('识别对白', manga.ocr),
  }),
  z.strictObject({
    kind: op(tween.kind),
    count: asked(
      '补间张数',
      tween.count.describe(
        'Two equal-sized line drawings. Result is a preview with both endpoints; extras are intermediate drawings only.',
      ),
    ),
    fps: asked('预览帧率', tween.fps),
  }),
  z.strictObject({
    kind: op(keyer.kind),
    hint: asked('蒙版提示', keyer.hint.describe('Video, then a matching mask unless none. Extras: alpha, foreground.'), {
      words: { none: '无', image: '静态蒙版', video: '逐帧蒙版' },
    }),
    lowMemory: asked('低显存模式', keyer.lowMemory),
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
        .max(15)
        .optional()
        .describe('All inputs in order. Only voice uses no media ([]). Use project handles only, never file paths or hashes.'),
      { count: '份' },
    ),
    spec: spec
      .optional()
      .describe('Replace the operation. 2D coordinates start at top left; scene3d uses world units. Omit to keep item or reuse settings.'),
    name: asked('名称', z.string().trim().min(1).max(240).optional()),
  })
  .refine(
    (a) =>
      a.extract
        ? Object.keys(a).every((key) => key === 'extract' || key === 'name')
        : a.item || a.reuse || (a.model && a.spec && (a.spec.kind === 'voice' || a.media?.length)),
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

function artOf(ctx: ToolContext, ref: z.infer<typeof artField>) {
  const art = studioResult(ctx, ref).file.studioData?.art
  if (!art) throw new KernelError('invalid', 'Choose a vector result with inspect_item.')
  if (!ref.edits) return art
  const paths = art.paths.slice()
  const changed = new Map<number, ReturnType<typeof pathNodes>>()
  for (const { path, node, ...paint } of ref.edits) {
    const index = path - 1
    const source = paths[index]
    if (!source) throw new KernelError('invalid', 'No such path. Read the result with inspect_item and dataOffset:0.')
    paths[index] = { ...source, ...paint }
    if (!node) continue
    const nodes = changed.get(index) ?? pathNodes(source.d)
    const entry = nodes[node.at - 1]
    if (!entry || entry.values.length !== node.values.length)
      throw new KernelError('invalid', 'Check the node number and coordinate count in this vector path.')
    entry.values = node.values
    changed.set(index, nodes)
  }
  for (const [index, nodes] of changed) paths[index]!.d = nodes.map(({ op, values }) => [op, ...values].join(' ')).join(' ')
  return { ...art, paths }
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
        if (Array.isArray(points)) return { ...track, points }
        const source = trackedPath(ctx, points)
        const path = projectTrack(source.points, source.aspect, width / height)
        if (path.clipped)
          warnings?.push(`${nameIn(track.name)}: points clamped to the center crop: ${path.clipped}. Check the path before running.`)
        return { ...track, points: path.points }
      })
      return { ...s, tracks }
    }
    case 'vector':
      return s.art ? { kind: s.kind, art: artOf(ctx, s.art) } : { kind: s.kind }
    case 'grade': {
      const { kind, strength } = s
      if (!s.lut) return { kind, strength }
      const lut = studioResult(ctx, s.lut).file.studioData?.lut
      if (!lut) throw new KernelError('invalid', 'Choose a grade result with inspect_item.')
      return { kind, strength, lut }
    }
    case 'align':
      return { ...s, transcript: words(ctx, s.transcript) }
    case 'voice':
      return { ...s, description: words(ctx, s.description) }
    case 'model3d':
    case 'scene3d':
    case 'ink':
    case 'pins':
    case 'tryon':
    case 'matte':
    case 'clean':
    case 'manga':
    case 'tween':
    case 'keyer':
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
  const ids = new Set([item, reuse, ...(media ?? []).map((ref) => sourceCard(ctx, ref))])
  if (spec?.kind === 'move')
    for (const { points } of spec.tracks) if (!Array.isArray(points)) ids.add(typeof points === 'string' ? points : points.card)
  if (spec?.kind === 'grade' && spec.lut) ids.add(spec.lut.card)
  if (spec?.kind === 'vector' && spec.art) ids.add(spec.art.card)
  return [...ids].filter((id) => id !== undefined)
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
  if (spec?.kind === 'align') add(spec.transcript)
  if (spec?.kind === 'voice') add(spec.description)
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
  if (kind === 'voice') facts.push('只用音色描述和台词设计声音，不使用样音')
  else if (media) {
    const names = media.map((ref) => {
      const card = sourceCard(ctx, ref)
      const step = card && /^\$(\d+)$/.exec(card)
      const title = step ? `第 ${step[1]} 步新建的卡片` : `「${nameIn(sourceOf(ctx, ref).name)}」`
      return typeof ref !== 'string' && ref.result ? `${title}的第 ${ref.result} 个结果` : title
    })
    facts.push(`素材顺序：${names.join('、')}`)
  } else if (saved) facts.push(`沿用已保存的 ${saved.media.length} 份素材`)
  if (!args.spec && saved) facts.push(studioSummary(saved))
  const operation = args.spec ?? saved?.spec
  if (operation?.kind === 'model3d') facts.push('生成可复用的 GLB 模型和 768×768 预览图')
  if (operation?.kind === 'scene3d') {
    facts.push('将前面的模型按顺序放入场景，渲染后另存组合 GLB，不改动原模型')
    for (const [i, { position, rotation, scale, material: m, rig, autoLevel }] of operation.objects.entries()) {
      const texture = m.texture === undefined ? '保留原色图' : `贴图取素材 ${m.texture + 1}`
      const motion =
        rig?.motion === undefined
          ? ''
          : `，动作取素材 ${rig.motion + 1}，强度 ${rig.strength}${rig.travel ? '，跟随位移' : ''}${rig.mirror ? '，镜像' : ''}`
      const binding = rig ? `；${rig.joints.length ? '手动关节' : '自动绑定'}${motion}` : ''
      facts.push(
        `模型 ${i + 1}：${autoLevel && !rig ? '有可靠底面时自动扶正接地，' : ''}位置 ${position.join(', ')}，旋转 ${rotation.join(', ')}°，缩放 ${scale}；${texture}，着色 ${m.color}，金属度 ${m.metalness ?? '沿用原材质'}，粗糙度 ${m.roughness ?? '沿用原材质'}，凹凸 ${m.relief}${binding}`,
      )
    }
    for (const light of operation.lights)
      facts.push(`方向光：从 ${light.position.join(', ')} 照向原点，${light.color}，强度 ${light.power}`)
  }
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
  if (spec?.kind === 'move') for (const t of spec.tracks) if (!Array.isArray(t.points)) facts.push(`「${nameIn(t.name)}」使用视频追踪结果`)
  if (spec?.kind === 'vector' && spec.art) facts.push(`从已有矢量结果取用路径，修改 ${spec.art.edits?.length ?? 0} 处，不重新描摹`)
  if (spec?.kind === 'grade' && spec.lut) facts.push('复用已生成的调色表，不重新拟合')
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
  const operation = args.spec ?? saved!.spec
  const previousPrompt = operation.kind === 'voice' && saved?.spec.kind !== 'voice' ? '' : (base?.prompt ?? '')
  const prompt = args.prompt === undefined ? previousPrompt : words(ctx, args.prompt)
  const sources = (args.media ?? (operation.kind === 'voice' ? [] : undefined))?.map((ref, i) => {
    const file = sourceOf(ctx, ref)
    if (operation.kind === 'scene3d' && i < operation.objects.length && (!sourceCard(ctx, ref) || !file.mesh))
      throw new KernelError(
        'invalid',
        `第 ${i + 1} 个物体需要模型。请用 inspect_item 查看带 GLB 的结果，再用 {card,result} 或已保存的模型输入。`,
      )
    return file
  })
  const media: Studio['media'] = sources ? [] : saved!.media
  if (sources)
    for (const file of sources) {
      ctx.signal.throwIfAborted()
      media.push(await measured(ctx, file, options.mediaInfo, operation.kind !== 'reference'))
    }
  const warnings: string[] = []
  const spec = args.spec ? resolveSpec(ctx, args.spec, media, warnings) : saved!.spec
  const source = await options.keptSource(model, account)
  const available = options.catalog(account)
  const { info } = studioSelection(ctx, args, available)
  let recipe: Recipe
  try {
    recipe = studioRecipe(base ?? options.newRecipe(prompt, account), model, { media, spec }, prompt, info)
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
  const studio = recipe.creation!.studio!
  for (const file of studio.media) {
    requireFile(ctx, file.asset)
    if (file.mesh) requireFile(ctx, file.mesh)
  }
  return { recipe, studio, cards, available, warnings }
}
