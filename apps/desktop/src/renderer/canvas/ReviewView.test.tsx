import type { Session } from '@picreation/kernel/shared/api'
import type { ImageParams } from '@picreation/kernel/shared/image'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { next, openReview, type Review } from './review'
import { ReviewView, type ReviewCommands } from './ReviewView'

// The page's modules read the window and location at import. React checks the window for a focused iframe on each
// commit, and `act` warns unless told it runs in a test. Review reads where its strip has slid and sizes thumbnails
// for the screen's pixels.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('getComputedStyle', () => ({ transform: 'none' }))
  vi.stubGlobal('devicePixelRatio', 1)
})

/** Picture 灯塔 with three results, showing the second. */
const picture = {
  name: '灯塔',
  recipe: null,
  results: [0, 1, 2].map((i) => ({ asset: `${String(i).padStart(64, '0')}.png`, width: 4, height: 3 })),
  current: 1,
  size: 420,
  steps: [],
} as unknown as ImageParams
const pictures = (id: string) => (id === 'p' ? picture : undefined)

const nothing = () => undefined
const commands: ReviewCommands = {
  close: nothing,
  next: nothing,
  previous: nothing,
  grid: nothing,
  like: nothing,
  likedOnly: nothing,
  pick: nothing,
  export: nothing,
  show: nothing,
}

/** Review `review` drawn for a page whose token holds `scopes`. */
function reviewing(review: Review, scopes: string[] = ['view', 'edit', 'run']) {
  const store = new Store(
    {
      runs: [],
      preferences: {},
      contributions: { entries: [] },
      downloads: { downloads: [] },
      principal: { scopes },
    } as unknown as Session,
    { state: 'idle' },
  )
  return mount(
    <ReviewView
      store={store}
      review={review}
      pictures={pictures}
      commands={commands}
      from={() => null}
      viewport={{ w: 1600, h: 1000 }}
      back="画布"
      onClosed={nothing}
    />,
  )
}

const opened = openReview(['p'], pictures)!

it.each([
  ['a page that may edit', ['view', 'edit', 'run'], true],
  ['a page that may only view', ['view'], false],
])('review offers liking and picking the result shown only to %s', (_, scopes, offered) => {
  // On a result its picture does not show yet, where there is something to pick.
  const said = reviewing(next(opened, pictures), scopes).said()
  expect(said.some((name) => name.startsWith('喜欢'))).toBe(offered)
  expect(said.some((name) => name.startsWith('设为当前'))).toBe(offered)
})

it.each([
  ['the result its picture shows', opened, 1],
  ['another result', next(opened, pictures), 0],
])('review marks 当前 on %s', (_, review, marks) => {
  const badges = reviewing(review)
    .tagged('span')
    .filter((attrs) => attrs.class === 'review-current')
  expect(badges).toHaveLength(marks)
})

it.each([
  ['the result its picture already shows', opened, false],
  ['another result', next(opened, pictures), true],
])('设为当前 is offered, as a button and its key, only on %s', (_, review, offered) => {
  const page = reviewing(review)
  const pick = page.tagged('button').find((attrs) => attrs['aria-label']?.startsWith('设为当前'))
  expect(!!pick && !('disabled' in pick)).toBe(offered)
  // The text of the hint under the buttons, not of the state 当前 that stands in for the button.
  expect(page.text().includes('设为当前')).toBe(offered)
})
