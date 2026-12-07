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

it.each([
  ['lets 小红 only look', '仅查看', ['share', PROJECT, 'b', 'view']],
  ['stops sharing with 小红', '不再共享给 小红', ['unshare', PROJECT, 'b']],
  ['shares with 小刚, who may edit', '共享给 小刚（可编辑）', ['share', PROJECT, 'c', 'edit']],
])('%s on the project of this page', async (_, control, [call, ...args]) => {
  vi.spyOn(gateway, 'projects.members').mockResolvedValue({
    members: [{ id: 'b', name: '小红', role: 'edit' }],
    people: [{ id: 'c', name: '小刚' }],
  })
  const share = vi.spyOn(gateway, 'projects.share').mockResolvedValue(undefined)
  const unshare = vi.spyOn(gateway, 'projects.unshare').mockResolvedValue(undefined)
  const page = mount(<Sharing />)
  await page.settle()
  await page.click(control!)
  expect(call === 'share' ? share : unshare).toHaveBeenCalledExactlyOnceWith(...args)
})

it('tells someone the project was shared with that its owner manages it', async () => {
  vi.spyOn(gateway, 'projects.members').mockRejectedValue(new KernelError('forbidden', '只有项目的主人阿明能管理共享'))
  const page = mount(<Sharing />)
  await page.settle()
  expect(page.text()).toContain('只有项目的主人阿明能管理共享')
  expect(page.said()).toEqual([])
})
