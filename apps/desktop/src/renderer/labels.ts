/** How the backend's words are shown. */
import type { Capability, Choice, Cost, KnownCapability, Price } from '@picreation/plugin-api'
import type { BackendInfo, BackendModel, Offers } from '@picreation/kernel/shared/api'
import { money, sameFamily, type Recipe, type Result } from '@picreation/kernel/shared/image'
import { refHash, type LibraryEntry } from '@picreation/kernel/shared/models'

const tiers: Record<string, string> = { reference: '精确', high: '高', medium: '中', low: '低', turbo: '极速', standard: '标准' }
export const tierName = (tier: string): string => tiers[tier] ?? tier

/**
 * A model at a tier as the user reads it, `MOSS-Image SFT · 高`, named as `modelTitle` names it; a model with one tier,
 * or one no backend offers, needs no tier.
 */
export function modelName(
  backend: Pick<BackendInfo, 'models'>,
  library: readonly LibraryEntry[],
  pick: Pick<Recipe, 'model' | 'tier' | 'refs'>,
): string {
  const name = modelTitle(backend, library, pick)
  const m = backend.models.find((x) => x.id === pick.model)
  return m && m.tiers.length > 1 ? `${name} · ${tierName(pick.tier)}` : name
}

/**
 * What a recipe's model is called wherever the canvas names it: as a backend offers it; else as the model library has
 * it, by its file's name unless given another; else by the name the recipe brought along for it; never by its hash.
 */
export function modelTitle(
  backend: Pick<BackendInfo, 'models'>,
  library: readonly LibraryEntry[],
  recipe: Pick<Recipe, 'model' | 'refs'>,
): string {
  const { model, refs } = recipe
  if (!model) return '未选'
  const sha256 = refHash(model)
  return (
    backend.models.find((m) => m.id === model)?.name ??
    library.find((m) => m.id === model)?.card.name ??
    refs.find((r) => r.kind === 'model' && sha256 !== undefined && r.sha256 === sha256)?.name ??
    model
  )
}

/** A LoRA's name among the LoRAs a backend offers, as `offersFor` gives them. */
export const loraName = (offers: Pick<Offers, 'loras'>, id: string): string => offers.loras.find((l) => l.id === id)?.name ?? id

/** The words for what a model can do, every known task's, as the 模型库's chips and facets name it. */
const CAPABILITY_NAMES = {
  'text-to-image': '图片',
  'image-to-image': '图生图',
  inpaint: '局部重绘',
  outpaint: '扩图',
  upscale: '放大',
  references: '参考图',
  control: '构图',
  'instruct-edit': '按描述改图',
  'text-to-video': '视频',
  'image-to-video': '图生视频',
  'last-frame': '首尾帧',
  'video-extend': '延长视频',
  'text-to-audio': '声音',
  'remove-background': '去背景',
  segment: '选出物体',
  'video-interpolate': '插帧',
  'video-upscale': '视频放大',
  'video-to-audio': '配音',
  'text-to-speech': '朗读',
} satisfies Record<KnownCapability, string>
const named: Partial<Record<Capability, string>> = CAPABILITY_NAMES

/** What capability `c` is called, or undefined for one a step plugin and a backend agree on that the app does not know. */
export const capabilityName = (c: Capability): string | undefined => named[c]

/** A moment as people in China write it: 2026/12/2 19:37:10. */
export const dateTime = (time: number | string): string => new Date(time).toLocaleString('zh-CN', { hour12: false })

/** The tags of what a model can do in the model menu, in the order they show, each with the capabilities that earn it. */
const CAPABILITY_TAGS: [string, Capability[]][] = [
  [CAPABILITY_NAMES['image-to-image'], ['image-to-image']],
  [CAPABILITY_NAMES.inpaint, ['inpaint']],
  [CAPABILITY_NAMES.references, ['references']],
  [CAPABILITY_NAMES.control, ['control']],
  [CAPABILITY_NAMES['text-to-video'], ['text-to-video', 'image-to-video']],
  [CAPABILITY_NAMES['last-frame'], ['last-frame']],
]

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? (sorted[mid] ?? 0) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
}

/** What a model can do, as tags in a fixed order. */
export const capabilityTags = (capabilities: readonly Capability[]): string[] =>
  CAPABILITY_TAGS.filter(([, needs]) => needs.some((c) => capabilities.includes(c))).map(([tag]) => tag)

/**
 * About how long a run of `model` takes on its backend, in seconds: as the backend declares, or else the median of the
 * runs of it there among `results` (the project's), so one slow run does not set it. A run from before results said
 * where they were made counts for every backend.
 */
export function runSeconds(model: BackendModel, results: readonly Result[]): number | undefined {
  const here = (made: NonNullable<Result['made']>) => (made.provenance?.backend.id ?? model.backend) === model.backend
  const runs = results.flatMap(({ made }) => (made?.recipe.model === model.id && made.ms !== undefined && here(made) ? [made.ms] : []))
  return model.seconds ?? (runs.length ? median(runs) / 1000 : undefined)
}

/** Model families by the library's names for them. */
const FAMILIES: Record<string, string> = {
  sd1: 'SD 1.5',
  sd2: 'SD 2',
  sdxl: 'SDXL',
  sd3: 'SD 3',
  flux: 'Flux',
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

/** What a run under way costs, to follow its state: ` · 约 ¥0.30`; a run with no price says nothing. */
export const costText = ({ cost }: { cost?: Cost }): string => (cost ? ` · 约 ${money(cost)}` : '')

const PER: Record<Price['per'], string> = { run: '次', second: '秒', megapixel: '百万像素', hour: '小时' }

/** A model's price as the user reads it: US$0.04/次, ¥0.99/秒. */
export const priceText = (price: Price): string => `${money(price)}/${PER[price.per]}`

/** `verb` before a credential's title, spaced as Chinese text spaces a Latin word: 需要 API 密钥, 粘贴访问令牌. */
const before = (verb: string, title: string): string => `${verb}${/^[A-Za-z0-9]/.test(title) ? ' ' : ''}${title}`

/** What a backend still needs before it runs, from the title of the missing credential: 需要 API 密钥. */
export const needsText = (missing: string): string => before('需要', missing)

/** What a credential's field asks for while it is empty: 粘贴 API 密钥. */
export const pasteText = (title: string): string => before('粘贴', title)

/** ⌘ on a Mac, Ctrl elsewhere, for shortcut hints. */
export const MOD = navigator.platform.startsWith('Mac') ? '⌘' : 'Ctrl+'
