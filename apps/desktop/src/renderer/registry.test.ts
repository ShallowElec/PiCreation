import { expect, it, vi } from 'vitest'
import type { Contribution } from '@picreation/kernel/shared/api'
import { visible } from './registry'

// The store reads the page's window and location at import, which unit tests do not have.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

const entry = (id: string, data: { order?: number; when?: string }, enabled = true): Contribution<'menus'> => ({
  plugin: 'test.a',
  version: '1.0.0',
  enabled,
  builtIn: false,
  kind: 'menus',
  id,
  data: { menu: 'star.row', command: id, ...data },
})

it('orders entries by order and hides those whose when is false', () => {
  const entries = [
    entry('last', {}),
    entry('second', { order: 20 }),
    entry('hidden', { order: 1, when: 'library' }),
    entry('first', { order: 10, when: '!library' }),
    entry('off', { order: 5 }, false),
    entry('afterLast', {}),
  ]
  expect(visible(entries, { library: false }).map((e) => e.id)).toEqual(['first', 'second', 'last', 'afterLast'])
})
