import { emptyDocument } from '@picreation/core'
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

  it('restores task handles in ledger order without reusing a later number', () => {
    const handles = new Handles()
    handles.restoreTask('new', 7)
    handles.restoreTask('old', 2)
    expect(handles.id('t', 't7', 'task')).toBe('new')
    expect(handles.of('t', 'old')).toBe('t2')
    expect(handles.of('t', 'next')).toBe('t8')
  })

  it('tells the oldest revision at which any of the records was last read, and 0 for one never read', () => {
    const handles = new Handles()
    handles.saw(['a', 'b'], { rev: 3, document: emptyDocument() })
    handles.saw(['b'], { rev: 7, document: emptyDocument() })
    expect([handles.readAt(['b']), handles.readAt(['a', 'b']), handles.readAt(['b', 'c'])]).toEqual([7, 3, 0])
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

  const Node: z.ZodType = z.lazy(() => z.object({ picture: handle('p'), children: z.array(Node) }))
  it.each<[string, z.ZodType, unknown, unknown]>([
    [
      'a union of objects',
      z.union([z.object({ kind: z.literal('a'), item: handle('p') }), z.object({ kind: z.literal('b'), frame: handle('f') })]),
      { kind: 'b', frame: 'f1' },
      { kind: 'b', frame: 'id-f' },
    ],
    [
      'a discriminated union',
      z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('a'), item: handle('p') }),
        z.object({ kind: z.enum(['b', 'c']), frame: handle('f') }),
      ]),
      { kind: 'c', frame: 'f1' },
      { kind: 'c', frame: 'id-f' },
    ],
    [
      'a union told apart by its fields',
      z.union([z.object({ item: handle('p') }), z.object({ frame: handle('f') })]),
      { frame: 'f1' },
      { frame: 'id-f' },
    ],
    ['a union of handle kinds', z.object({ t: z.union([handle('p'), handle('f')]) }), { t: 'f1' }, { t: 'id-f' }],
    ['a union of a handle and a word', z.object({ t: z.union([handle('p'), z.literal('all')]) }), { t: 'all' }, { t: 'all' }],
    ['a tuple with a rest', z.tuple([handle('p'), handle('f')], handle('p')), ['p1', 'f1', 'p1'], ['id-a', 'id-f', 'id-a']],
    ['a record', z.record(z.string(), handle('f')), { left: 'f1' }, { left: 'id-f' }],
    [
      'a recursive schema',
      Node,
      { picture: 'p1', children: [{ picture: 'p1', children: [] }] },
      { picture: 'id-a', children: [{ picture: 'id-a', children: [] }] },
    ],
    [
      'an intersection that names a field twice',
      z.intersection(z.record(z.string(), handle('p')), z.object({ at: handle('p') })),
      { at: 'p1', base: 'p1' },
      { at: 'id-a', base: 'id-a' },
    ],
  ])('resolves handles in %s', (_, schema, input, expected) => {
    const handles = new Handles()
    handles.of('p', 'id-a')
    handles.of('f', 'id-f')
    expect(resolveHandles(z.toJSONSchema(schema, { io: 'input' }), input, handles)).toEqual(expected)
  })

  it('accepts a displayed shot number beside a handle, never a raw shot id in its place', () => {
    const handles = new Handles()
    const id = 'shot-id-on-disk'
    const shot = handles.of('h', id)
    const schema = z.toJSONSchema(z.object({ shot: z.union([handle('h'), z.string().regex(/^\d+$/)]) }), { io: 'input' })
    expect(resolveHandles(schema, { shot }, handles)).toEqual({ shot: id })
    expect(resolveHandles(schema, { shot: '01' }, handles)).toEqual({ shot: '01' })
    expect(() => resolveHandles(schema, { shot: id }, handles)).toThrow('not a handle')
  })
  it.each([
    ['a raw id', 'id-a', /"id-a" is not a handle/],
    ['a handle of no kind', 'q9', /q9 names no kind of record/],
  ])('refuses %s that no branch of a union of handles takes', (_, value, error) => {
    const handles = new Handles()
    handles.of('p', 'id-a')
    const schema = z.toJSONSchema(z.object({ t: z.union([handle('p'), handle('f')]) }), { io: 'input' })
    expect(() => resolveHandles(schema, { t: value }, handles)).toThrow(error)
  })
})
