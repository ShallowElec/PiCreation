import type { Folder } from '@picreation/kernel/shared/api'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { KernelError } from '@picreation/kernel/shared/rpc'
import { mount } from '../fakeDom'
import { browse, FileBrowser } from './FileBrowser'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

/** A folder at `path` holding the folders `names`. */
const folder = (path: string, names: string[]): Folder => ({
  path,
  trail: [{ name: path, path }],
  entries: names.map((name) => ({ name, path: `${path}/${name}`, kind: 'folder' })),
})

/** The file browser asking for a folder, open on the person's home, which holds `.cache` and `models`. */
async function browser() {
  vi.spyOn(api, 'folderRoots').mockResolvedValue([{ name: '主目录', path: '/home/a' }])
  const listed = vi
    .spyOn(api, 'listFolder')
    .mockImplementation((path) => Promise.resolve(path === '/home/a' ? folder(path, ['.cache', 'models']) : folder(path, ['hub'])))
  const page = mount(<FileBrowser />)
  let picked = Promise.resolve<string[]>([])
  await page.settle(() => {
    picked = browse({ kind: 'folder', title: '选择模型文件夹', many: false, machine: false })
  })
  // It opens where the browser was last; the tests start at home.
  await page.click('主目录')
  return { page, listed, picked }
}

it('opens first at home when the projects folder it starts at is not there, as on a fresh server, not at an error', async () => {
  vi.spyOn(api, 'folderRoots').mockResolvedValue([
    { name: '主文件夹', path: '/home/a' },
    { name: '项目', path: '/home/a/projects' },
  ])
  vi.spyOn(api, 'listFolder').mockImplementation((path) =>
    path === '/home/a'
      ? Promise.resolve(folder(path, ['models']))
      : Promise.reject(new KernelError('not-found', '没有这个文件夹，请检查路径')),
  )
  const page = mount(<FileBrowser />)
  await page.settle(() => void browse({ kind: 'folder', title: '导入模型文件夹', many: true, machine: true }))
  await page.settle()
  expect({ home: page.text().includes('models'), error: page.text().includes('没有这个文件夹') }).toEqual({ home: true, error: false })
})

it('lists hidden folders, such as a model cache, only once 显示隐藏项 is on', async () => {
  const { page } = await browser()
  expect(page.text()).not.toContain('.cache')
  await page.click('显示隐藏项')
  expect(page.text()).toContain('.cache')
})

it('opens the folder at a path typed in place of the trail', async () => {
  const { page, listed } = await browser()
  await page.click('输入路径')
  await page.type('路径', '/home/a/.cache/huggingface')
  await page.press('路径', 'Enter')
  await page.settle()
  expect(listed).toHaveBeenLastCalledWith('/home/a/.cache/huggingface')
  expect(page.text()).toContain('hub')
})

it('chooses the folder ↓ moves to on the list', async () => {
  const { page, picked } = await browser()
  await page.key('ArrowDown')
  await page.click('选择')
  expect(await picked).toEqual(['/home/a/models'])
})

it('opens the folder ↓ moved to on Enter', async () => {
  const { page, listed } = await browser()
  await page.key('ArrowDown')
  await page.key('Enter')
  expect(listed).toHaveBeenLastCalledWith('/home/a/models')
})

it('gives ↑/↓ back to the list once the path field is left with Escape', async () => {
  const { page, picked } = await browser()
  await page.click('输入路径')
  await page.press('路径', 'Escape')
  await page.key('ArrowDown')
  await page.click('选择')
  expect(await picked).toEqual(['/home/a/models'])
})

it('shows the folder chosen by a person on a server from 我的文件夹, not where the server keeps it', async () => {
  const root = '/srv/people/a'
  vi.spyOn(api, 'folderRoots').mockResolvedValue([{ name: '我的文件夹', path: root }])
  vi.spyOn(api, 'listFolder').mockResolvedValue({ ...folder(root, ['projects']), trail: [{ name: '我的文件夹', path: root }] })
  const page = mount(<FileBrowser root={root} />)
  await page.settle(() => {
    void browse({ kind: 'folder', title: '打开项目', many: false, machine: false })
  })
  await page.click('我的文件夹')
  await page.key('ArrowDown')
  expect(page.text()).toContain('我的文件夹/projects')
  expect(page.text()).not.toContain('/srv/')
})

it.each([
  ['the owner, whose paths are whole', '/srv/people/o', 'vault', '/srv/people/o/vault'],
  ['a member, whose paths are from their folder', '.', 'nothere', './nothere'],
])('opens a path typed without 我的文件夹 from there for %s, as the trail shows paths', async (_, root, typed, asked) => {
  vi.spyOn(api, 'folderRoots').mockResolvedValue([{ name: '我的文件夹', path: root }])
  const listed = vi.spyOn(api, 'listFolder').mockResolvedValue({ ...folder(root, []), trail: [{ name: '我的文件夹', path: root }] })
  const page = mount(<FileBrowser root={root} />)
  await page.settle(() => {
    void browse({ kind: 'folder', title: '打开项目', many: false, machine: false })
  })
  await page.click('我的文件夹')
  await page.click('输入路径')
  await page.type('路径', typed)
  await page.press('路径', 'Enter')
  await page.settle()
  expect(listed).toHaveBeenLastCalledWith(asked)
})

it('asks for a whole path where there is no 我的文件夹 to start from, rather than sending one the kernel refuses', async () => {
  const { page, listed } = await browser()
  const before = listed.mock.calls.length
  await page.click('输入路径')
  await page.type('路径', 'models')
  await page.press('路径', 'Enter')
  await page.settle()
  expect([listed.mock.calls.length, page.text().includes('请输入完整的文件夹路径')]).toEqual([before, true])
})
