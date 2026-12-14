import { expect, it, vi } from 'vitest'
import type { Contribution } from '@picreation/kernel/shared/api'
import { APP_COMMANDS, APP_MENUS } from '@picreation/kernel/shared/appContributions'
import { ROLES } from '@picreation/kernel/shared/auth'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import { menuOf, visible, whenContext, type PageContext } from './registry'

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
const OWNER: PageContext = { downloads: false, scopes: ROLES.owner, others: false }
/** The app's commands and its star row, as the kernel's index lists them. */
const APP_ENTRIES: Contribution[] = [
  ...APP_COMMANDS.map((data): Contribution => ({
    plugin: APP,
    version: '1.0.0',
    enabled: true,
    builtIn: true,
    kind: 'commands',
    id: data.id,
    data,
  })),
  ...APP_MENUS.map((data, i): Contribution => ({
    plugin: APP,
    version: '1.0.0',
    enabled: true,
    builtIn: true,
    kind: 'menus',
    id: String(i),
    data,
  })),
]

it.each([
  ['on the canvas', NOWHERE, ['add']],
  ['with a selection', { ...NOWHERE, selection: true }, ['add', 'pin']],
  ['while editing a picture', { ...NOWHERE, selection: true, edit: true }, ['add', 'pin']],
  ['in depth', { ...NOWHERE, depth: true, selection: true }, []],
  ['in the library', { ...NOWHERE, library: true }, []],
])('shows a menu entry only while its command’s when holds, in the context the canvas keys use: %s', (_, focus, shown) => {
  expect(menuOf(NOTES, 'star.row', whenContext(focus, OWNER)).map((c) => c.id)).toEqual(shown)
})

it.each([
  ['the owner', OWNER, ['undo', 'models', 'settings', 'members']],
  ['an editor', { ...OWNER, scopes: ROLES.editor }, ['undo', 'settings']],
  ['a viewer', { ...OWNER, scopes: ROLES.viewer }, ['settings']],
  ['a member of a server', { ...OWNER, scopes: ROLES.member }, ['undo', 'models', 'settings']],
  ['the owner while someone else is there', { ...OWNER, others: true }, ['undo', 'models', 'settings', 'members', 'presence']],
])('shows in the star row only what the page’s token may do, and who else is there: %s', (_, page, shown) => {
  const row = menuOf(APP_ENTRIES, 'star.row', whenContext(NOWHERE, page)).map((c) => c.id)
  expect(row.filter((id) => ['undo', 'models', 'settings', 'members', 'presence'].includes(id))).toEqual(shown)
})

it.each([
  ['on the canvas', NOWHERE, ['importRecipes', 'exportLiked']],
  ['while a picture is edited on its own', { ...NOWHERE, selection: true, edit: true }, []],
  ['while a picture is in focus', { ...NOWHERE, depth: true }, []],
])('offers the canvas’s imports and exports in the star row only on the canvas itself: %s', (_, focus, shown) => {
  const row = menuOf(APP_ENTRIES, 'star.row', whenContext(focus, OWNER)).map((c) => c.id)
  expect(row.filter((id) => id === 'importRecipes' || id === 'exportLiked')).toEqual(shown)
})
