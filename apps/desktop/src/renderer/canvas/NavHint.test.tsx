import type { Session } from '@picreation/kernel/shared/api'
import type { Scope } from '@picreation/kernel/shared/auth'
import { useRef } from 'react'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { NavHint } from './NavHint'

// The page in a browser on the kernel's machine: the page's modules read the window and location at import. React
// checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

/** The session of a person who has moved round no canvas yet, with the wheel set to `wheel`, at a page holding `scopes`. */
const sessionOf = (wheel: 'zoom' | 'pan', scopes: Scope[]) =>
  ({
    document: { nodes: {}, edges: {} },
    runs: [],
    project: { dir: '/a' },
    preferences: { wheel, navNoticed: false },
    principal: { scopes },
  }) as unknown as Session

/**
 * The hint on a canvas whose person has moved round none yet, with the wheel set to `wheel`, at a page whose token holds
 * `scopes`: by default one that may change the person's preferences (`own`).
 */
function canvas(wheel: 'zoom' | 'pan' = 'zoom', scopes: Scope[] = ['view', 'edit', 'run', 'own'], busy = false) {
  const store = new Store(sessionOf(wheel, scopes), { state: 'idle' })
  const saved = vi.spyOn(api, 'savePreferences').mockResolvedValue(undefined)
  function Canvas() {
    const root = useRef<HTMLDivElement>(null)
    return (
      <div ref={root} className="canvas">
        <NavHint store={store} rootRef={root} busy={busy} />
      </div>
    )
  }
  return { page: mount(<Canvas />), saved, store }
}

it('keeps the hint off the active draft while still noticing the user’s first zoom', async () => {
  const { page, saved } = canvas('zoom', undefined, true)
  await page.settle()
  expect(page.text()).toBe('')
  await page.fire('wheel', 'canvas', {})
  expect(saved).toHaveBeenCalledWith(expect.objectContaining({ navNoticed: true }))
})

it.each([
  ['the wheel', 'wheel', {}],
  ['a drag with the right button', 'pointermove', { buttons: 2 }],
  ['a drag with the middle button', 'pointermove', { buttons: 4 }],
])('the canvas says how to move round it until the person does, by %s, and then never again', async (_, type, init) => {
  const { page, saved } = canvas()
  await page.settle()
  const said = page.text()
  await page.fire(type, 'canvas', init)
  expect({ said, now: page.text(), saved: saved.mock.calls.map(([p]) => p.navNoticed) }).toEqual({
    said: '滚轮缩放，按住右键或中键拖动平移改为滚轮平移',
    now: '',
    saved: [true],
  })
})

// The page's elements find no class above them, so a target in the inspector is one whose `closest` finds it.
const inInspector = { closest: (panels: string) => (panels.split(', ').includes('.inspector') ? {} : null) }

it.each([
  ['a drag with the left button, which selects', 'pointermove', { buttons: 1 }, {}],
  ['a right press, which opens the menu', 'pointerdown', { button: 2 }, {}],
  ['the wheel scrolling the inspector', 'wheel', {}, inInspector],
  ['a drag with the right button on the inspector', 'pointermove', { buttons: 2 }, inInspector],
])('%s leaves the hint', async (_, type, init, own) => {
  const { page, saved } = canvas()
  await page.settle()
  await page.fire(type, 'canvas', init, own)
  expect({ shown: page.text() !== '', saved: saved.mock.calls.length }).toEqual({ shown: true, saved: 0 })
})

it.each([
  ['lost', { online: false }],
  ['paused', { paused: true }],
])('the hint makes way for the notice of a link to the kernel %s, which is shown where it is', async (_, link) => {
  const { page, store } = canvas()
  await page.settle(() => store.set(link))
  expect(page.text()).toBe('')
})

it('the hint sets the wheel to pan from where it says what the wheel does, and is gone', async () => {
  const { page, saved } = canvas()
  await page.click('改为滚轮平移')
  expect({ saved: saved.mock.calls.map(([p]) => [p.wheel, p.navNoticed]), now: page.text() }).toEqual({ saved: [['pan', true]], now: '' })
})

it('the hint at a page that may not change preferences, such as a guest’s, saves nothing: it goes once they move round the canvas, and offers no wheel setting', async () => {
  const { page, saved } = canvas('zoom', ['view'])
  await page.settle()
  const offered = page.said()
  await page.fire('wheel', 'canvas')
  expect({ offered, now: page.text(), saved: saved.mock.calls.length }).toEqual({ offered: [], now: '', saved: 0 })
})

it('the hint at a page that may not change preferences stays gone once the page takes its session again, as after a lost link', async () => {
  const { page, store } = canvas('zoom', ['view'])
  await page.settle()
  await page.fire('wheel', 'canvas')
  vi.spyOn(api, 'session').mockResolvedValue(sessionOf('zoom', ['view']))
  await store.reload()
  await page.settle()
  expect(page.text()).toBe('')
})
