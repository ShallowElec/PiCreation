import { expect, it, vi } from 'vitest'
import type { Contribution } from '@picreation/kernel/shared/api'
import { GROUPS, groupsOf, SECTIONS, sectionOf, sectionsOf } from './sections'

// The sections' components read the page's window and location at import, which unit tests do not have: this is the
// page in a browser on the kernel's machine.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

const section = (id: string, group: string, enabled = true): Contribution<'settingsSections'> => ({
  plugin: 'test.notes',
  version: '1.0.0',
  enabled,
  builtIn: false,
  kind: 'settingsSections',
  id,
  data: { name: id, group, intro: '说明。', fields: [] },
})

it('every section id is unique and belongs to a nav group', () => {
  const ids = SECTIONS.map((s) => s.id)
  expect(new Set(ids).size).toBe(ids.length)
  for (const s of SECTIONS) expect(GROUPS).toContain(s.group)
})

it('an unknown section id opens the first section', () => {
  expect(sectionOf(SECTIONS, 'plugins').id).toBe('plugins')
  expect(sectionOf(SECTIONS, 'no-such-section')).toBe(SECTIONS[0])
})

it("a plugin's section follows the app's, in a group of its own after the app's when the app has none by its name", () => {
  const sections = sectionsOf([section('notes', '扩展'), section('sync', '同步'), section('off', '扩展', false)], true)
  expect(sections.slice(SECTIONS.length).map((s) => [s.id, s.group])).toEqual([
    ['test.notes.notes', '扩展'],
    ['test.notes.sync', '同步'],
  ])
  expect(groupsOf(sections)).toEqual([...GROUPS, '同步'])
  expect(sectionOf(sections, 'test.notes.sync').name).toBe('sync')
})

it('a page that may not manage sees only the sections that change nothing, and no plugin’s', () => {
  expect(sectionsOf([section('notes', '扩展')], false).map((s) => s.id)).toEqual(['keys', 'about'])
})
