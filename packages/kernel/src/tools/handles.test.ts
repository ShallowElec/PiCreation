import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { handle, Handles, resolveHandles } from './handles'

describe('Handles', () => {
  it('gives each record one short handle per kind and maps it back', () => {
    const handles = new Handles()
    expect([handles.of('p', 'id-a'), handles.of('p', 'id-b'), handles.of('f', 'id-c'), handles.of('p', 'id-a')]).toEqual([
      'p1',
      'p2',
      'f1',
      'p1',
    ])
    expect(handles.id('p', 'p2', 'input')).toBe('id-b')
    expect(handles.id('f', 'f1', 'input')).toBe('id-c')
  })

  it('resolves handles in nested, optional and nullable fields and leaves other strings as they are', () => {
    const handles = new Handles()
    const [picture, frame] = [handles.of('p', 'id-a'), handles.of('f', 'id-f')]
    const schema = z.toJSONSchema(
      z.object({
        name: z.string(),
        frame: handle('f').optional(),
        base: handle('p').nullable(),
        groups: z.array(z.object({ items: z.array(handle('p')) })),
      }),
    )
    expect(resolveHandles(schema, { name: 'p1', frame, base: picture, groups: [{ items: [picture] }] }, handles)).toEqual({
      name: 'p1',
      frame: 'id-f',
      base: 'id-a',
      groups: [{ items: ['id-a'] }],
    })
    expect(resolveHandles(schema, { name: 'x', base: null, groups: [] }, handles)).toEqual({ name: 'x', base: null, groups: [] })
  })
})
