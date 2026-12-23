import type { Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import { createElement } from 'react'
import { expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import { AwaitedPicture } from './useAwaitedStart'

// The page in a browser, whose modules read the window and location at import.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

/** `local`, which runs `sketch` once the start asked for has come (`ready`). */
const backend = (ready: boolean) => {
  const offers = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
  const models = [{ id: 'sketch', name: 'sketch', backend: 'local', tiers: ['high'], capabilities: ['text-to-image'] }]
  return { ...offers, models, backends: [{ id: 'local', name: '本地', plugin: 'p', ready, offers }], runsOn: {} } as never
}

it.each<[string, string, string[][]]>([
  ['is made once something can make it', '雾中灯塔', [['a']]],
  ['is left as it is with no words to make it from, for its card to ask for them', ' ', []],
])('while another page shows in place of the canvas, the picture waiting on a start %s', async (_, prompt, ran) => {
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  const recipe = { ...defaultRecipe({ model: '', tier: '', width: 1024, height: 1024, count: 1 }, backend(false), prompt), model: 'sketch' }
  const params = { name: '', recipe, results: [], current: 0, size: 280, steps: [], outputs: {} }
  const session = {
    document: { nodes: { a: { id: 'a', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} },
    rev: 0,
    runs: [],
    backend: backend(false),
    models: { models: [] },
    plugins: { plugins: [] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ awaitingStart: { ask: 1, call: 'taken', picture: 'a' } })
  const page = mount(createElement(AwaitedPicture, { store }))
  await page.settle()
  expect(run).not.toHaveBeenCalled()
  await page.settle(() => store.set({ backend: backend(true) }))
  await page.settle(() => store.set({ backend: backend(true) }))
  expect(run.mock.calls.map(([ids]) => ids)).toEqual(ran)
})
