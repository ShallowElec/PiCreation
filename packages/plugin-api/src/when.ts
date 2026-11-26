/**
 * `when` expressions: when a contributed command, key or menu entry applies, over the page's context keys (`canvas`,
 * `depth`, `edit`, `selection`, `library`, and any key the app or a plugin adds). The grammar is `&&`, `||`, `!`,
 * parentheses, a bare `key` (true when its value is true or a non-empty string) and `key == 'value'`; `!` binds
 * tightest, then `&&`, then `||`. A key nobody set is false. Pure, so the page and the manifest check share it.
 */
import { z } from 'zod'

export type WhenContext = Readonly<Record<string, string | boolean | undefined>>

export interface When {
  test(context: WhenContext): boolean
  /** Every key the expression names, in order of first use. */
  readonly keys: readonly string[]
}

type Node = (context: WhenContext) => boolean

const TOKEN = /\s*(?:(&&|\|\||==|!|\(|\))|([A-Za-z_][\w.-]*)|'([^']*)')/y

/** Reads `text`; throws an Error that says what is wrong where. */
function parseWhen(text: string): When {
  const tokens: { op?: string; key?: string; value?: string; at: number }[] = []
  TOKEN.lastIndex = 0
  while (TOKEN.lastIndex < text.length) {
    if (/^\s*$/.test(text.slice(TOKEN.lastIndex))) break
    const at = TOKEN.lastIndex
    const found = TOKEN.exec(text)
    if (!found) throw new Error(`unexpected ${JSON.stringify(text.slice(at).trimStart()[0])} at ${at}`)
    const [, op, key, value] = found
    tokens.push({ ...(op ? { op } : key ? { key } : { value: value ?? '' }), at })
  }
  const keys: string[] = []
  let i = 0
  const peek = () => tokens[i]
  const fail = (wanted: string): never => {
    const token = peek()
    throw new Error(token ? `expected ${wanted} at ${token.at}` : `expected ${wanted} at the end`)
  }
  const or = (): Node => {
    const parts = [and()]
    while (peek()?.op === '||') {
      i++
      parts.push(and())
    }
    return parts.length === 1 ? (parts[0] as Node) : (c) => parts.some((p) => p(c))
  }
  const and = (): Node => {
    const parts = [unary()]
    while (peek()?.op === '&&') {
      i++
      parts.push(unary())
    }
    return parts.length === 1 ? (parts[0] as Node) : (c) => parts.every((p) => p(c))
  }
  const unary = (): Node => {
    if (peek()?.op === '!') {
      i++
      const inner = unary()
      return (c) => !inner(c)
    }
    return primary()
  }
  const primary = (): Node => {
    const token = peek()
    if (token?.op === '(') {
      i++
      const inner = or()
      if (peek()?.op !== ')') fail(')')
      i++
      return inner
    }
    const key = token?.key
    if (key === undefined) return fail('a key')
    i++
    if (!keys.includes(key)) keys.push(key)
    if (peek()?.op !== '==') return (c) => c[key] === true || (typeof c[key] === 'string' && c[key] !== '')
    i++
    const value = peek()?.value
    if (value === undefined) return fail("a 'quoted value'")
    i++
    return (c) => c[key] === value
  }
  if (tokens.length === 0) throw new Error('an empty expression')
  const test = or()
  if (i < tokens.length) fail('&& or ||')
  return { test, keys }
}

/** A manifest field holding a `when` expression; a malformed one makes the manifest a problem that names the field. */
export const whenSchema = z.string().superRefine((text, ctx) => {
  try {
    parseWhen(text)
  } catch (error) {
    ctx.addIssue({ code: 'custom', message: `not a when expression: ${(error as Error).message}` })
  }
})

const parsed = new Map<string, When>()
const ALWAYS: When = { test: () => true, keys: [] }

/**
 * `text` read once and kept, for checking it on every key press; no expression applies always. Only for text the
 * manifest check accepted: it throws on a malformed one.
 */
export function when(text: string | undefined): When {
  if (text === undefined) return ALWAYS
  let found = parsed.get(text)
  if (!found) {
    found = parseWhen(text)
    parsed.set(text, found)
  }
  return found
}
