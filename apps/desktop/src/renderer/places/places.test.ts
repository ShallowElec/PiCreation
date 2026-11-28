import { expect, it, vi } from 'vitest'
import { SECTIONS } from '../chrome/settings/sections'
import { CANVAS, placeAt, sectionsAt, type Where } from './places'

// The sections' components read the page's window and location at import, which unit tests do not have: this is the
// page in a browser on the kernel's machine.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

it.each<[string, string | undefined, Where]>([
  ['models', undefined, { place: 'models', section: 'models' }],
  ['downloads', undefined, { place: 'models', section: 'downloads' }],
  ['sites', undefined, { place: 'models', section: 'sites' }],
  ['engine', undefined, { place: 'engines', section: 'engine' }],
  ['components', undefined, { place: 'engines', section: 'components' }],
  ['plugins', 'test.bfl', { place: 'plugins', section: 'plugins', plugin: 'test.bfl' }],
  ['external-agents', undefined, { place: 'plugins', section: 'external-agents' }],
  ['agent', undefined, { place: 'settings', section: 'agent' }],
  ['remote', undefined, { place: 'settings', section: 'remote' }],
  ['test.notes.notes', undefined, { place: 'settings', section: 'test.notes.notes' }],
])('opening the %s section goes to its place, at it', (section, plugin, where) => {
  expect(placeAt(section, plugin)).toEqual(where)
})

it.each<[string, Where, string[], string | undefined]>([
  ['the model library, opened bare, at its first', { place: 'models' }, ['models', 'downloads', 'sites'], 'models'],
  ['engines and platforms, at the one asked for', { place: 'engines', section: 'components' }, ['engine', 'components'], 'components'],
  ['plugins, not at a section another place holds', { place: 'plugins', section: 'models' }, ['plugins', 'external-agents'], 'plugins'],
  [
    'settings, with every section no other place holds',
    { place: 'settings', section: 'keys' },
    ['general', 'motion', 'new', 'keys', 'agent', 'storage', 'shares', 'remote', 'about'],
    'keys',
  ],
  ['the canvas, with none', CANVAS, [], undefined],
])('a place shows its own sections and one of them: %s', (_, where, list, current) => {
  const shown = sectionsAt(where, SECTIONS)
  expect(shown.list.map((s) => s.id)).toEqual(list)
  expect(shown.current?.id).toBe(current)
})
