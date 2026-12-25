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

const toasted = vi.hoisted(() => vi.fn())
vi.mock(import('../../toast'), async (original) => ({ ...(await original()), toast: toasted }))

it('turns 免批准工作流 on through the worker and shows it on', async () => {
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

it('saving the GPU rate says so, and 撤销 sets the rate it had before', async () => {
  vi.spyOn(gateway, 'server.disk').mockResolvedValue({ total: 2, free: 1, floor: 0, low: false })
  vi.spyOn(gateway, 'server.settings').mockResolvedValue({ idleProjectMinutes: 30 })
  const rates: unknown[] = []
  vi.spyOn(api, 'serverWorker').mockImplementation((name, [rate]) => {
    if (name === 'setGpuRate') rates.push(rate)
    const answers: Record<string, unknown> = {
      workerHello: { rate: { amount: 3, currency: 'CNY' } },
      downloadsAnyone: false,
      carriedAnyone: false,
    }
    return Promise.resolve(answers[name])
  })
  const store = new Store(
    { runs: [], principal: { scopes: [...ROLES.owner] }, server: { name: '机房', role: 'owner' } } as unknown as Session,
    { state: 'idle' },
  )
  const page = mount(<ServerSection store={store} />)
  await page.settle()
  toasted.mockClear()
  await page.type('显卡费率', '5')
  await page.fire('keydown', '显卡费率', { key: 'Enter' })
  const [said, , undo] = toasted.mock.calls.at(-1) as [string, number, { label: string; run(): void }]
  await page.settle(() => undo.run())
  expect({ said, undo: undo.label, rates, after: toasted.mock.calls.length }).toEqual({
    said: '显卡费率已改为 5 元/显卡小时',
    undo: '撤销',
    rates: [
      { amount: 5, currency: 'CNY' },
      { amount: 3, currency: 'CNY' },
    ],
    after: 1,
  })
})
