import type { Session } from '@picreation/kernel/shared/api'
import type { JobList } from '@picreation/kernel/shared/calls/worker'
import { expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import { Queue } from './Queue'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { origin: 'https://gpu.example' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

it('names a job’s model from the library and cancels another person’s running job only once asked again', async () => {
  const list: JobList = {
    jobs: [],
    queue: [{ id: 'j1', account: { id: 'b'.repeat(16), name: '小红' }, kind: 'image', model: 'sha256:abc', state: 'running' }],
  }
  const calls = vi.spyOn(api, 'serverWorker').mockImplementation((name) => Promise.resolve(name === 'jobsList' ? list : undefined))
  const session = {
    runs: [],
    principal: { scopes: ['admin'], account: 'a'.repeat(16) },
    backend: { models: [], backends: [] },
    models: { models: [{ id: 'sha256:abc', card: { name: 'FLUX.1 dev' } }] },
  }
  const page = mount(<Queue store={new Store(session as unknown as Session, { state: 'idle' })} />)
  await page.settle()
  expect(page.text()).toContain('FLUX.1 dev')
  expect(page.text()).not.toContain('sha256:abc')
  await page.click('取消任务')
  expect(calls).not.toHaveBeenCalledWith('jobsCancel', ['j1'])
  await page.click('取消任务')
  expect(calls).toHaveBeenCalledWith('jobsCancel', ['j1'])
})
