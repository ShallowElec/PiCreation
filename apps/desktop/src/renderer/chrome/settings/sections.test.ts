import { expect, it, vi } from 'vitest'
import { GROUPS, SECTIONS, sectionOf } from './sections'

// The sections' components read the page's window and location at import, which unit tests do not have: this is the
// page in a browser on the kernel's machine.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

it('every section id is unique and belongs to a nav group', () => {
  const ids = SECTIONS.map((s) => s.id)
  expect(new Set(ids).size).toBe(ids.length)
  for (const s of SECTIONS) expect(GROUPS).toContain(s.group)
})

it('an unknown section id opens the first section', () => {
  expect(sectionOf('plugins').id).toBe('plugins')
  expect(sectionOf('no-such-section')).toBe(SECTIONS[0])
})
