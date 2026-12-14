import { KernelError } from '@picreation/kernel/shared/rpc'
import { expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { gateway } from '../../gateway'
import { Sharing } from './Sharing'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: 'gpu.example', origin: 'https://gpu.example', pathname: '/p/0123456789abcdef/' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const PROJECT = '0123456789abcdef'

it.each<[string, string[], unknown[]]>([
  ['lets 小红 only look', ['仅查看'], ['share', PROJECT, 'b', 'view']],
  ['stops sharing with 小红 once asked again', ['不再共享给 小红', '不再共享'], ['unshare', PROJECT, 'b']],
  ['shares with 小刚, only to look unless chosen otherwise', ['共享给 小刚'], ['share', PROJECT, 'c', 'view']],
])('%s on the project of this page', async (_, controls, [call, ...args]) => {
  vi.spyOn(gateway, 'projects.members').mockResolvedValue({
    members: [{ id: 'b', name: '小红', role: 'edit' }],
    people: [{ id: 'c', name: '小刚' }],
  })
  const share = vi.spyOn(gateway, 'projects.share').mockClear().mockResolvedValue(undefined)
  const unshare = vi.spyOn(gateway, 'projects.unshare').mockClear().mockResolvedValue(undefined)
  const page = mount(<Sharing />)
  await page.settle()
  for (const control of controls) await page.click(control)
  expect(call === 'share' ? share : unshare).toHaveBeenCalledExactlyOnceWith(...args)
})

it('shares with 小刚 to edit once 可编辑 is chosen for adding', async () => {
  vi.spyOn(gateway, 'projects.members').mockResolvedValue({ members: [], people: [{ id: 'c', name: '小刚' }] })
  const share = vi.spyOn(gateway, 'projects.share').mockClear().mockResolvedValue(undefined)
  const page = mount(<Sharing />)
  await page.settle()
  await page.click('可编辑')
  await page.click('共享给 小刚')
  expect(share).toHaveBeenCalledExactlyOnceWith(PROJECT, 'c', 'edit')
})

it('asks no one to be added from below when there is no one else on the server', async () => {
  vi.spyOn(gateway, 'projects.members').mockResolvedValue({ members: [], people: [] })
  const page = mount(<Sharing />)
  await page.settle()
  expect(page.text()).toContain('尚未共享')
  expect(page.text()).not.toContain('从下面添加')
})

it('does not repeat the section’s title 共享给成员 over who has the project', async () => {
  vi.spyOn(gateway, 'projects.members').mockResolvedValue({ members: [], people: [{ id: 'c', name: '小刚' }] })
  const page = mount(<Sharing />)
  await page.settle()
  expect(page.text()).not.toContain('共享给成员')
})

it('says why the list could not be read and reads it again on 重试', async () => {
  const members = vi.spyOn(gateway, 'projects.members').mockClear().mockRejectedValueOnce(new Error('网关无响应'))
  members.mockResolvedValue({ members: [], people: [] })
  const page = mount(<Sharing />)
  await page.settle()
  expect(page.text()).toContain('无法读取共享：网关无响应')
  await page.click('重试')
  expect(page.text()).toContain('尚未共享')
})

it('tells someone the project was shared with that its owner manages it', async () => {
  vi.spyOn(gateway, 'projects.members').mockRejectedValue(new KernelError('forbidden', '只有项目的主人阿明能管理共享'))
  const page = mount(<Sharing />)
  await page.settle()
  expect(page.text()).toContain('只有项目的主人阿明能管理共享')
  expect(page.said()).toEqual([])
})
