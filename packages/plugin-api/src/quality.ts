import type { ModelChoice } from './backend'

/**
 * The four quality levels the app offers, lowest first, by the ids a model's `levels` maps its own tier ids to. A level,
 * not a tier id, is what is the same across models, so the app can show, compare and sweep them.
 */
export const QUALITY_LEVEL_IDS = ['turbo', 'standard', 'high', 'reference'] as const

export type QualityLevel = (typeof QUALITY_LEVEL_IDS)[number]

/** Tier ids every model may use without mapping them: the levels' own, and the names engines and platforms often give them. */
const KNOWN: Readonly<Record<string, QualityLevel>> = {
  low: 'turbo',
  turbo: 'turbo',
  medium: 'standard',
  standard: 'standard',
  high: 'high',
  reference: 'reference',
}

/** The level a model's tier `tier` is: its own mapping first, then the known ids; undefined for neither. */
export function qualityLevel(tier: string, model?: Pick<ModelChoice, 'levels'>): QualityLevel | undefined {
  const levels = model?.levels
  if (levels && Object.hasOwn(levels, tier)) return levels[tier]
  return Object.hasOwn(KNOWN, tier) ? KNOWN[tier] : undefined
}

/**
 * The first tier of `model` that is no level, neither a known id nor mapped in its `levels`, which the app could
 * neither name nor compare; undefined when every tier is one. A catalog with such a tier is refused.
 */
export const unmappedTier = (model: Pick<ModelChoice, 'tiers' | 'levels'>): string | undefined =>
  model.tiers.find((tier) => qualityLevel(tier, model) === undefined)
