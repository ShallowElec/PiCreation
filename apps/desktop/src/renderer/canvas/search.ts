/**
 * Finding pictures again by what they were made from, and texts by what they say. A query is words, all of which a
 * picture's name, description or negative, or a text's name or words, must hold, and filters a run must meet: `模型:` (`model:`) part of the model's name or id, `种子:` (`seed:`)
 * the exact seed, `日期:` (`date:`) 今天, 昨天, 本周, a day `2026-11-26` or days `2026-11-01..2026-11-26`, and `喜欢`
 * (`liked`). Filters and words are met together by one result, or by the picture's own recipe. Full-width characters
 * count as their half-width forms, so `种子：４２` is `seed:42`, and a word in quotes is only a word.
 */
import type { ProjectDocument } from '@picreation/core'
import type { ModelChoice } from '@picreation/plugin-api'
import { cardTitle, readImage, runRecipe, type ImageParams, type Recipe } from '@picreation/kernel/shared/image'
import { shotLabel } from '@picreation/kernel/shared/storyboard'
import { readWords } from '@picreation/kernel/shared/text'

export interface Hit {
  node: string
  /** The result that matched best; absent when it was the picture's own recipe. */
  result?: number
  score: number
  /**
   * The words it was found by in their field, as the hit's line of text shows them, `提示词：…海边的灯塔…`, and where in
   * that line the first word of the query is, from `from` up to `to`, to be marked.
   */
  match?: { text: string; from: number; to: number }
  /** Each filter it met, as the list of hits shows them, one chip each: `种子：41`. */
  why: string[]
}

type Filter =
  | { kind: 'model'; text: string }
  /** null for a seed that is not a number, which nothing has. */
  | { kind: 'seed'; seed: number | null }
  /** From and to, half-open, in ms since the epoch; null for a date that cannot be read, which nothing was made on. */
  | { kind: 'date'; range: [number, number] | null }
  | { kind: 'liked' }

const KEYS = new Map<string, 'model' | 'seed' | 'date'>([
  ['模型', 'model'],
  ['model', 'model'],
  ['种子', 'seed'],
  ['seed', 'seed'],
  ['日期', 'date'],
  ['date', 'date'],
])
const LIKED = new Set(['喜欢', 'liked'])

/** Matched without case and with full-width forms as half-width ones. */
const fold = (text: string) => text.normalize('NFKC').toLowerCase()

/**
 * Local midnight of the day `days` after the one of `at`, counted by the calendar: a day across a change of the clocks
 * is not 24 hours long.
 */
const midnight = (at: number, days = 0) => {
  const d = new Date(at)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days).getTime()
}

/** A `YYYY-MM-DD` day's midnight, or null when it is not a day of the calendar, such as 2026-02-30. */
function day(text: string): number | null {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text)
  if (!m) return null
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const at = new Date(y, mo - 1, d)
  return at.getFullYear() === y && at.getMonth() === mo - 1 && at.getDate() === d ? at.getTime() : null
}

function dates(text: string, now: number): Filter {
  const today = midnight(now)
  if (text === '今天') return { kind: 'date', range: [today, midnight(now, 1)] }
  if (text === '昨天') return { kind: 'date', range: [midnight(now, -1), today] }
  // From Monday, as the week starts on a Chinese calendar.
  if (text === '本周') return { kind: 'date', range: [midnight(now, -((new Date(now).getDay() + 6) % 7)), midnight(now, 1)] }
  const [a, b = a, ...more] = text.split('..').map(day)
  if (a == null || b == null || more.length) return { kind: 'date', range: null }
  const [first, last] = a <= b ? [a, b] : [b, a]
  return { kind: 'date', range: [first, midnight(last, 1)] }
}

/** The query's words and filters. A key with nothing after it yet, as while typing `seed:`, asks nothing. */
function parse(query: string, now: number): { words: string[]; filters: Filter[] } {
  const words: string[] = []
  const filters: Filter[] = []
  for (const token of fold(query).match(/"[^"]*"?|[^\s"]+(?:"[^"]*"?)?/g) ?? []) {
    const quoted = token.startsWith('"')
    const bare = token.replaceAll('"', '')
    if (!quoted && LIKED.has(bare)) {
      filters.push({ kind: 'liked' })
      continue
    }
    const colon = token.indexOf(':')
    const kind = !quoted && colon > 0 ? KEYS.get(token.slice(0, colon)) : undefined
    const value = token.slice(colon + 1).replaceAll('"', '')
    if (!kind) {
      if (bare) words.push(bare)
    } else if (value) {
      filters.push(
        kind === 'model'
          ? { kind, text: value }
          : kind === 'seed'
            ? { kind, seed: /^\d+$/.test(value) ? Number(value) : null }
            : dates(value, now),
      )
    }
  }
  return { words, filters }
}

/** What a run of the picture, or its own recipe, or a text, gives to match against. */
interface Facet {
  result?: number
  /** A text's or note's words are its prompt, and it has no model, run or like, so no filter finds it. */
  recipe: (Pick<Recipe, 'prompt' | 'negative'> & { model?: string }) | null
  seed?: number | undefined
  at?: number | undefined
  liked: boolean
}

/** A picture's own recipe is the one it runs with: its prompt joined with the words of a text that feeds it. */
function facets(doc: ProjectDocument, id: string, p: ImageParams): Facet[] {
  const recipe = p.recipe && runRecipe(doc, id, p.recipe)
  const own: Facet = { recipe, seed: recipe?.seed ?? undefined, liked: false }
  return [
    own,
    ...p.results.map((r, result) => ({ result, recipe: r.made?.recipe ?? null, seed: r.made?.seed, at: r.made?.at, liked: !!r.liked })),
  ]
}

/**
 * Where words are looked for, the first of equally good matches saying where: the description before the name, which
 * the list of hits shows anyway and which is usually the description's start.
 */
const FIELDS = [
  ['提示词', 'prompt'],
  ['名称', 'name'],
  ['反向提示词', 'negative'],
] as const

/** A letter or digit: what words are made of. */
const WORD = /[\p{L}\p{N}]/u

/** How well `word` is in `text`: 3 at its start, 2 as a word of its own, 1 inside one, 0 not at all. */
function grade(text: string, word: string): { score: number; at: number } {
  const first = text.indexOf(word)
  if (first <= 0) return { score: first === 0 ? 3 : 0, at: first }
  // A word of its own begins after something that is not a letter or digit; Chinese, written without spaces, rarely does.
  for (let at = first; at !== -1; at = text.indexOf(word, at + 1)) {
    if (!WORD.test(text[at - 1] ?? '')) return { score: 2, at }
  }
  return { score: 1, at: first }
}

/**
 * How much of a text a hit shows before its match and after it, in columns, before cutting at a word: the match
 * stays near the start of the hit's one line, where the line's own ellipsis does not reach it. Counting columns
 * rather than characters keeps that true of Chinese, whose characters are twice as wide as Latin letters.
 */
const BEFORE = 24
const AFTER = 20

/** Scripts written without spaces between words, which a snippet may cut after any character of. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u

/** Characters that take two columns: East Asian scripts and their punctuation. */
const WIDE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u

const columns = (c: string) => (WIDE.test(c) ? 2 : 1)

/** Whether characters `a` and `b` are not of one word, nor halves of one character. */
function apart(a: string, b: string): boolean {
  if (/[\uD800-\uDBFF]/.test(a)) return false
  return !WORD.test(a) || !WORD.test(b) || UNSPACED.test(a) || UNSPACED.test(b)
}

/**
 * The match and the words either side of it, so the hit says what it was found by, with where the match is in it. A cut
 * falls in front of a word's first character and after a word's last, never inside a word or on the comma or space
 * between two.
 */
function snippet(text: string, at: number, length: number): { text: string; from: number } {
  const char = (i: number) => text[i] ?? ''
  let from = at
  for (let room = BEFORE; from > 0 && columns(char(from - 1)) <= room; from--) room -= columns(char(from - 1))
  if (from > 0) while (from < at && !(apart(char(from - 1), char(from)) && WORD.test(char(from)))) from++
  let to = at + length
  for (let room = AFTER; to < text.length && columns(char(to)) <= room; to++) room -= columns(char(to))
  if (to < text.length) while (to > at + length && !(apart(char(to - 1), char(to)) && WORD.test(char(to - 1)))) to--
  const lead = from > 0 ? '…' : ''
  return { text: `${lead}${text.slice(from, to)}${to < text.length ? '…' : ''}`, from: lead.length + at - from }
}

/** Whether rank `a` comes before `b`, comparing in order. */
function ahead(a: readonly number[], b: readonly number[]): boolean {
  const i = a.findIndex((v, k) => v !== b[k])
  return i !== -1 && (a[i] ?? 0) > (b[i] ?? 0)
}

const pad = (n: number) => String(n).padStart(2, '0')
const when = (at: number) => {
  const d = new Date(at)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** How a facet meets the query, or null when it does not. */
function meet(
  name: string,
  facet: Facet,
  query: ReturnType<typeof parse>,
  modelName: (id: string) => string,
): { score: number; match?: Hit['match']; why: string[] } | null {
  const why: string[] = []
  let match: Hit['match']
  let score = 0
  for (const [i, word] of query.words.entries()) {
    let best: { score: number; at: number; label: string; text: string } | null = null
    for (const [label, field] of FIELDS) {
      const text = (field === 'name' ? name : facet.recipe?.[field]) ?? ''
      const g = grade(fold(text), word)
      if (g.score > (best?.score ?? 0)) best = { ...g, label, text: text.normalize('NFKC') }
    }
    if (!best) return null
    score += best.score
    if (i === 0) {
      const cut = snippet(best.text, best.at, word.length)
      const from = best.label.length + 1 + cut.from
      match = { text: `${best.label}：${cut.text}`, from, to: from + word.length }
    }
  }
  for (const f of query.filters) {
    if (f.kind === 'liked') {
      if (!facet.liked) return null
      why.push('喜欢')
    } else if (f.kind === 'seed') {
      if (f.seed === null || facet.seed !== f.seed) return null
      why.push(`种子：${f.seed}`)
    } else if (f.kind === 'model') {
      const model = facet.recipe?.model
      if (!model || !(fold(model).includes(f.text) || fold(modelName(model)).includes(f.text))) return null
      why.push(`模型：${modelName(model)}`)
    } else {
      const at = facet.at
      if (!f.range || at === undefined || at < f.range[0] || at >= f.range[1]) return null
      why.push(`日期：${when(at)}`)
    }
  }
  return { score, match, why }
}

/**
 * The pictures, texts and notes of `doc` that `query` finds, best first: a word at the start of a field before one on its
 * own before one inside another, then the newest made. A query that asks nothing finds nothing. `models` give the names
 * the model filter also matches; `now` is when 今天 is.
 */
export function search(
  query: string,
  ctx: { doc: ProjectDocument; models: readonly Pick<ModelChoice, 'id' | 'name'>[]; now: number },
): Hit[] {
  const parsed = parse(query, ctx.now)
  if (!parsed.words.length && !parsed.filters.length) return []
  const names = new Map(ctx.models.map((m) => [m.id, m.name]))
  const modelName = (id: string) => names.get(id) ?? id
  const found: { hit: Hit; at: number }[] = []
  for (const node of Object.values(ctx.doc.nodes)) {
    const t = readWords(node)
    const met = t && meet(t.name, { recipe: { prompt: t.text, negative: '' }, liked: false }, parsed, modelName)
    if (met) found.push({ hit: { node: node.id, ...met }, at: -1 })
    const p = readImage(node)
    if (!p) continue
    // A picture of a shot is asked for by the shot's number too, which its badge says.
    const names = [cardTitle(ctx.doc, p), p.shotId && shotLabel(ctx.doc.nodes, p.shotId)].filter((name) => name !== undefined)
    // Of equally good matches, the result the picture shows, then the newest.
    const rank = (f: Facet, score: number) => [score, f.result === p.current ? 1 : 0, f.at ?? -1] as const
    let best: { facet: Facet; score: number; match?: Hit['match']; why: string[] } | null = null
    for (const facet of facets(ctx.doc, node.id, p)) {
      const met = names.reduce<ReturnType<typeof meet>>((found, name) => found ?? meet(name, facet, parsed, modelName), null)
      if (met && (!best || ahead(rank(facet, met.score), rank(best.facet, best.score)))) best = { facet, ...met }
    }
    if (!best) continue
    const { facet, ...why } = best
    found.push({ hit: { node: node.id, ...(facet.result === undefined ? {} : { result: facet.result }), ...why }, at: facet.at ?? -1 })
  }
  return found.sort((a, b) => b.hit.score - a.hit.score || b.at - a.at).map((f) => f.hit)
}
