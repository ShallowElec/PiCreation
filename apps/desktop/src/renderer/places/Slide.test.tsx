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
const slide = (view: string, onLanded?: () => void) => (
  <Slide view={view} spot={spot} {...(onLanded && { onLanded })}>
    {(v) => `[${v}]`}
  </Slide>
)

it('the view shown stays drawn beside the next until it has slid out', async () => {
  const shown = mount(slide('list'))
  shown.show(slide('page'))
  expect(shown.text()).toBe('[list][page]')
  await shown.fire('animationend', 'leaving')
  expect(shown.text()).toBe('[page]')
})

it('says the next view has landed only once the one shown has slid out and is gone', async () => {
  const seen: string[] = []
  const landed = () => seen.push(shown.text())
  const shown = mount(slide('list', landed))
  shown.show(slide('page', landed))
  expect(seen).toEqual([])
  await shown.fire('animationend', 'leaving')
  expect(seen).toEqual(['[page]'])
})

it.each<[string, () => void]>([
  ['motion is off', () => setMotion({ motion: 'off', still: [] })],
  ['the place’s animation is turned off', () => setMotion({ motion: 'system', still: ['place'] })],
])('the next view simply shows when %s', (_, still) => {
  still()
  const shown = mount(slide('list'))
  shown.show(slide('page'))
  expect(shown.text()).toBe('[page]')
})
