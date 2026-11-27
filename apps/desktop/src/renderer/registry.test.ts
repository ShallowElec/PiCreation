import { expect, it, vi } from 'vitest'
import type { Contribution } from '@picreation/kernel/shared/api'
import { menuOf, visible, whenContext } from './registry'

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

const NOTES: Contribution[] = [
  {
    plugin: 'test.notes',
    version: '1.0.0',
    enabled: true,
    builtIn: false,
    kind: 'commands',
    id: 'add',
    data: { title: '添加', effect: 'edit', when: 'canvas' },
  },
  {
    plugin: 'test.notes',
    version: '1.0.0',
    enabled: true,
    builtIn: false,
    kind: 'commands',
    id: 'pin',
    data: { title: '钉住', effect: 'edit', when: 'selection' },
  },
  ...['add', 'pin'].map((command): Contribution<'menus'> => ({
    ...entry(command, {}),
    plugin: 'test.notes',
    data: { menu: 'star.row', command },
  })),
]
const NOWHERE = { depth: false, library: false, selection: false, edit: false, mask: false, review: false }

it.each([
  ['on the canvas', NOWHERE, ['add']],
  ['with a selection', { ...NOWHERE, selection: true }, ['add', 'pin']],
  ['while editing a picture', { ...NOWHERE, selection: true, edit: true }, ['add', 'pin']],
  ['in depth', { ...NOWHERE, depth: true, selection: true }, []],
  ['in the library', { ...NOWHERE, library: true }, []],
])('shows a menu entry only while its command’s when holds, in the context the canvas keys use: %s', (_, focus, shown) => {
  expect(menuOf(NOTES, 'star.row', whenContext(focus, false)).map((c) => c.id)).toEqual(shown)
})
