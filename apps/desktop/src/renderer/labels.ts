/** How the backend's words are shown. */
import type { Capability, Choice, Cost, Price } from '@picreation/plugin-api'
import type { BackendInfo, BackendModel, Offers } from '@picreation/kernel/shared/api'
import { sameFamily, type Result, type Role } from '@picreation/kernel/shared/image'

const tiers: Record<string, string> = { reference: '精确', high: '高', medium: '中', low: '低', turbo: '极速', standard: '标准' }
export const tierName = (tier: string): string => tiers[tier] ?? tier

/** A model at a tier as the user reads it, `MOSS-Image SFT · 高`; a model with one tier needs no tier. */
export function modelName(backend: BackendInfo, model: string, tier: string): string {
  const m = backend.models.find((x) => x.id === model)
  if (!m) return model
  return m.tiers.length > 1 ? `${m.name} · ${tierName(tier)}` : m.name
}

/** A LoRA's name among the LoRAs a backend offers, as `offersFor` gives them. */
export const loraName = (offers: Pick<Offers, 'loras'>, id: string): string => offers.loras.find((l) => l.id === id)?.name ?? id

/** The tags of what a model can do, in the order they show, each with the capabilities that earn it. */
const CAPABILITY_TAGS: [string, Capability[]][] = [
  ['图生图', ['image-to-image']],
  ['局部重绘', ['inpaint']],
  ['参考图', ['references']],
  ['构图', ['control']],
  ['视频', ['text-to-video', 'image-to-video']],
  ['首尾帧', ['last-frame']],
]

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? (sorted[mid] ?? 0) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
}

/**
 * A model's tags in the model menu: 本机 or 云端; about how long a run takes, as its backend declares or else as the
 * median of the runs of it among `results` (the project's), so one slow run does not set it; then what it can do.
 */
export function modelTags(model: BackendModel, backends: BackendInfo['backends'], results: readonly Result[]): string[] {
  const runs = results.flatMap(({ made }) => (made?.recipe.model === model.id && made.ms !== undefined ? [made.ms] : []))
  const seconds = model.seconds ?? (runs.length ? median(runs) / 1000 : undefined)
  return [
    backends.find((b) => b.id === model.backend)?.cloud ? '云端' : '本机',
    ...(seconds === undefined ? [] : [`≈${Math.max(1, Math.round(seconds))} 秒`]),
    ...CAPABILITY_TAGS.filter(([, needs]) => needs.some((c) => model.capabilities.includes(c))).map(([tag]) => tag),
  ]
}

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

/** An amount as the user reads it: ¥0.50, US$0.04, or `120 credits` for a provider's own unit. */
export const money = ({ amount, currency }: Cost): string =>
  /^[A-Z]{3}$/.test(currency)
    ? new Intl.NumberFormat('zh-CN', { style: 'currency', currency, maximumFractionDigits: amount < 1 ? 3 : 2 }).format(amount)
    : `${Number(amount.toFixed(3))} ${currency}`

/** What a run under way costs, to follow its state: ` · 约 ¥0.30`; a run with no price says nothing. */
export const costText = ({ cost }: { cost?: Cost }): string => (cost ? ` · 约 ${money(cost)}` : '')

const PER: Record<Price['per'], string> = { run: '次', second: '秒', megapixel: '百万像素' }

/** A model's price as the user reads it: US$0.04/次, ¥0.99/秒. */
export const priceText = (price: Price): string => `${money(price)}/${PER[price.per]}`

/** What a backend still needs before it runs, from the title of the missing credential: 需要 API 密钥. */
export const needsText = (missing: string): string => `需要${/^[A-Za-z]/.test(missing) ? ' ' : ''}${missing}`

/** ⌘ on a Mac, Ctrl elsewhere, for shortcut hints. */
export const MOD = navigator.platform.startsWith('Mac') ? '⌘' : 'Ctrl+'

/** Each role's colour, as an oklch hue: the sockets a line lands on and the lines themselves wear it. */
export const roleHue: Record<Role, number> = { reference: 265, init: 40, control: 165, first: 330, last: 95 }
