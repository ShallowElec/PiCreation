import type { NodeRecord, ProjectDocument } from '@picreation/core'
import { describe, expect, it } from 'vitest'
import { newView, readView, savedViews, VIEW } from './savedView'

const view = (id: string, params: Record<string, unknown>): NodeRecord => ({ id, type: VIEW, position: { x: 10, y: 20 }, params })
const docOf = (...nodes: NodeRecord[]): ProjectDocument => ({ nodes: Object.fromEntries(nodes.map((n) => [n.id, n])), edges: {} })
const good = { name: '视图 1', w: 1200, h: 800, order: 1 }

describe('readView', () => {
  it.each<[string, Record<string, unknown>, boolean]>([
    ['a named area', good, true],
    ['an area at a fractional order', { ...good, order: 1.5 }, true],
    ['no name', { ...good, name: '' }, false],
    ['a name of only spaces', { ...good, name: '  ' }, false],
    ['no width', { ...good, w: 0 }, false],
    ['a negative height', { ...good, h: -5 }, false],
    ['no order', { name: '视图 1', w: 1200, h: 800 }, false],
    ['a size that is not a number', { ...good, w: '1200' }, false],
  ])('reads %s as a view: %s', (_, params, ok) => {
    expect(readView(view('v', params)) !== null).toBe(ok)
  })
})

describe('savedViews', () => {
  it('lists the views by order with their areas, leaving out other nodes', () => {
    const doc = docOf(
      view('b', { ...good, name: '后', order: 2 }),
      { id: 'f', type: 'frame', position: { x: 0, y: 0 }, params: { name: '分组', w: 10, h: 10, collapsed: false } },
      view('a', { ...good, name: '前', order: 1 }),
    )
    expect(savedViews(doc)).toEqual([
      { id: 'a', name: '前', rect: { x: 10, y: 20, w: 1200, h: 800 } },
      { id: 'b', name: '后', rect: { x: 10, y: 20, w: 1200, h: 800 } },
    ])
  })
})

describe('newView', () => {
  it.each<[string, ProjectDocument, string, number]>([
    ['the first view', docOf(), '视图 1', 1],
    ['after the last', docOf(view('a', { ...good, name: '海边', order: 4 })), '视图 1', 5],
    ['with the lowest number not taken', docOf(view('a', { ...good, name: '视图 2', order: 1 }), view('b', good)), '视图 3', 2],
    ['filling a gap a deleted view left', docOf(view('a', { ...good, name: '视图 2', order: 2 })), '视图 1', 3],
  ])('names and orders %s', (_, doc, name, order) => {
    expect(newView(doc, { x: 1, y: 2, w: 300, h: 200 })).toEqual({ position: { x: 1, y: 2 }, params: { name, w: 300, h: 200, order } })
  })
})
