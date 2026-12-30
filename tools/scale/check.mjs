// Holds the renderer's stylesheets to the type sizes and corners of packages/starry/src/tokens.css, and to colours by
// name. What was off before the scale is counted in allowed.json, by file and kind, and may only shrink.
import { globSync, readFileSync, writeFileSync } from 'node:fs'

const here = (path) => new URL(path, import.meta.url)
const RENDERER = here('../../apps/desktop/src/renderer/')
const ALLOWED = here('allowed.json')
const SHRINK = 'node tools/scale/check.mjs --shrink'

const tokens = readFileSync(here('../../packages/starry/src/tokens.css'), 'utf8')
const steps = (letter) => [...tokens.matchAll(new RegExp(`--sr-${letter}(\\d+):`, 'g'))].map((m) => Number(m[1]))
const SCALE = { font: { letter: 'f', steps: steps('f') }, radius: { letter: 'r', steps: steps('r') } }

/** The parts of a value, split at spaces and slashes outside brackets. */
function parts(value) {
  let depth = 0
  const cut = [...value].map((c) => {
    depth += Number(c === '(') - Number(c === ')')
    return depth === 0 && /[\s/]/.test(c) ? '\0' : c
  })
  return cut.join('').split('\0').filter(Boolean)
}
/** The names tokens.css gives a value, which no stylesheet gives another. */
const defined = new Set([...tokens.matchAll(/^\s*(--sr-[\w-]+)\s*:/gm)].map((m) => m[1]))
const KEYWORD = /^(?:0|inherit|initial|unset|revert|revert-layer)$/

/** Whether `part` is a step of the scale, alone or times one variable, as what keeps its size on the canvas is. */
function onScale(part, kind) {
  const names = [...SCALE[kind].steps.map((n) => SCALE[kind].letter + n), ...(kind === 'radius' ? ['round'] : [])]
  const step = `var\\(--sr-(?:${names.join('|')})\\)`
  const factor = 'var\\(--[\\w-]+\\)'
  return new RegExp(`^(?:${step}|calc\\(\\s*(?:${step}\\s*\\*\\s*${factor}|${factor}\\s*\\*\\s*${step})\\s*\\))$`).test(part)
}

/** Whether the size in `font` value is a step: it is the first part after the style and weight, so a step later on is no size. */
function fontOnScale(value) {
  const size = parts(value).find((part) => !/^(?:\d{1,4}|normal|italic|oblique|bold|bolder|lighter|small-caps)$/.test(part))
  return !!size && onScale(size, 'font')
}

function use(value, kind) {
  const { letter, steps } = SCALE[kind]
  const px = Number(/([\d.]+)px/.exec(value)?.[1])
  if (kind === 'radius' && (px > 24 || value.includes('%'))) return 'var(--sr-round)'
  if (!px) return `one of ${steps.map((n) => `var(--sr-${letter}${n})`).join(', ')}, 0 or inherit`
  return `var(--sr-${letter}${steps.toSorted((a, b) => Math.abs(a - px) - Math.abs(b - px) || a - b)[0]})`
}

/** What in stylesheet `css` is off the scale: its kind, line and value, and what to use instead. */
function findings(css) {
  const found = []
  // Comments go, their lines stay.
  const text = css.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ' '))
  for (const { 1: written, 2: value, index } of text.matchAll(/([\w-]+)\s*:\s*([^;{}]+)(?=[;}])/g)) {
    const name = written.toLowerCase()
    const line = text.slice(0, index).split('\n').length
    const all = parts(value.replace('!important', ''))
    const add = (kind, value, use) => found.push({ kind, line, value: value.trim().replace(/\s+/g, ' '), use })
    if (name === 'font-size' && !all.every((part) => KEYWORD.test(part) || onScale(part, 'font'))) add('font', value, use(value, 'font'))
    if (name === 'font' && !KEYWORD.test(value.trim()) && !fontOnScale(value)) add('font', value, use(value, 'font'))
    if (/^(-webkit-)?border(-\w+)*-radius$/.test(name) && !all.every((part) => KEYWORD.test(part) || onScale(part, 'radius')))
      add('radius', value, use(value, 'radius'))
    if (defined.has(name) || /^--sr-[fr]\d/.test(name)) add('token', written, 'it as tokens.css defines it')
    for (const [hex] of value.replace(/url\([^)]*\)/g, '').matchAll(/#[\da-f]{3,8}\b/gi))
      add('hex', hex, 'a colour variable of packages/starry/src/tokens.css')
  }
  return found
}

const KINDS = ['font', 'radius', 'hex', 'token']
const count = (css, kind) => findings(css).filter((f) => f.kind === kind).length

/** What is wrong with `files` (stylesheets by path) beside the `allowed` counts; empty when all is well. */
export function check(files, allowed) {
  return [...new Set([...Object.keys(files), ...Object.keys(allowed)])].flatMap((file) =>
    KINDS.flatMap((kind) => {
      const found = findings(files[file] ?? '').filter((f) => f.kind === kind)
      const most = allowed[file]?.[kind] ?? 0
      if (found.length < most) return [`${file}: ${found.length} ${kind} off the scale, ${most} listed. Shrink the list: ${SHRINK}`]
      if (found.length === most) return []
      const over = `${file}: ${found.length} ${kind} off the scale, ${most} allowed`
      return [over, ...found.map((f) => `  ${file}:${f.line} ${f.value}: use ${f.use}`)]
    }),
  )
}

/** The counts of `files` as they are now. Throws when one would rise above `allowed`. */
export function shrink(files, allowed) {
  const next = {}
  for (const file of Object.keys(files).sort()) {
    const counts = KINDS.map((kind) => [kind, count(files[file], kind)]).filter(([, n]) => n)
    for (const [kind, n] of counts) {
      const most = allowed[file]?.[kind] ?? 0
      if (n > most) throw new Error(`${file}: ${n} ${kind} off the scale, ${most} allowed. The list only shrinks: fix the stylesheet.`)
    }
    if (counts.length) next[file] = Object.fromEntries(counts)
  }
  return next
}

if (import.meta.main) {
  const paths = globSync('**/*.css', { cwd: RENDERER }).map((path) => path.replaceAll('\\', '/'))
  const files = Object.fromEntries(paths.sort().map((path) => [path, readFileSync(new URL(path, RENDERER), 'utf8')]))
  const allowed = JSON.parse(readFileSync(ALLOWED, 'utf8'))
  if (process.argv.includes('--shrink')) writeFileSync(ALLOWED, `${JSON.stringify(shrink(files, allowed), null, 2)}\n`)
  else {
    const wrong = check(files, allowed)
    if (wrong.length) {
      console.error(wrong.join('\n'))
      process.exitCode = 1
    }
  }
}
