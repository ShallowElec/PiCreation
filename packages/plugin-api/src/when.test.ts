import { describe, expect, it } from 'vitest'
import { when, type WhenContext } from './when'

describe('when', () => {
  it.each<[string, WhenContext, boolean]>([
    ['canvas', { canvas: true }, true],
    ['canvas', { canvas: false }, false],
    ['canvas && selection', { canvas: true, selection: true }, true],
    ['canvas && selection', { canvas: true }, false],
    ['depth || edit', { edit: true }, true],
    ['!library', { library: true }, false],
    ['!library', {}, true],
    ['!(canvas && selection) || edit', { canvas: true, selection: true }, false],
    ['canvas || depth && edit', { canvas: true }, true],
    ["tool == 'brush'", { tool: 'brush' }, true],
    ["tool == 'brush'", { tool: 'lasso' }, false],
    ['tool', { tool: 'brush' }, true],
    ['picreation.notes.open', { 'picreation.notes.open': true }, true],
    ['unknown', { canvas: true }, false],
  ])('evaluates a context expression: %s over %j', (text, context, expected) => {
    expect(when(text).test(context)).toBe(expected)
  })

  it.each(['', 'canvas &&', '&& canvas', '(canvas', 'canvas)', 'tool == brush', "tool == 'brush", 'canvas & edit', 'canvas selection'])(
    'refuses a malformed expression: %j',
    (text) => {
      expect(() => when(text)).toThrow()
    },
  )
})
