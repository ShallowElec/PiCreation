/** Reading answers by path, and writing requests from templates; see the format in plugin-api's provider.ts. */
import type { Json } from '@picreation/plugin-api'

/** The values at a dotted path, `[]` fanning out over an array's items; null counts as no value. */
export function select(value: unknown, path: string): unknown[] {
  let current: unknown[] = [value]
  for (const part of path.split('.')) {
    const each = part.endsWith('[]')
    const key = each ? part.slice(0, -2) : part
    current = current.flatMap((v) => {
      const next = v !== null && typeof v === 'object' ? (v as Record<string, unknown>)[key] : undefined
      if (next === undefined || next === null) return []
      return each ? (Array.isArray(next) ? (next as unknown[]) : []) : [next]
    })
  }
  return current
}

export const first = (value: unknown, path: string): unknown => select(value, path)[0]

/** Something a template can ask for a part of that takes work to make, such as a picture's base64. */
export interface Lazy {
  get(part: string): Promise<unknown>
}

const isLazy = (v: unknown): v is Lazy => v !== null && typeof v === 'object' && typeof (v as Partial<Lazy>).get === 'function'

/** A variable's value by its dotted name, or undefined. */
async function lookup(variables: Record<string, unknown>, name: string): Promise<unknown> {
  let value: unknown = variables
  const parts = name.split('.')
  for (let i = 0; i < parts.length; i++) {
    if (isLazy(value)) return value.get(parts.slice(i).join('.'))
    value = value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[parts[i] ?? ''] : undefined
    if (value === undefined || value === null) return undefined
  }
  return value
}

const WHOLE = /^\{\{\s*([\w.]+)\s*(\|\s*string\s*)?\}\}$/
const PART = /\{\{\s*([\w.]+)\s*\}\}/g

/** A template filled in; undefined when it is left out because a variable it needs has no value. */
export async function render(template: Json, variables: Record<string, unknown>): Promise<unknown> {
  if (typeof template === 'string') {
    const whole = WHOLE.exec(template)
    if (whole) {
      const value = await lookup(variables, whole[1] ?? '')
      return value !== undefined && whole[2] ? String(value) : value
    }
    let missing = false
    const values = await Promise.all(
      [...template.matchAll(PART)].map(async (m) => {
        const value = await lookup(variables, m[1] ?? '')
        if (value === undefined) missing = true
        return String(value)
      }),
    )
    if (missing) return undefined
    let i = 0
    return template.replace(PART, () => values[i++] ?? '')
  }
  if (Array.isArray(template)) {
    const items = await Promise.all(
      template.map(async (item): Promise<unknown[]> => {
        if (item !== null && typeof item === 'object' && !Array.isArray(item) && typeof item['$each'] === 'string') {
          const list = await lookup(variables, item['$each'])
          const each = Array.isArray(list) ? list : []
          return Promise.all(each.map((element) => render(item['do'] ?? null, { ...variables, item: element })))
        }
        return [await render(item, variables)]
      }),
    )
    return items.flat().filter((v) => v !== undefined)
  }
  if (template !== null && typeof template === 'object') {
    if (typeof template['$if'] === 'string')
      return (await lookup(variables, template['$if'])) === undefined ? undefined : render(template['then'] ?? null, variables)
    const entries = await Promise.all(Object.entries(template).map(async ([k, v]) => [k, await render(v, variables)] as const))
    return Object.fromEntries(entries.filter(([, v]) => v !== undefined))
  }
  return template
}
