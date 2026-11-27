import { modelPattern, type LoginProvider } from '@picreation/plugin-api'

/**
 * The first version in an id, as `5.1` in `glm-5.1-air`: one to three digits and the dotted parts after them, never a
 * size such as `120b` or `1T`, nor a date or snapshot such as `2509`.
 */
const FIRST_VERSION = /(?<![\d.])\d{1,3}(?:\.\d+)*(?![\d.]*[\dbkmt])/i

/**
 * The newest model of a family, found by version rather than by date: pi's catalog has no release dates, and a provider
 * adds ids like `claude-opus-5-5` without notice. The version is the pattern's capture groups, compared as numbers
 * from the first, a missing group counting as 0. The fallback stands in only while the provider lists nothing.
 *
 * With no rule, as for a provider whose file names none, the version is the first one in each id, and of the models
 * that share it the shortest id wins, the first listed of equal length. A provider names a variant by adding words to
 * its model's id (`glm-5.3-flash`, `k3.1-pro-highspeed`), and price is no guide: a faster or premium tier of a release
 * costs more than its standard model, a small one less.
 */
export function latestModel(models: readonly { id: string }[], rule?: LoginProvider['defaultModel']): string {
  if (!rule) return newestByData(models)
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

function newestByData(models: readonly { id: string }[]): string {
  let best: { id: string; version: number[] } | undefined
  for (const { id } of models) {
    const version = FIRST_VERSION.exec(id)?.[0].split('.').map(Number) ?? []
    if (!best || newer(version, best.version) || (!newer(best.version, version) && id.length < best.id.length)) best = { id, version }
  }
  if (!best) throw new Error('the provider lists no model')
  return best.id
}

function newer(a: number[], b: number[]): boolean {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const [x, y] = [a[i] ?? 0, b[i] ?? 0]
    if (x !== y) return x > y
  }
  return false
}
