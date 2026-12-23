import { expect, it, vi } from 'vitest'
import { cardShift, dropOrder, letGo, moveStep, type Drag } from './StateRow'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

it.each([
  ['before the first', 2, -10, [2, 0, 1]],
  ['between the first and second', 2, 50, [0, 2, 1]],
  ['between the second and third', 0, 150, [1, 0, 2]],
  ['after the last', 0, 250, [1, 2, 0]],
  ['back in its own place', 1, 110, [0, 1, 2]],
])('dropping a state card %s keeps the expected order', (_, from, x, order) => {
  expect(dropOrder([0, 100, 200], from, x)).toEqual(order)
})

const dragged = (from: number, dx: number, order: number[]): Drag => ({ ids: '', from, dx, order, middles: [0, 100, 200], dropped: false })

it.each([
  ['let go without a new order', dragged(1, 30, [0, 1, 2]), true],
  ['cancelled', dragged(2, -160, [0, 2, 1]), false],
])('a card drag %s glides every card home without a document change', (_, drag, drop) => {
  const settled = letGo(drag, drop)
  expect(settled.order).toBeNull()
  expect([0, 1, 2].map((index) => cardShift(settled.drag, index))).toEqual([0, 0, 0])
})

it('moves only the selected state one place while leaving its data intact', () => {
  const step = (id: string) => ({ id, on: true, kind: 'test:paint', version: 1, settings: { text: id } })
  expect(moveStep([step('a'), step('b'), step('c')], 'b', 1)).toEqual([step('a'), step('c'), step('b')])
})
