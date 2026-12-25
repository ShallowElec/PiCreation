/**
 * What a call says of itself for the catalogue of actions (`catalogue.ts`), and the risks of single arguments, for a
 * call whose arguments differ in them: each is marked where its schema is, as `absolutePath` marks a path, so a new
 * field is said, or missed, where it is written.
 */
import type { Risk } from '@picreation/core'
import type { z } from 'zod'

export const RISKS: Readonly<Record<Risk, string>> = {
  money: '花钱',
  purge: '彻底删除',
  overwrite: '覆盖',
  code: '安装或运行代码',
  expose: '对外暴露',
  send: '发到外部',
  rights: '密钥与权利',
  interrupt: '打断工作',
}

/**
 * The risks of what a plugin brings, a setting or a command, which the plugin interface has no way to say yet: those of
 * the class nobody but the person decides. A plugin could say its own by a field `risks` of its `contributes.commands`
 * and `contributes.settings`, of these same kinds; one that says nothing would stay here.
 */
export const PLUGIN_UNSAID: readonly Risk[] = ['rights']

/** The JSON Schema keyword a field's risks are under: the same for any value, or by its value as text. */
export const RISKS_KEYWORD = 'x-picreation-risks'

type ByValue = Readonly<Record<string, readonly Risk[]>>
type Marked = readonly Risk[] | ByValue

/** Marks a field with what changing it risks: `z.boolean().meta(risks('code'))`, and `risks()` for nothing. */
export const risks = (...said: Risk[]) => ({ [RISKS_KEYWORD]: said })

/** Marks a field of few values, each of which it must name: `z.boolean().meta(risksBy({ true: ['expose'], false: [] }))`. */
export const risksBy = (said: ByValue) => ({ [RISKS_KEYWORD]: said })

type Schema = z.core.JSONSchema.BaseSchema

/** The risks of the arguments, and the paths of those that say none, each of which could be anything. */
export interface FieldRisks {
  risks: Risk[]
  unsaid: string[]
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * The risks of `args` by the marks in `schema`, the JSON Schema of a call's arguments: only of what `args` holds, or of
 * all it could hold when none are given. A value no mark names is unsaid too, so a new one is not taken for harmless.
 */
export function fieldRisks(schema: Schema, ...given: [args?: unknown]): FieldRisks {
  const found = new Set<Risk>()
  const unsaid: string[] = []
  const add = (said: readonly Risk[]) => said.forEach((r) => found.add(r))
  const walk = (at: Schema, path: string, value: { is: unknown } | null) => {
    const said = at[RISKS_KEYWORD] as Marked | undefined
    if (said) {
      if (isRisks(said)) return add(said)
      if (!value) return Object.values(said).forEach(add)
      const named = said[String(value.is)]
      return named ? add(named) : void unsaid.push(`${path}=${String(value.is)}`)
    }
    const parts = at.anyOf ?? at.oneOf ?? at.allOf
    if (parts) return parts.forEach((part) => walk(part as Schema, path, value))
    if (at.type === 'null') return
    if (at.properties) {
      for (const [key, field] of Object.entries(at.properties)) {
        if (value && !(isObject(value.is) && value.is[key] !== undefined)) continue
        walk(field as Schema, `${path}.${key}`, value && { is: (value.is as Record<string, unknown>)[key] })
      }
      return
    }
    if (at.prefixItems) {
      at.prefixItems.forEach((item, i) => {
        if (value && !(Array.isArray(value.is) && value.is[i] !== undefined)) return
        walk(item as Schema, `${path}[${i}]`, value && { is: (value.is as unknown[])[i] })
      })
      return
    }
    unsaid.push(path)
  }
  walk(schema, '', given.length ? { is: given[0] } : null)
  return { risks: [...found], unsaid }
}

const isRisks = (said: Marked): said is readonly Risk[] => Array.isArray(said)
