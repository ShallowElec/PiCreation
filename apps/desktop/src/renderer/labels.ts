/** How the backend's words are shown. */
import type { Cost, Price } from '@picreation/plugin-api'
import type { BackendInfo, Offers } from '@picreation/kernel/shared/api'
import type { Role } from '@picreation/kernel/shared/image'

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
