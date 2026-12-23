import { libraryThumbUrl, thumbUrl, type ProjectSummary } from '@picreation/kernel/shared/api'
import { afterEach, expect, it, vi } from 'vitest'
import type { State } from '../store'
import {
  addHomeGroup,
  changedText,
  coverThumbUrl,
  filterOrganizedProjects,
  filterProjects,
  homeFilters,
  homeOrganizationKey,
  homeProjectKey,
  isBlank,
  mergeCurrentProject,
  moveHomeProject,
  readHomeOrganization,
  shouldStartOnHome,
  sortProjects,
  toggleArchived,
  toggleFavorite,
  writeHomeOrganization,
  type HomeOrganization,
} from './home'

afterEach(() => vi.unstubAllGlobals())

const emptyDoc = { nodes: {}, edges: {} }

type HomeState = Pick<State, 'principal' | 'server' | 'toRemove'>
type StartOptions = Parameters<typeof shouldStartOnHome>[1]

const baseState = (): HomeState => ({
  principal: { id: 'owner', name: '本机', kind: 'person', scopes: ['view', 'edit', 'run', 'own'] },
  server: undefined,
  toRemove: null,
})
const toRemove = { key: 'b', dir: '/projects/b', name: '旧稿', forget: false, keyed: false }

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
  ['switch made to delete the project before lands on home', { toRemove }, { switched: true }, true],
  [
    'server project opened to delete the one before lands on home',
    { toRemove, server: { name: '机房', role: 'member' } },
    { pathname: '/p/0123456789abcdef/' },
    true,
  ],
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

it('shows the open project by the name another window gave it, while this page has only the app’s', () => {
  const merged = mergeCurrentProject([summary({ name: '海边灯塔', open: true })], { dir: '/projects/a', name: '未命名项目' }, emptyDoc)
  expect(merged.map((p) => p.name)).toEqual(['海边灯塔'])
})

it('picks the open project thumbUrl or libraryThumbUrl for closed projects and null when missing', () => {
  const cover = 'abc.png'
  expect(coverThumbUrl(summary({ open: true, cover }), 1024)).toBe(thumbUrl(cover, 1024))
  expect(coverThumbUrl(summary({ open: false, key: 'k9', cover }), 512)).toBe(libraryThumbUrl('k9', cover, 512))
  expect(coverThumbUrl(summary({ missing: true, cover }), 512)).toBeNull()
  expect(coverThumbUrl(summary(), 512)).toBeNull()
})

it('filters projects by query and ownership scope', () => {
  const list = [summary({ dir: '/p/a', name: '海边灯塔' }), summary({ dir: '/p/b', name: '雾港', owner: '阿明', role: 'view' })]
  expect(filterProjects(list, '灯塔', 'all').map((p) => p.name)).toEqual(['海边灯塔'])
  expect(filterProjects(list, '', 'shared').map((p) => p.name)).toEqual(['雾港'])
  expect(filterProjects(list, '', 'mine').map((p) => p.name)).toEqual(['海边灯塔'])
})

const none: HomeOrganization = { favorites: [], archived: [], groups: {} }

it.each<[string, Partial<ProjectSummary>[], Partial<HomeOrganization>, string[]]>([
  ['nothing kept', [{}], {}, []],
  ['a favourite', [{}], { favorites: ['key:k1'] }, ['收藏']],
  ['a series', [{ episodes: 2 }], {}, ['系列']],
  ['an archived one', [{}], { archived: ['key:k1'] }, ['归档']],
  ['a favourite series put away', [{ episodes: 2 }], { favorites: ['key:k1'], archived: ['key:k1'] }, ['归档']],
  ['a group with one in it, and one without', [{}], { groups: { 短片: ['key:k1'], 广告: [] } }, ['短片']],
  ['a favourite that is gone', [{}], { favorites: ['key:k9'] }, []],
  ['one shared with the person beside their own', [{}, { key: 'k2', owner: '阿明' }], {}, ['我的', '共享给我']],
])('offers only the filters that hold something: %s', (_, projects, kept, labels) => {
  const filters = homeFilters(projects.map(summary), { ...none, ...kept })
  expect(filters.map(({ label }) => label)).toEqual(labels)
})

it('sorts by name as it is read, by when each was made, or leaves them as last opened', () => {
  const projects = [
    summary({ name: '第 10 集', created: 1 }),
    summary({ name: '第 2 集', created: 3 }),
    summary({ name: '八月列车', created: 2 }),
  ]
  const named = (sort: Parameters<typeof sortProjects>[1]) => sortProjects(projects, sort).map((p) => p.name)
  expect(named('name')).toEqual(['八月列车', '第 2 集', '第 10 集'])
  expect(named('created')).toEqual(['第 2 集', '八月列车', '第 10 集'])
  expect(named('opened')).toEqual(['第 10 集', '第 2 集', '八月列车'])
})

it.each([
  ['opened', ['雾港', '八月列车', '旧稿 2', '旧稿 1', '旧稿 3']],
  ['name', ['八月列车', '雾港', '旧稿 1', '旧稿 2', '旧稿 3']],
  ['created', ['雾港', '八月列车', '旧稿 3', '旧稿 1', '旧稿 2']],
] as const)('puts the projects whose folder is gone after the others, in the order chosen: %s', (sort, names) => {
  const projects = [
    summary({ name: '旧稿 2', created: 4, missing: true }),
    summary({ name: '雾港', created: 3 }),
    summary({ name: '旧稿 1', created: 5, missing: true }),
    summary({ name: '八月列车', created: 1 }),
    summary({ name: '旧稿 3', created: 6, missing: true }),
  ]
  expect(sortProjects(projects, sort).map((p) => p.name)).toEqual(names)
})

it.each([
  ['今天 00:05', new Date(2026, 11, 22, 0, 5)],
  ['今天 21:40', new Date(2026, 11, 22, 21, 40)],
  ['昨天', new Date(2026, 11, 21, 23, 59)],
  ['12 月 18 日', new Date(2026, 11, 18, 9)],
  ['2025 年 12 月 31 日', new Date(2025, 11, 31, 9)],
])('says %s of a project changed then', (said, at) => {
  expect(changedText(at.getTime(), new Date(2026, 11, 22, 22))).toBe(said)
})

it.each<[string, boolean, Partial<ProjectSummary>, object, string?]>([
  ['the open project, empty and never named', true, {}, {}],
  ['one numbered, as a second one is', true, { name: '未命名项目 2' }, {}],
  ['one named on this page, before the list has it', false, {}, {}, '海边灯塔'],
  ['one named in another window, which only the list has', false, { name: '海边灯塔' }, {}],
  ['one with a script and no cards', false, {}, { story: {} }],
  ['one whose cards are gone but not their files', false, { bytes: 4096 }, {}],
  ['one that is not open', false, { dir: '/projects/harbor' }, {}],
  ['one outside the projects folder, where a new one goes', false, { elsewhere: true }, {}],
  ['one whose folder is gone', false, { missing: true }, {}],
  ['one that cannot be read', false, { problem: 'EACCES' }, {}],
  ['another person’s', false, { owner: '阿明' }, {}],
  ['one shared with others', false, { shared: true }, {}],
])('takes %s for nothing yet: %s', (_, blank, over, nodes, name = '未命名项目') => {
  const listed = summary({ dir: '/projects/new', name: '未命名项目', bytes: 0, open: true, ...over })
  expect(isBlank(listed, { name, dir: '/projects/new' }, { nodes, edges: {} } as Parameters<typeof isBlank>[2])).toBe(blank)
})

it('gives a project’s star, archive and group to the key it has in another folder, out of the group that key had', () => {
  const organization = { favorites: ['a', 'old'], archived: ['old'], groups: { 短片: ['old', 'a'], 旧片: ['new'] } }
  expect(moveHomeProject(organization, 'old', 'new')).toEqual({
    favorites: ['a', 'new'],
    archived: ['new'],
    groups: { 短片: ['a', 'new'], 旧片: [] },
  })
})

it('keeps favorites, archives and named groups in this browser and filters archived projects out of ordinary views', () => {
  const lighthouse = summary({ key: 'lighthouse', dir: '/p/lighthouse', name: '海边灯塔' })
  const harbor = summary({ key: 'harbor', dir: '/p/harbor', name: '雾港' })
  const memory = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => memory.set(key, value),
  })

  const storageKey = homeOrganizationKey({ id: 'device-a' }, { name: '剪辑机' })
  expect(storageKey).not.toContain('海边灯塔')
  let organization = toggleFavorite({ favorites: [], archived: [], groups: {} }, homeProjectKey(lighthouse))
  organization = addHomeGroup(organization, '短片', homeProjectKey(lighthouse))
  organization = toggleArchived(organization, homeProjectKey(harbor))
  writeHomeOrganization(storageKey, organization)

  expect(readHomeOrganization(storageKey)).toEqual(organization)
  expect(filterOrganizedProjects([lighthouse, harbor], '', 'all', organization).map((project) => project.name)).toEqual(['海边灯塔'])
  expect(filterOrganizedProjects([lighthouse, harbor], '', 'favorites', organization).map((project) => project.name)).toEqual(['海边灯塔'])
  expect(filterOrganizedProjects([lighthouse, harbor], '', 'group:短片', organization).map((project) => project.name)).toEqual(['海边灯塔'])
  expect(filterOrganizedProjects([lighthouse, harbor], '', 'archived', organization).map((project) => project.name)).toEqual(['雾港'])
})
