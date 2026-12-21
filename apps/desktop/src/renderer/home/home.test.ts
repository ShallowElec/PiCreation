import type { ProjectSummary } from '@picreation/kernel/shared/api'
import { expect, it } from 'vitest'
import type { State } from '../store'
import { coverThumbUrl, filterProjects, gridBalanceClass, mergeCurrentProject, shouldStartOnHome } from './home'

const emptyDoc = { nodes: {}, edges: {} }

type HomeState = Pick<State, 'principal' | 'server'>
type StartOptions = Parameters<typeof shouldStartOnHome>[1]

const baseState = (): HomeState => ({
  principal: { id: 'owner', name: '本机', kind: 'person', scopes: ['view', 'edit', 'run', 'own'] },
  server: undefined,
})

const baseOptions: StartOptions = { pathname: '/', imported: false, switched: false }

it.each<[string, Partial<HomeState>, Partial<StartOptions>, boolean]>([
  ['normal desktop launch lands on home', {}, {}, true],
  [
    'restricted token without own scope goes straight to canvas',
    { principal: { id: 'guest', name: '访客', kind: 'person', scopes: ['view', 'edit'] } },
    {},
    false,
  ],
  [
    'view-only token goes straight to canvas',
    { principal: { id: 'guest', name: '访客', kind: 'person', scopes: ['view', 'own'] } },
    {},
    false,
  ],
  ['server session goes straight to canvas', { server: { name: '机房', role: 'member' } }, {}, false],
  ['explicit server project URL goes straight to canvas', {}, { pathname: '/p/0123456789abcdef/' }, false],
  ['freshly imported project or sample board goes straight to canvas', {}, { imported: true }, false],
  ['reload triggered by switching or creating a project goes straight to canvas', {}, { switched: true }, false],
])('startup landing: %s', (_, statePatch, optPatch, expected) => {
  expect(shouldStartOnHome({ ...baseState(), ...statePatch }, { ...baseOptions, ...optPatch })).toBe(expected)
})

const summary = (over: Partial<ProjectSummary> = {}): ProjectSummary => ({
  key: 'k1',
  dir: '/projects/a',
  name: '甲',
  modified: 100,
  pictures: 1,
  videos: 0,
  bytes: 1024,
  format: 1,
  open: false,
  bounds: { x: 0, y: 0, w: 0, h: 0 },
  layout: [],
  ...over,
})

it('merges the live open project name into summaries and orders the open project first', () => {
  const list = [summary({ dir: '/p/b', name: '旧图', modified: 200 }), summary({ dir: '/p/a', name: '旧名', open: true, modified: 50 })]
  const merged = mergeCurrentProject(list, { dir: '/p/a', name: '新名' }, emptyDoc)
  expect(merged.map((p) => [p.dir, p.name, p.open])).toEqual([
    ['/p/a', '新名', true],
    ['/p/b', '旧图', false],
  ])
})

it('picks the open project thumbUrl or libraryThumbUrl for closed projects and null when missing', () => {
  const layout = [{ x: 0, y: 0, w: 100, h: 100, thumb: 'abc.png' }]
  expect(coverThumbUrl(summary({ open: true, layout }))).toBe('thumbs/512/abc.png')
  expect(coverThumbUrl(summary({ open: false, key: 'k9', layout }))).toBe('library/k9/thumbs/512/abc.png')
  expect(coverThumbUrl(summary({ missing: true, layout }))).toBeNull()
})

it('filters projects by query and ownership scope and picks balanced grid modifiers', () => {
  const list = [summary({ dir: '/p/a', name: '海边灯塔' }), summary({ dir: '/p/b', name: '雾港', owner: '阿明', role: 'view' })]
  expect(filterProjects(list, '灯塔', 'all').map((p) => p.name)).toEqual(['海边灯塔'])
  expect(filterProjects(list, '', 'shared').map((p) => p.name)).toEqual(['雾港'])
  expect(filterProjects(list, '', 'mine').map((p) => p.name)).toEqual(['海边灯塔'])
  expect([gridBalanceClass(2), gridBalanceClass(3), gridBalanceClass(4), gridBalanceClass(5), gridBalanceClass(6)]).toEqual([
    'few-12',
    'few-3',
    'few-4',
    'few-5',
    'many',
  ])
})
