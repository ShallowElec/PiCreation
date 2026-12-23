import type { Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import { createElement } from 'react'
import { expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import { storyOf } from '../../storyboard/fakeStory'
import { AwaitedPicture } from './useAwaitedStart'

// The page in a browser, whose modules read the window and location at import.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const sketch = { id: 'sketch', name: 'sketch', backend: 'local', tiers: ['high'], capabilities: ['text-to-image'] }

/** `local`, which runs `model` once the start asked for has come (`ready`). */
const backend = (ready: boolean, model: object = sketch) => {
  const offers = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
  const models = [model]
  return { ...offers, models, backends: [{ id: 'local', name: '本地', plugin: 'p', ready, offers }], runsOn: {} } as never
}

/** The page beside the canvas, with picture `a`, `of` a shot in `nodes` or of none, waiting on the start; `rev` is how far its copy is. */
function waiting(recipe: object, { of = {}, nodes = {}, rev = 0 } = {}) {
  const params = { name: '', recipe, results: [], current: 0, size: 280, steps: [], outputs: {}, ...of }
  const session = {
    document: { nodes: { a: { id: 'a', type: IMAGE, position: { x: 0, y: 0 }, params }, ...nodes }, edges: {} },
    rev,
    runs: [],
    backend: backend(false),
    models: { models: [] },
    plugins: { plugins: [] },
    settings: { model: '', tier: '', width: 1024, height: 1024, count: 1 },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ awaitingStart: { ask: 1, call: 'taken', picture: 'a' } })
  return { store, page: mount(createElement(AwaitedPicture, { store })) }
}
const start = { model: '', tier: '', width: 1024, height: 1024, count: 1 }

it.each<[string, string, string[][]]>([
  ['is made once something can make it', '雾中灯塔', [['a']]],
  ['is left as it is with no words to make it from, for its card to ask for them', ' ', []],
])('while another page shows in place of the canvas, the picture waiting on a start %s', async (_, prompt, ran) => {
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  const { store, page } = waiting({ ...defaultRecipe(start, backend(false), prompt), model: 'sketch' })
  await page.settle()
  expect(run).not.toHaveBeenCalled()
  await page.settle(() => store.set({ backend: backend(true) }))
  await page.settle(() => store.set({ backend: backend(true) }))
  expect(run.mock.calls.map(([ids]) => ids)).toEqual(ran)
})

it('a video of a shot that waited on a start covers the shot on the model it is given', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: null, rev: 1 })
  const film = { ...sketch, id: 'film', capabilities: ['text-to-video'], limits: { durations: [5, 10] } }
  const recipe = { ...defaultRecipe(start, backend(false)), model: 'gone', output: 'video', duration: 6 }
  const nodes = storyOf('s1', '船靠岸', { duration: '6s', held: true })
  const { store, page } = waiting(recipe, { of: { shotId: 's1' }, nodes, rev: 99 })
  await page.settle(() => store.set({ backend: backend(true, film), settings: { ...store.state.settings, model: 'film' } }))
  expect(execute.mock.calls).toMatchObject([
    [{ command: 'image.setRecipes', args: { items: [{ id: 'a', recipe: { model: 'film', duration: 10 } }] } }],
  ])
})
