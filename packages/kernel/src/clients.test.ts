import { expect, it, vi } from 'vitest'
import { Clients } from './clients'
import type { Principal } from './shared/auth'

const editor: Principal = {
  id: 'a',
  name: 'Editor',
  kind: 'person',
  account: 'alice',
  scopes: ['view', 'edit'],
  createdAt: 0,
  expiresAt: null,
}
const viewer: Principal = { ...editor, id: 'b', name: 'Viewer', scopes: ['view'] }

it('matches every presence requirement on the same connected stream', () => {
  const clients = new Clients(vi.fn(), vi.fn())
  const leaveEditor = clients.connect('tab', editor)
  const leaveViewer = clients.connect('tab', viewer)
  clients.connect('other', { ...editor, account: 'other' })

  expect(clients.present('tab', 'edit', 'alice', 'a')).toBe(true)
  expect(clients.present('tab', 'view', 'alice', 'b')).toBe(true)
  expect(clients.present('tab', 'edit', 'alice', 'b')).toBe(false)
  expect(clients.present('tab', 'edit', 'other', 'a')).toBe(false)
  expect(clients.principalOf('user:b')).toBe(viewer)
  leaveEditor()
  expect(clients.present('tab', 'edit')).toBe(false)
  expect(clients.present(undefined, 'edit', 'alice', 'a')).toBe(false)
  expect(clients.present(undefined, 'edit', 'other', 'a')).toBe(true)
  expect(clients.present('tab', 'view', 'alice', 'b')).toBe(true)
  leaveViewer()
  expect(clients.present('tab')).toBe(false)
})

it('does not count an agent stream as a person who can approve a request on the same tab', () => {
  const clients = new Clients(vi.fn(), vi.fn())
  clients.connect('tab', { ...editor, kind: 'agent' })
  const leave = clients.connect('tab', viewer)
  expect(clients.present('tab', 'view', 'alice', 'b')).toBe(true)
  expect(clients.present('tab', 'edit', 'alice', 'a')).toBe(false)
  leave()
  expect(clients.present('tab')).toBe(true)
  expect(clients.present('tab', 'view', 'alice')).toBe(false)
})

it('releases each principal once per tab but waits for the final stream before releasing the tab', () => {
  const left = vi.fn()
  const waiting = vi.fn()
  const released = vi.fn()
  const clients = new Clients(left, vi.fn(), released)
  const first = clients.connect('tab', editor)
  const second = clients.connect('tab', { ...editor })
  const other = clients.connect('tab', viewer)
  clients.connect('other', viewer)
  clients.whenLeft('tab', waiting)

  second()
  second()
  expect(released).not.toHaveBeenCalled()
  other()
  expect(released.mock.calls).toEqual([['tab', viewer]])
  expect(clients.present('tab', 'edit', 'alice', 'a')).toBe(true)
  expect(clients.present('tab', 'view', 'alice', 'b')).toBe(false)
  expect(left).not.toHaveBeenCalled()
  expect(waiting).not.toHaveBeenCalled()
  first()
  first()
  expect(released.mock.calls).toEqual([
    ['tab', viewer],
    ['tab', editor],
  ])
  expect(left.mock.calls).toEqual([['tab']])
  expect(waiting).toHaveBeenCalledTimes(1)
})

it('preserves selection across a reconnect without attributing it to a colliding tab', () => {
  const changed = vi.fn()
  const clients = new Clients(vi.fn(), changed)
  expect(clients.unambiguous('tab')).toBe(false)
  const first = clients.connect('tab', editor)
  clients.select('tab', ['shot'])
  const second = clients.connect('tab', { ...editor })
  expect(clients.unambiguous('tab')).toBe(true)
  first()
  const other = clients.connect('tab', viewer)
  expect(clients.unambiguous('tab')).toBe(false)
  clients.select('tab', ['unknown'])
  expect(clients.list().map(({ principalId, selected }) => [principalId, selected])).toEqual([
    ['a', ['shot']],
    ['b', []],
  ])
  second()
  expect(clients.unambiguous('tab')).toBe(true)
  expect(changed).toHaveBeenLastCalledWith([expect.objectContaining({ principalId: 'b', selected: [] })])
  clients.select('tab', ['cut'])
  expect(changed).toHaveBeenLastCalledWith([expect.objectContaining({ principalId: 'b', selected: ['cut'] })])
  other()
  expect(clients.unambiguous('tab')).toBe(false)
})

it('drops only the departed device and its scopes when the same principal has an overlapping stream', () => {
  const changed = vi.fn()
  const released = vi.fn()
  const clients = new Clients(vi.fn(), changed, released)
  const desktop = { id: '1', name: 'Desktop', kind: 'desktop' } as const
  const browser = { id: '2', name: 'Browser', kind: 'browser' } as const
  const leave = clients.connect('tab', { ...editor, device: desktop })
  clients.connect('tab', { ...editor, scopes: ['view'], device: browser })
  expect(clients.present('tab', 'edit', 'alice', 'a')).toBe(true)
  leave()
  expect(clients.present('tab', 'edit', 'alice', 'a')).toBe(false)
  expect(changed).toHaveBeenLastCalledWith([expect.objectContaining({ devices: [browser] })])
  expect(released).not.toHaveBeenCalled()
})
