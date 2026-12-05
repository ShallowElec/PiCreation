import type { BackendInfo, Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE, type ImageParams } from '@picreation/kernel/shared/image'
import { act, type MouseEvent, type PointerEvent } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import { usePortPick } from './usePortPick'

// The page's modules read the window and location at import; the window here also hears keys, as the hook listens on
// it. React checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
const keys = vi.hoisted(() => {
  const keys: ((e: object) => void)[] = []
  vi.stubGlobal('window', {
    HTMLIFrameElement: class {},
    addEventListener: (type: string, listener: (e: object) => void) => type === 'keydown' && keys.push(listener),
    removeEventListener: (_: string, listener: (e: object) => void) => keys.splice(keys.indexOf(listener) >>> 0, 1),
  })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  return keys
})

const offers = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
const backend = {
  models: [{ id: 'a', name: 'a', backend: 'local', tiers: ['high'], capabilities: ['text-to-image', 'image-to-image'] }],
  runsOn: {},
  backends: [{ id: 'local', name: '本地', plugin: 'p', ready: true, offers }],
} as unknown as BackendInfo
const recipe = defaultRecipe({ model: 'a', tier: 'high', width: 64, height: 64, count: 1 }, backend, '灯塔')
const params: ImageParams = { name: '灯塔', recipe, results: [], current: 0, size: 256, steps: [], outputs: {} }
const node = (id: string) => ({ id, type: IMAGE, position: { x: 0, y: 0 }, params })

/** What is under the pointer: card `id`, or empty canvas. */
const over = (id: string | null) => ({ closest: (s: string) => (s === '[data-node]' && id ? { getAttribute: () => id } : null) })
/** The empty init port of card `p`. */
const initPort = {
  closest: (s: string) => (s === '[data-port-in]' ? { getAttribute: () => 'init', closest: () => ({ getAttribute: () => 'p' }) } : null),
}

let execute: ReturnType<typeof vi.spyOn<typeof api, 'execute'>>
beforeEach(() => {
  keys.length = 0
  execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: {}, rev: 1 })
})

/** Card `p`'s empty init port picking a picture, on a canvas holding cards `p` and `q`. */
async function picking() {
  const store = new Store(
    { document: { nodes: { p: node('p'), q: node('q') }, edges: {} }, rev: 0, runs: [], backend } as unknown as Session,
    {
      state: 'idle',
    },
  )
  const space = { current: false }
  let port: ReturnType<typeof usePortPick> | undefined
  function Probe() {
    port = usePortPick(store, space, true)
    return null
  }
  mount(<Probe />)
  const hook = () => port as ReturnType<typeof usePortPick>
  await act(async () => hook().click({ target: initPort } as unknown as MouseEvent))
  await act(async () => hook().pick())
  /** Presses `button` over `on`; true when the press was the picking's, not the canvas's. */
  const press = async (on: string | null, button = 0) => {
    let taken = false
    await act(async () => {
      taken = hook().press({ target: over(on), button, preventDefault: () => undefined } as unknown as PointerEvent)
    })
    return taken
  }
  return { store, space, hook, press }
}

it('a left press on another card while picking connects that card to the port', async () => {
  const { hook, press } = await picking()
  expect(hook().picking).toEqual({ node: 'p', role: 'init' })

  expect(await press('q')).toBe(true)
  expect(execute.mock.calls.map(([request]) => [request.command, request.args])).toEqual([
    ['edge.connect', { from: { node: 'q', port: 'image' }, to: { node: 'p', port: 'init' } }],
  ])
  expect(hook().picking).toBeNull()
})

it.each([
  ['the right button', 2, false, 'select'],
  ['the middle button', 1, false, 'select'],
  ['the left button with Space held', 0, true, 'select'],
  ['the left button with the pan tool', 0, false, 'pan'],
] as const)('a press with %s while picking is left to the canvas to pan, and picking goes on', async (_, button, held, tool) => {
  const { store, space, hook, press } = await picking()
  space.current = held
  store.set({ tool })

  expect(await press('q', button)).toBe(false)
  expect(execute).not.toHaveBeenCalled()
  expect(hook().picking).toEqual({ node: 'p', role: 'init' })
})

it('Escape puts picking away', async () => {
  const { hook } = await picking()
  await act(async () => keys.forEach((key) => key({ key: 'Escape', stopPropagation: () => undefined })))
  expect(hook().picking).toBeNull()
})
