import type { ProjectSummary } from '@picreation/kernel/shared/api'
import { expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { OnServer } from '../../ui/labels'
import type { Island } from './layout'
import type { LibraryState } from './Library'
import { ProjectBar, projectBarSpot, Shared } from './ProjectBar'

// The page in a browser, which has no shell: the page's modules read the window and location at import.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: 'gpu.example' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

/** The island of a closed project, or of the open one, as the library lists it, with `more`. */
const island = (more: Partial<ProjectSummary> = {}) =>
  ({
    project: {
      key: 'k',
      dir: '/srv/people/a/projects/海边',
      name: '海边',
      modified: 0,
      pictures: 3,
      bytes: 0,
      format: 1,
      open: false,
      ...more,
    },
  }) as unknown as Island

const library = (editable = true) => ({ rename: vi.fn(), share: vi.fn(), open: vi.fn(), forget: vi.fn(), refresh: vi.fn(), editable })

it('marks a project another person shared with their name, and leaves renaming and sharing it to them', async () => {
  const lib = library()
  const bar = mount(
    <OnServer value>
      <ProjectBar island={island({ owner: '阿明' })} library={lib as unknown as LibraryState} />
    </OnServer>,
  )
  expect(bar.text()).toContain('阿明')
  await bar.click('重命名')
  await bar.click('共享')
  expect([lib.rename.mock.calls, lib.share.mock.calls]).toEqual([[], []])
  expect(
    bar
      .tagged('button')
      .filter((b) => b['aria-disabled'] === 'true')
      .map((b) => b['aria-label']),
  ).toEqual(expect.arrayContaining(['重命名', '共享', '删除']))
})

it.each([
  ['edit', '可编辑'],
  ['view', '仅查看'],
] as const)('marks a project shared to %s with its owner and the person’s role, so two of one name tell apart', (role, said) => {
  const marked = mount(<Shared project={{ owner: '阿明', role }} />)
  expect([marked.text().includes('阿明'), marked.text().includes(said)]).toEqual([true, true])
})

it.each([
  ['shares the open project of its own on a server', true, true],
  ['offers no sharing off a server', false, false],
])('%s', async (_, server, offered) => {
  const lib = library()
  const bar = mount(
    <OnServer value={server}>
      <ProjectBar island={island({ open: true })} library={lib as unknown as LibraryState} />
    </OnServer>,
  )
  expect(bar.said().includes('共享给成员')).toBe(offered)
  if (offered) await bar.click('共享给成员')
  expect(lib.share).toHaveBeenCalledTimes(offered ? 1 : 0)
})

it.each([
  ['counts and cleans up the unused files of the open project to a page that may change it', true],
  ['leaves cleaning up the open project to those who may change it, asking nothing', false],
])('%s', async (_, editable) => {
  const unused = vi.spyOn(api, 'unusedFiles').mockResolvedValue({ count: 2, bytes: 2048 })
  const bar = mount(
    <OnServer value>
      <ProjectBar island={island({ open: true, owner: '阿明' })} library={library(editable) as unknown as LibraryState} />
    </OnServer>,
  )
  await bar.settle()
  expect(unused).toHaveBeenCalledTimes(editable ? 1 : 0)
  const clean = bar.tagged('button').find((b) => b['aria-label']?.startsWith('清理未使用的文件'))
  expect(clean?.['aria-disabled'] === 'true').toBe(!editable)
})

it.each([
  ['under the island’s name, with room for it', { x: 600, y: 300 }, { x: 588, y: 452 }],
  ['inside the room by its right edge', { x: 1500, y: 300 }, { x: 1280, y: 452 }],
  ['inside the room by its bottom edge', { x: 600, y: 800 }, { x: 588, y: 744 }],
  ['inside the room by its top left corner', { x: -400, y: -500 }, { x: 64, y: 56 }],
])('the bar of an island on screen at an edge of the window stays %s', (_, at, spot) => {
  const room = { x: 64, y: 56, w: 1528, h: 788 }
  expect(projectBarSpot({ ...at, w: 100, h: 100 }, { w: 312, h: 100 }, room)).toEqual(spot)
})

it.each([
  [3, 0, '3 张'],
  [2, 2, '2 段'],
  [2, 1, '2 项'],
])('counts a project of %i pictures, %i of them videos, as %s', (pictures, videos, said) => {
  expect(mount(<ProjectBar island={island({ pictures, videos })} library={library() as unknown as LibraryState} />).text()).toContain(said)
})
