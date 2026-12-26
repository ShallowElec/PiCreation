/** How the backend's words are shown. */
import type { NodeRecord } from '@picreation/core'
import type { Capability, Choice, CreativeTools, KnownCapability, ModelChoice, Price } from '@picreation/plugin-api'
import type { BackendInfo, Offers } from '@picreation/kernel/shared/api'
import {
  isVideo,
  levelOf,
  money,
  nameFromPrompt,
  offersFor,
  QUALITY_LEVELS,
  readImage,
  sameFamily,
  type Provenance,
  type Recipe,
} from '@picreation/kernel/shared/image'
import { OWN_FOLDER } from '@picreation/kernel/shared/calls/files'
import { studioTitle } from '@picreation/kernel/shared/studio'
import { autoV2, creativeTags, modelTitle as titleOf, refHash, type CreativeTag, type LibraryEntry } from '@picreation/kernel/shared/models'
import type { Names } from '@picreation/kernel/shared/sweep'

/** Tier `tier` of `model` by its 质量 level's name, as its model maps it; the id itself for one that is no level. */
export const tierName = (tier: string, model?: Pick<ModelChoice, 'levels'>): string => levelOf(tier, model) ?? tier

/**
 * Whether `model` has no 质量 `tier`, as of a recipe made where it did: on another graphics card, or with an older
 * catalog. The kernel refuses such a run (`fitBlocker`).
 */
export const lacksTier = (model: Pick<ModelChoice, 'tiers'> | undefined, tier: string): boolean =>
  !!model?.tiers.length && !model.tiers.includes(tier)

/** The highest 质量 `model` has, by its tier id; undefined for a model without any. */
export const bestTier = (model: Pick<ModelChoice, 'tiers' | 'levels'>): string | undefined =>
  QUALITY_LEVELS.flatMap(({ name }) => model.tiers.find((t) => levelOf(t, model) === name) ?? []).at(-1)

/** What a click that puts a recipe at `tier` of `model` says. */
export const toTier = (tier: string, model: Pick<ModelChoice, 'levels'>): string => `改为${tierName(tier, model)}质量`

/** The 质量 a pick of a model is at, as its chip says it; none for a model with one tier, or one no backend offers. */
export function pickTier(backend: Pick<BackendInfo, 'models'>, pick: Pick<Recipe, 'model' | 'tier'>): string | undefined {
  const m = backend.models.find((x) => x.id === pick.model)
  return m && m.tiers.length > 1 ? tierName(pick.tier, m) : undefined
}

/**
 * A model at a tier in words, for a picture's name or a sentence, which hold no chips: `MOSS-Image SFT 高`, named as
 * `modelTitle` names it, with its tier where `pickTier` gives one. A menu shows the tier as a chip of its own instead.
 */
export function modelName(
  backend: Pick<BackendInfo, 'models'>,
  library: readonly LibraryEntry[],
  pick: Pick<Recipe, 'model' | 'tier' | 'refs'>,
): string {
  const name = modelTitle(backend, library, pick)
  const tier = pickTier(backend, pick)
  return tier ? `${name} ${tier}` : name
}

/** What a recipe's model is called wherever the canvas names it (`modelTitle` of the kernel's), or 选择模型 without one. */
export function modelTitle(
  backend: Pick<BackendInfo, 'models'>,
  library: readonly LibraryEntry[],
  recipe: Pick<Recipe, 'model' | 'refs'>,
): string {
  return recipe.model ? titleOf(backend.models, library, recipe) : '选择模型'
}

/** A LoRA's name among the LoRAs a backend offers, as `offersFor` gives them. */
export const loraName = (offers: Pick<Offers, 'loras'>, id: string): string => offers.loras.find((l) => l.id === id)?.name ?? id

/**
 * What VAE `id` of a recipe is called: as a backend offers it, else as the model library has it, else as a result made
 * with it recorded it; '' is the model's own. Never by its id, which is a hash, or a path on the machine that ran it.
 */
export function vaeName(offers: Pick<Offers, 'vaes'>, library: readonly LibraryEntry[], made: Provenance['models'], id: string): string {
  if (!id) return '模型自带'
  const sha256 = refHash(id)
  return (
    offers.vaes.find((v) => v.id === id)?.name ??
    library.find((m) => m.id === id)?.card.name ??
    made.find((m) => m.kind === 'vae' && m.id === id)?.name ??
    (sha256 === undefined ? id.replace(/^.*[\\/]/, '') : `AutoV2 ${autoV2(sha256)}`)
  )
}

/** How a parameter grid's cells name their models and LoRAs, in the grid form and as a cell's name follows its values. */
export const gridNames = (backend: BackendInfo): Names => ({
  model: (pick, withTier) => (withTier ? modelName : modelTitle)(backend, [], pick),
  lora: (recipe, id) => loraName(offersFor(backend, recipe.model), id),
})

/** An untitled draft can already have a subject. Hidden or unfinished lettering never supplies a title. */
export function creationTitle({ creation, output, prompt }: Recipe): string | undefined {
  if (!creation || prompt.trim()) return
  if (creation.studio) return studioTitle[creation.studio.spec.kind]
  if (output === 'video') return creation.motion && nameFromPrompt(creation.motion.subject)
  if (output !== 'image') return
  const box = creation.regions?.find((r) => !r.hidden && r.caption.trim())
  if (box) return nameFromPrompt((box.label === 'text' && box.text?.trim()) || box.caption)
  if (creation.regions?.length) return '布局草稿'
  if (creation.style) return '配色与风格'
  if (creation.transparent) return '透明素材'
  if (creation.snapback) return '参考图编辑'
}

/** The words for what a model can do, every known task's, as the 模型库's chips and facets name it. */
const CAPABILITY_NAMES = {
  'text-to-image': '图片',
  'image-to-image': '图生图',
  inpaint: '局部重绘',
  outpaint: '扩图',
  upscale: '放大',
  references: '参考图',
  control: '构图',
  'instruct-edit': '指令编辑',
  'camera-angle': '换机位',
  'text-to-video': '文生视频',
  'image-to-video': '图生视频',
  'last-frame': '首尾帧',
  'video-extend': '延长视频',
  'text-to-audio': '声音',
  'remove-background': '抠图',
  segment: '选出物体',
  erase: '擦除',
  depth: '深度图',
  'video-interpolate': '补帧',
  'video-upscale': '视频放大',
  'video-to-audio': '配音',
  'text-to-speech': '朗读',
  'isolate-speech': '提取人声',
  'restore-audio': '修复音频',
  'video-caption': '自动字幕',
} satisfies Record<KnownCapability, string>
const TOOL_NAMES = {
  'creative:layout': '画框布局',
  'creative:palette': '配色',
  'creative:style': '背景与风格',
  'creative:background': '保留背景',
  'creative:transparent': '透明素材',
  'creative:drawing': '绘制构图',
  'creative:motion': '运动提示',
  'creative:studio': '创作工具箱',
} satisfies Record<CreativeTag, string>
const named: Partial<Record<Capability, string>> = {
  ...CAPABILITY_NAMES,
  ...TOOL_NAMES,
  'studio-image': '图片创作工具',
  'studio-video': '视频创作工具',
}

/** What capability `c` is called, or undefined for one a step plugin and a backend agree on that the app does not know. */
export const capabilityName = (c: Capability): string | undefined => named[c]

/** A moment as people in China write it: 2026/12/2 19:37:10. */
/**
 * The machine whose engines 引擎与平台 lists and whose GPU a run without another place runs on, and that GPU: on a
 * server's page, the server.
 */
export const OWN_MACHINE = {
  here: { name: '本机', gpu: '这台电脑的显卡' },
  server: { name: '服务器', gpu: '服务器的显卡' },
} as const

export const dateTime = (time: number | string): string => new Date(time).toLocaleString('zh-CN', { hour12: false })

/**
 * A path on the kernel's machine as the page shows it. On a server, one inside the person's folder `root` starts at
 * 我的文件夹; any other shows only its last folder, as the rest would show how the server is laid out. A member is sent
 * their paths from that folder already, `root` being `.` and a path in it `./…` (`ownFolder.ts`), the server's owner
 * whole. Calls still take the path itself.
 */
export function shownPath(path: string, root: string | undefined): string {
  if (!root || !path) return path
  const rest = path.startsWith(root) ? path.slice(root.length) : null
  if (rest === '') return OWN_FOLDER
  if (rest !== null && /^[/\\]/.test(rest)) return `${OWN_FOLDER}/${rest.slice(1).replaceAll('\\', '/')}`
  return `…/${path.split(/[/\\]/).findLast(Boolean) ?? ''}`
}

/** The tags of what a model can do in the model menu, in the order they show, each with the capabilities that earn it. */
const CAPABILITY_TAGS: [string, Capability[]][] = [
  [CAPABILITY_NAMES['image-to-image'], ['image-to-image']],
  [CAPABILITY_NAMES.inpaint, ['inpaint']],
  [CAPABILITY_NAMES.references, ['references']],
  [CAPABILITY_NAMES.control, ['control']],
  [CAPABILITY_NAMES['text-to-video'], ['text-to-video']],
  [CAPABILITY_NAMES['image-to-video'], ['image-to-video']],
  [CAPABILITY_NAMES['last-frame'], ['last-frame']],
]

/** What a model can do, as tags in a fixed order. */
export function capabilityTags(capabilities: readonly Capability[], creative?: CreativeTools): string[] {
  const tags = CAPABILITY_TAGS.filter(([, needs]) => needs.some((c) => capabilities.includes(c))).map(([tag]) => tag)
  if (creative)
    for (const tag of creativeTags(creative))
      tags.push(tag === 'creative:studio' && creative.studio ? studioTitle[creative.studio.kind] : TOOL_NAMES[tag])
  return tags
}

/** Model families by the library's names for them. */
export const FAMILIES: Readonly<Record<string, string>> = {
  sd1: 'SD 1.5',
  sd2: 'SD 2',
  sdxl: 'SDXL',
  sd3: 'SD 3',
  flux: 'Flux',
  flux2: 'Flux.2',
  'qwen-image': 'Qwen-Image',
  'qwen-image-edit': 'Qwen-Image-Edit',
  'moss-image': 'MOSS-Image',
  wan: 'Wan',
  'hunyuan-video': 'HunyuanVideo',
  ltx: 'LTX-Video',
  clip: 'CLIP',
  t5: 'T5',
}
export const familyName = (family: string): string => FAMILIES[family] ?? family

/**
 * The choices a picker lists for a model of base-model `family`: those that go with it first, then, with `all`, those
 * made for another family, marked `other`. `others` counts those, so the picker offers 显示全部 only when it hides
 * some; `keep` (what the recipe has now) is listed whatever its family, so a picker never loses its picked value.
 */
export function byFamily<T extends Choice>(
  choices: readonly T[],
  family: string | undefined,
  all: boolean,
  keep?: string,
): { shown: { choice: T; other: boolean }[]; others: number } {
  const fits = choices.filter((c) => sameFamily(c.family, family))
  const rest = choices.filter((c) => !sameFamily(c.family, family))
  return {
    shown: [
      ...fits.map((choice) => ({ choice, other: false })),
      ...rest.filter((c) => all || c.id === keep).map((choice) => ({ choice, other: true })),
    ],
    others: rest.length,
  }
}

const PER: Record<Price['per'], string> = { run: '次', second: '秒', megapixel: '百万像素', hour: '小时' }

/** A model's price as the user reads it: US$0.04/次, ¥0.99/秒. */
export const priceText = (price: Price): string => `${money(price)}/${PER[price.per]}`

/** What a platform's model costs as its `prices` tell: the lowest, 起 where some are higher; 价格未知 with none. */
export function pricesText(prices: readonly Price[] = []): string {
  const lowest = prices.reduce((min, p) => (min && min.amount <= p.amount ? min : p), prices[0])
  if (!lowest) return '价格未知'
  if (prices.every((p) => !p.amount)) return '免费'
  if (prices.some((p) => p.per !== lowest.per || p.currency !== lowest.currency)) return '按档位计费'
  return priceText(lowest) + (prices.some((p) => p.amount > lowest.amount) ? '起' : '')
}

/** `verb` before a credential's title, spaced as Chinese text spaces a Latin word: 需要 API 密钥, 粘贴访问令牌. */
const before = (verb: string, title: string): string => `${verb}${/^[A-Za-z0-9]/.test(title) ? ' ' : ''}${title}`

/** What a backend still needs before it runs, from the title of the missing credential: 需要 API 密钥. */
export const needsText = (missing: string): string => before('需要', missing)

/** What a credential's field asks for while it is empty: 粘贴 API 密钥. */
export const pasteText = (title: string): string => before('粘贴', title)

/** ⌘ on a Mac, Ctrl elsewhere, for shortcut hints. */
export const MOD = navigator.platform.startsWith('Mac') ? '⌘' : 'Ctrl+'

/**
 * How many `nodes` there are, every kind counted: by 张 when all are pictures, by 段 when all are videos, else by 项, as
 * a text, or a picture beside a video, is not one of the other. The selection's label, a folded frame and the notice of
 * a deletion say it.
 */
export function howMany(nodes: readonly NodeRecord[]): string {
  const units = new Set(
    nodes.map((n) => {
      const p = readImage(n)
      return p ? (isVideo(p) ? '段' : '张') : '项'
    }),
  )
  return `${nodes.length} ${units.size === 1 ? [...units][0] : '项'}`
}

/** The same of what was just made: 「3 张新图」. */
export function howManyNew(nodes: readonly NodeRecord[]): string {
  const count = howMany(nodes)
  return `${count}${count.endsWith('张') ? '新图' : count.endsWith('段') ? '新视频' : '新结果'}`
}
