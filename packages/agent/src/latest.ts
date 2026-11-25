import { modelPattern, type LoginProvider } from '@picreation/plugin-api'

/**
 * The newest model of a family, found by version rather than by date: pi's catalog has no release dates, and a provider
 * adds ids like `claude-opus-5-5` without notice. The version is the pattern's capture groups, compared as numbers
 * from the first, a missing group counting as 0. The fallback stands in only while the provider lists nothing.
 */
export function latestModel(models: readonly { id: string }[], rule: LoginProvider['defaultModel']): string {
  if (models.length === 0) return rule.fallback
  const pattern = modelPattern(rule.pattern)
  if (!pattern) throw new Error(`${rule.pattern} is not a regular expression`)
  let best: { id: string; version: number[] } | undefined
  for (const { id } of models) {
    const found = pattern.exec(id)
    if (!found) continue
    const version = found.slice(1).map((part) => Number(part ?? 0))
    if (!best || newer(version, best.version)) best = { id, version }
  }
  if (!best) throw new Error(`no model in the list matches ${rule.pattern}`)
  return best.id
}

function newer(a: number[], b: number[]): boolean {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const [x, y] = [a[i] ?? 0, b[i] ?? 0]
    if (x !== y) return x > y
  }
  return false
}
