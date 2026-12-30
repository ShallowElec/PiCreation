import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { check, shrink } from './check.mjs'

it.each([
  ['a font size', 'a {\n  font-size: 12.5px;\n}', '12.5px: use var(--sr-f12)'],
  ['a font size inside font', "a {\n  font: 600 17px/21px 'Inter';\n}", "600 17px/21px 'Inter': use var(--sr-f16)"],
  ['a font size beside a step that is not the size', 'a {\n  font: 11px var(--sr-f12);\n}', '11px var(--sr-f12): use var(--sr-f12)'],
  ['a font size over a step', 'a {\n  font: 600 11px / var(--sr-f16) serif;\n}', 'use var(--sr-f12)'],
  ['a font size by name', 'a {\n  font: small var(--sr-f12);\n}', 'use one of'],
  ['a fluid font size', 'a {\n  font-size: clamp(var(--sr-f12), 2vw, var(--sr-f20));\n}', 'use one of var(--sr-f24)'],
  ['a radius', 'a {\n  border-radius: 8px;\n}', '8px: use var(--sr-r6)'],
  ['a round written by hand', 'a {\n  border-radius: 50%;\n}', '50%: use var(--sr-round)'],
  ['one corner among good ones', 'a {\n  border-radius: 0 var(--sr-r4) 9px 0;\n}', 'use var(--sr-r10)'],
  ['a single corner', 'a {\n  border-top-left-radius: 14px;\n}', '14px: use var(--sr-r16)'],
  [
    'a hex colour, also as a fallback',
    'a {\n  color: var(--x, #fff0be)\n}',
    '#fff0be: use a colour variable of packages/starry/src/tokens.css',
  ],
  ['a step made smaller', 'a {\n  font-size: calc(var(--sr-f12) * 0.8);\n}', 'use one of var(--sr-f24)'],
  ['a step with a length taken off', 'a {\n  border-radius: calc(var(--sr-r6) - 2px);\n}', 'use var(--sr-r4)'],
  ['a size in em', 'a {\n  font-size: 0.8em;\n}', '0.8em: use one of'],
  ['a size in rem inside font', 'a {\n  font: 0.7rem/1 serif;\n}', '0.7rem/1 serif: use one of'],
  ['no corner written with a unit', 'a {\n  border-radius: 0px;\n}', ', 0 or inherit'],
  ['the inherited size written in em', 'a {\n  font-size: 1em;\n}', ', 0 or inherit'],
  ['a size in per cent', 'a {\n  font-size: 80%;\n}', '80%: use one of'],
  ['a property in capitals', 'a {\n  FONT-SIZE: 11px;\n}', '11px: use var(--sr-f12)'],
  ['a prefixed radius', 'a {\n  -webkit-border-radius: 9px;\n}', '9px: use var(--sr-r10)'],
  ['a type step redefined', 'a {\n  --sr-f12: 9px;\n}', '--sr-f12: use it as tokens.css defines it'],
  ['a colour redefined', 'a {\n  --sr-star: red;\n}', '--sr-star: use it as tokens.css defines it'],
  ['a round redefined', 'a {\n  --sr-round: 9px;\n}', '--sr-round: use it as tokens.css defines it'],
])('names %s with its line and what to use', (_, css, says) => {
  expect(check({ 'a.css': css }, {})).toEqual([expect.stringContaining('a.css: 1 '), expect.stringMatching(/^ {2}a\.css:2 /)])
  expect(check({ 'a.css': css }, {})[1]).toContain(says)
})

it('passes the scale, a step times a variable, inherited sizes, comments, ids and other variables', () => {
  const css = `/* 11px #fff */ #add:hover { font: var(--sr-f12)/18px ui-monospace, monospace; border-radius: 0 0 var(--sr-r6) var(--sr-round) }
    b { font: inherit; border-radius: calc(var(--inv) * var(--sr-r10)); --sr-field: 1px; mask: url(#fade) }
    i { font-size: calc(var(--sr-f13) * var(--t)); border-radius: inherit; width: 11px }`
  expect(check({ 'a.css': css }, {})).toEqual([])
})

it('has these steps and no others', () => {
  const tokens = readFileSync(new URL('../../packages/starry/src/tokens.css', import.meta.url), 'utf8')
  const steps = [...tokens.matchAll(/--sr-((?:[fr]\d+|round)\s*:[^;]+);/g)].map((m) => m[1])
  expect(steps).toEqual([
    ...['f24: 24px', 'f20: 20px', 'f16: 16px', 'f14: 14px', 'f13: 13px', 'f12: 12px'],
    ...['r4: 4px', 'r6: 6px', 'r10: 10px', 'r16: 16px', 'round: 999px'],
  ])
})

const two = { 'a.css': 'a { color: #111; background: #222; border-radius: 8px }' }

it('allows what is listed and no more', () => {
  expect(check(two, { 'a.css': { hex: 2, radius: 1 } })).toEqual([])
  expect(check(two, { 'a.css': { hex: 1, radius: 1 } })).toHaveLength(3)
})

it('asks for the list to shrink with the stylesheets, also when one is gone', () => {
  const allowed = { 'a.css': { hex: 3, radius: 1 }, 'gone.css': { font: 1 } }
  expect(check(two, allowed)).toEqual([expect.stringContaining('--shrink'), expect.stringContaining('--shrink')])
  expect(shrink(two, allowed)).toEqual({ 'a.css': { radius: 1, hex: 2 } })
})

it('refuses to raise a count', () => {
  expect(() => shrink(two, { 'a.css': { hex: 1, radius: 1 } })).toThrow('2 hex off the scale, 1 allowed')
  expect(() => shrink(two, {})).toThrow('0 allowed')
})
