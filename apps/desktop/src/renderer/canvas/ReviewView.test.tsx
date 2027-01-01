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
  remove: nothing,
  same: nothing,
  reference: nothing,
}

/** Review `review` of `of`'s pictures drawn for a page whose token holds `scopes`, where their model takes only `takes`. */
function reviewing(review: Review, scopes: string[] = ['view', 'edit', 'run'], of = pictures, takes?: string[]) {
  const store = new Store(
    {
      document: { nodes: {}, edges: {} },
      runs: [],
      preferences: {},
      contributions: { entries: [] },
      downloads: { downloads: [] },
      principal: { scopes },
      backend: { models: [{ id: 'm', name: 'SDXL', backend: 'b', tiers: [''], capabilities: [], takes }], backends: [], runsOn: {} },
      models: { models: [] },
    } as unknown as Session,
    { state: 'idle' },
  )
  return mount(
    <ReviewView
      store={store}
      review={review}
      pictures={of}
      commands={commands}
      from={() => null}
      viewport={{ w: 1600, h: 1000 }}
      back="画布"
      onClosed={nothing}
    />,
  )
}

const opened = openReview(['p'], pictures)!

it('review has no reference shortcut when no model can take a reference', () => {
  expect(
    reviewing(opened)
      .said()
      .some((s) => s.startsWith('用作参考')),
  ).toBe(false)
})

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

it('review names the shown result’s model, size and seed, which tell results apart', () => {
  const recipe = { model: 'm', tier: '', width: 512, height: 384, prompt: '', seed: null, refs: [] }
  const made = { ...picture, results: picture.results.map((r, i) => ({ ...r, made: { recipe, inputs: [], seed: 40 + i } })) }
  const of = (id: string) => (id === 'p' ? (made as unknown as ImageParams) : undefined)
  const text = reviewing(openReview(['p'], of)!, undefined, of).text()
  expect(['SDXL', '512 × 384', '种子 41'].filter((said) => text.includes(said))).toEqual(['SDXL', '512 × 384', '种子 41'])
})

it.each<[string, string[], boolean]>([
  ['its steps', ['prompt', 'steps'], true],
  ['no steps where its model takes none', ['prompt', 'size'], false],
])('review says the prompt the shown result was made with, and %s', (_, takes, steps) => {
  const recipe = { model: 'm', tier: '', width: 512, height: 384, steps: 28, prompt: '雾中灯塔', seed: null, refs: [] }
  const results = picture.results.map((r) => ({ ...r, made: { recipe, inputs: [], seed: 41 } }))
  const of = (id: string) => (id === 'p' ? ({ ...picture, results } as unknown as ImageParams) : undefined)
  const text = reviewing(openReview(['p'], of)!, undefined, of, takes).text()
  expect([text.includes('雾中灯塔'), text.includes('步数 28')]).toEqual([true, steps])
})

it('plays just the selected recording in review and never decodes recordings as grid images', () => {
  const results = ['a', 'b'].map((id) => ({ kind: 'audio' as const, asset: `${id.repeat(64)}.wav`, width: 1024, height: 256, duration: 5 }))
  const sounds = (): ImageParams => ({ ...picture, results })
  const open = openReview(['p'], sounds)!
  const page = reviewing(open, undefined, sounds)
  expect(page.tagged('audio')).toMatchObject([{ src: expect.stringContaining(results[1]!.asset) }])
  expect(page.said().some((label) => label.startsWith('导出这段'))).toBe(true)
  const grid = reviewing({ ...open, grid: true }, undefined, sounds)
  expect(grid.tagged('img')).toEqual([])
  expect(grid.tagged('audio')).toEqual([])
})

/** Picture 灯塔 as `p`, and as `q` with only its first result. */
const withSingle = (id: string) =>
  id === 'p' ? picture : id === 'q' ? { ...picture, results: picture.results.slice(0, 1), current: 0 } : undefined

it.each([
  ['one of three is offered', ['p'], '删除这张', 'offered'],
  ['its picture’s only one is greyed, saying why', ['q', 'p'], '只剩一张结果，不能单独删除', 'greyed'],
])('review’s 删除这张 on %s', (_, ids, label, state) => {
  const button = reviewing(openReview(ids, withSingle)!, undefined, withSingle)
    .tagged('button')
    .find((attrs) => attrs['aria-label']?.startsWith(label))
  expect(button ? ('disabled' in button ? 'greyed' : 'offered') : 'missing').toBe(state)
})

/** Picture 灯塔 as `p` with three video clips, and as `q` with only its first. */
const clips = (id: string) => {
  const shown = withSingle(id)
  return shown && ({ ...shown, results: shown.results.map((r) => ({ ...r, kind: 'video' })) } as unknown as ImageParams)
}

it.each([
  ['one of three', ['p'], '删除这段'],
  ['its picture’s only one, greyed', ['q', 'p'], '只剩一段结果，不能单独删除'],
])('review’s remove button on a video clip, %s, calls it a clip', (_, ids, label) => {
  const said = reviewing(openReview(ids, clips)!, undefined, clips).said()
  expect(said.some((name) => name.startsWith(label))).toBe(true)
})
