import type { Effect } from '@picreation/core'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { handle } from './handles'
import { ToolRegistry, type ToolDef } from './registry'

const tool = (
  name: string,
  source: ToolDef['source'] = 'builtin',
  more: Partial<Pick<ToolDef<unknown>, 'effect' | 'input' | 'audience'>> = {},
): ToolDef<unknown> => ({
  name,
  title: name,
  description: `Does ${name}.`,
  effect: 'read',
  input: z.object({ items: z.array(handle('p')), page: z.int().default(1) }),
  ...(source === 'builtin' ? { source, does: [] } : { source }),
  run: async () => ({ text: name }),
  ...more,
})

describe('ToolRegistry', () => {
  it('lists the same tools in the same order with the same schemas whatever order they were registered in', () => {
    const defs = [
      tool('zoom'),
      tool('b_tool', 'plugin:zeta'),
      tool('a_tool', 'plugin:alpha'),
      tool('arrange'),
      tool('a_tool2', 'plugin:zeta'),
    ]
    const listed = (order: ToolDef<unknown>[]) => {
      const registry = new ToolRegistry()
      for (const def of order) registry.register({ ...def })
      return registry.list('mcp').map((def) => ({ name: def.name, schema: JSON.stringify(registry.schema(def)) }))
    }
    const first = listed(defs)
    expect(first.map((t) => t.name)).toEqual(['arrange', 'zoom', 'a_tool', 'a_tool2', 'b_tool'])
    expect(listed([...defs].reverse())).toEqual(first)
  })

  it('shows a model closed objects without the handle marks', () => {
    const registry = new ToolRegistry()
    const def = tool('look')
    registry.register(def)
    expect(registry.schema(def)).toMatchObject({ type: 'object', additionalProperties: false })
    expect(JSON.stringify(registry.schema(def))).not.toContain('x-picreation-handle')
  })

  it.each<[string, ToolDef<unknown>]>([
    ['a name that is not snake_case', tool('Look-Around')],
    ['an effect outside the four', tool('look', 'plugin:x', { effect: 'admin' as Effect })],
    ['an input that is not an object', tool('look', 'builtin', { input: z.string() })],
    ['a handle where handles are not resolved', tool('look', 'builtin', { input: z.object({ names: z.record(handle('p'), z.string()) }) })],
    [
      'a handle of an unknown kind',
      tool('look', 'plugin:x', { input: z.object({ item: z.string().meta({ 'x-picreation-handle': 'q' }) }) }),
    ],
  ])('refuses a tool with %s', (_, def) => {
    expect(() => new ToolRegistry().register(def)).toThrow()
  })

  it('refuses a second tool of the same name', () => {
    const registry = new ToolRegistry()
    registry.register(tool('look'))
    expect(() => registry.register(tool('look', 'plugin:x'))).toThrow('registered already')
  })
})
