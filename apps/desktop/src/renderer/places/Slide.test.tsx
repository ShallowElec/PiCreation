import { afterEach, expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { setMotion } from '../motion'
import { Slide } from './Slide'

// React checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

afterEach(() => setMotion({ motion: 'system', still: [] }))

const spot = (view: string) => ({ depth: view === 'list' ? 0 : 1, order: 0 })
const slide = (view: string, jump = false) => (
  <Slide view={view} spot={spot} jump={jump}>
    {(v) => `[${v}]`}
  </Slide>
)

it('the view shown stays drawn beside the next until it has slid out', async () => {
  const shown = mount(slide('list'))
  await shown.show(slide('page'))
  expect(shown.text()).toBe('[list][page]')
  await shown.fire('animationend', 'leaving')
  expect(shown.text()).toBe('[page]')
})

it.each<[string, () => void, boolean]>([
  ['motion is off', () => setMotion({ motion: 'off', still: [] }), false],
  ['the place’s animation is turned off', () => setMotion({ motion: 'system', still: ['place'] }), false],
  ['told to jump, as to a search’s result', () => undefined, true],
])('the next view simply shows when %s', async (_, still, jump) => {
  still()
  const shown = mount(slide('list'))
  await shown.show(slide('page', jump))
  expect(shown.text()).toBe('[page]')
})
