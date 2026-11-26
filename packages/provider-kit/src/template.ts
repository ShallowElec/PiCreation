/** Reading answers by path, and writing requests from templates; see the format in definition.ts. */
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

/** The variable holding the tables `table:<name>` looks values up in; no template can name it, as `$` is not in a name. */
export const TABLES = '$tables'

const FILTERS = new Set(['string', 'segments', 'uri', 'lower', 'trim', 'number', 'first', 'default', 'prefix', 'table'])

/** `{{name}}` followed by filters, each `|filter` or `|filter:argument`. */
const EXPRESSION = String.raw`\{\{\s*([\w.]+)((?:\s*\|\s*[a-z]+(?::[^|}]*)?)*)\s*\}\}`
const WHOLE = new RegExp(`^${EXPRESSION}$`)
const PART = new RegExp(EXPRESSION, 'g')
const FILTER = /\|\s*([a-z]+)(?::([^|}]*))?/g

/** A filter applied to a value; only `default` and `prefix` make a value of none, the others pass none on. */
async function filter(value: unknown, name: string, argument: string, variables: Record<string, unknown>): Promise<unknown> {
  if (!FILTERS.has(name)) throw new Error(`unknown template filter ${name}`)
  if (name === 'default') return value === undefined ? lookup(variables, argument) : value
  if (name === 'prefix') return value === undefined ? '' : argument + String(value)
  if (value === undefined) return undefined
  const text = String(value)
  switch (name) {
    case 'string':
      return text
    case 'uri':
      return encodeURIComponent(text)
    case 'segments':
      return text.split('/').map(encodeURIComponent).join('/')
    case 'lower':
      return text.toLowerCase()
    case 'trim': {
      // A loop, not /[\s,]+$/: that regular expression takes quadratic time on a long run of spaces inside an answer.
      const edge = (at: number) => text[at] === ',' || text[at]?.trim() === ''
      let start = 0
      let end = text.length
      while (start < end && edge(start)) start++
      while (end > start && edge(end - 1)) end--
      return text.slice(start, end)
    }
    case 'number': {
      const n = typeof value === 'number' ? value : text.trim() === '' ? NaN : Number(text)
      return Number.isFinite(n) ? n : undefined
    }
    case 'first':
      return Array.isArray(value) ? (value[0] ?? undefined) : value
    default: {
      // The key often comes from an answer, so only a table's own keys count, never what every object inherits.
      const table = (variables[TABLES] as Record<string, Record<string, unknown>> | undefined)?.[argument]
      const mapped = table && Object.hasOwn(table, text) ? table[text] : undefined
      return typeof mapped === 'string' ? mapped : undefined
    }
  }
}

/** A variable's value with each of its filters applied in turn. */
async function evaluate(name: string, filters: string, variables: Record<string, unknown>): Promise<unknown> {
  let value = await lookup(variables, name)
  for (const [, filterName = '', argument = ''] of filters.matchAll(FILTER))
    value = await filter(value, filterName, argument.trim(), variables)
  return value
}

/**
 * A template filled in; undefined when it is left out because a variable it needs has no value.
 *
 * Filters, applied left to right: `string` (as text), `uri` (encoded as one URL component), `segments` (a path, each
 * segment encoded), `lower`, `trim` (spaces and commas at either end), `number` (no value when it is not a number),
 * `first` (an array's first item), `default:<name>` (that variable when there is no value), `prefix:<text>` (the text
 * before the value, and empty text, not no value, when there is none) and `table:<name>` (the value looked up in that
 * table under `TABLES`; no value when the table lacks it).
 */
export async function render(template: Json, variables: Record<string, unknown>): Promise<unknown> {
  if (typeof template === 'string') {
    const whole = WHOLE.exec(template)
    if (whole) return evaluate(whole[1] ?? '', whole[2] ?? '', variables)
    let missing = false
    const values = await Promise.all(
      [...template.matchAll(PART)].map(async (m) => {
        const value = await evaluate(m[1] ?? '', m[2] ?? '', variables)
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
