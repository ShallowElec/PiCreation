import type { Session } from '@picreation/kernel/shared/api'
import { ROLES } from '@picreation/kernel/shared/auth'
import { expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { gateway } from '../../gateway'
import { Store } from '../../store'
import { ServerSection } from './ServerSection'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { origin: 'https://gpu.example' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

it('turns 免批准工作流 on through the worker, so a member’s next dropped workflow runs at once', async () => {
  vi.spyOn(gateway, 'server.disk').mockResolvedValue({ total: 2, free: 1, floor: 0, low: false })
  vi.spyOn(gateway, 'server.settings').mockResolvedValue({ idleProjectMinutes: 30 })
  let flows = false
  const calls = vi.spyOn(api, 'serverWorker').mockImplementation((name, [on]) => {
    if (name === 'carriedAnyone' && typeof on === 'boolean') flows = on
    const answers: Record<string, unknown> = { workerHello: { rate: null }, downloadsAnyone: false, carriedAnyone: flows }
    return Promise.resolve(answers[name])
  })
  const store = new Store(
    { runs: [], principal: { scopes: [...ROLES.owner] }, server: { name: '机房', role: 'owner' } } as unknown as Session,
    {
      state: 'idle',
    },
  )
  const page = mount(<ServerSection store={store} />)
  await page.settle()
  const checked = () => page.tagged('button').find((b) => b['aria-label'] === '免批准工作流')?.['aria-checked']
  const before = checked()
  await page.click('免批准工作流')
  expect([before, checked()]).toEqual([false, true])
  expect(calls).toHaveBeenCalledWith('carriedAnyone', [true])
})
