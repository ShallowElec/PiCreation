import type { Session } from '@picreation/kernel/shared/api'
import { filmEdit, readFilm, replaceEpisode } from '@picreation/kernel/shared/film'
import { IMAGE } from '@picreation/kernel/shared/image'
import { PASSAGE_SENT } from '@picreation/kernel/shared/pointed'
import { defaultPreferences } from '@picreation/kernel/shared/prefs'
import { createRef } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { api, client } from '../bridge'
import { mount } from '../fakeDom'
import { placeAt } from '../places/places'
import { Store } from '../store'
import type { WorkspaceState } from '../state/workspace'
import { newShot } from '../storyboard/draft'
import { PromptLine } from './PromptLine'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const FIELD = '对小派说'
const asset = (n: number) => `${String(n).padStart(64, '0')}.png`

/** Six cards, `p1` to `p6`, each but the last with a picture; `p2` is of the second of two shots. */
function nodes() {
  const cards = Array.from({ length: 6 }, (_, i) => {
    const results = i < 5 ? [{ asset: asset(i + 1), width: 64, height: 36 }] : []
    const params = { name: `图 ${i + 1}`, recipe: null, results, current: 0, size: 260, ...(i === 1 && { shotId: 'b' }) }
    return { id: `p${i + 1}`, type: IMAGE, position: { x: 0, y: 0 }, params }
  })
  const held = Object.fromEntries(cards.map((card) => [card.id, card]))
  const { film } = readFilm(held)
  const [episode] = film.episodes
  const story = {
    ...episode!.story,
    script: '海面起雾。灯塔亮起。',
    shots: [
      { ...newShot(), id: 'a' },
      { ...newShot(), id: 'b' },
    ],
  }
  const { put } = filmEdit(film, replaceEpisode(film, { ...episode!, story }), held, 1)
  const records = put.map(({ id, params }) => [id, { id, type: id.split('/')[0]!, position: { x: 0, y: 0 }, params }])
  return { ...held, ...Object.fromEntries(records) }
}

const prompt = vi.spyOn(api, 'agentPrompt')
beforeEach(() => void prompt.mockReset().mockResolvedValue({ turn: 't1' }))

function line(at: Partial<WorkspaceState>, provider: object = {}) {
  const session = {
    document: { nodes: nodes(), edges: {} },
    rev: 0,
    runs: [],
    agents: [],
    asks: [],
    questions: [],
    plugins: { plugins: [] },
    principal: { scopes: ['view', 'edit'] },
    preferences: defaultPreferences('1'),
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const providers = [{ id: 'sea', loggedIn: 'api_key', models: ['eye'], latest: 'eye', ...provider }]
  store.set({ agent: { providers, running: [], receipts: [] } as never, ...at })
  const shown = mount(<PromptLine store={store} open close={() => undefined} field={createRef()} />)
  const send = async (words: string) => {
    await shown.type(FIELD, words)
    await shown.press(FIELD, 'Enter')
    return prompt.mock.lastCall?.[3]
  }
  /** What the chips say of the pictures that go. */
  const eyes = () => shown.tagged('span').flatMap((attrs) => (attrs['role'] === 'img' ? [attrs['aria-label']] : []))
  return { store, shown, send, eyes }
}

const episodeId = readFilm({}).film.episodes[0]!.id
const card = (n: number) => ({ id: `p${n}`, ...(n < 6 && { asset: asset(n) }) })

it.each<[string, Partial<WorkspaceState>, string, object, string?]>([
  [
    'the cards selected on the canvas, with the first four pictures',
    { selected: new Set(['p1', 'p2', 'p3', 'p4', 'p5', 'p6']) },
    '已选 6 张',
    { page: 'canvas', cards: [1, 2, 3, 4, 5, 6].map(card) },
    '小派会看到 4 张图',
  ],
  ['a card with no picture yet, and no eye', { selected: new Set(['p6']) }, '已选 1 张', { page: 'canvas', cards: [card(6)] }],
  [
    'the card whose own page is open, not what is selected under it',
    { edited: { node: 'p1', step: null, asset: asset(1) }, selected: new Set(['p3']) },
    '图 1',
    { page: 'picture', cards: [card(1)] },
    '小派会看到 1 张图',
  ],
  [
    'the shot in view with the picture it shows',
    { workspace: 'board', focusShot: 'b' },
    '分镜 2',
    { page: 'board', shot: { ...card(2), card: 'p2', id: 'b', episodeId } },
    '小派会看到 1 张图',
  ],
  [
    'the passage selected in the script instead of its shot',
    { workspace: 'script', focusShot: 'b', scriptSelection: { start: 5, end: 10, text: '灯塔亮起。' } },
    '剧本 5 字',
    { page: 'script', passage: { episodeId, start: 5, end: 10, text: '灯塔亮起。' } },
  ],
])('sends with a question %s, as its chip says', async (_, at, label, sent, eye) => {
  const { shown, send, eyes } = line(at)
  expect(shown.text()).toContain(label)
  expect(eyes()).toEqual(eye ? [eye] : [])
  expect(await send('这里呢')).toEqual({ ...sent, chips: [label] })
})

it('shows over a chip which pictures really go, and the words a passage starts with', async () => {
  const { store, shown } = line({ selected: new Set(['p1', 'p2', 'p3', 'p4', 'p5', 'p6']) }, { blind: ['none'] })
  const tips = () => shown.tagged('span').filter((attrs) => attrs['class'] === 'talk-point')
  expect(tips()).toMatchObject([{ 'data-tip-pictures': [1, 2, 3, 4].map(asset).join(' ') }])
  await shown.settle(() => store.set({ workspace: 'script', scriptSelection: { start: 5, end: 10, text: '灯塔亮起。' } }))
  expect(tips()).toMatchObject([{ 'data-tip': '灯塔亮起。' }])
})

it('tells the script whether its passage goes along', async () => {
  const { store, shown } = line({ workspace: 'script', scriptSelection: { start: 5, end: 10, text: '灯塔亮起。' } })
  await shown.settle()
  expect(store.state.passageGoes).toBe(true)
  await shown.click('不附带剧本 5 字')
  expect(store.state.passageGoes).toBe(false)
})

it('sends a passage too long to go whole with how much of it went on the chip', async () => {
  const text = '雾'.repeat(PASSAGE_SENT + 7)
  const { shown, send } = line({ workspace: 'script', scriptSelection: { start: 0, end: text.length, text } })
  expect(shown.text()).toContain(`剧本 前 ${PASSAGE_SENT} 字，共 ${PASSAGE_SENT + 7} 字`)
  expect(await send('缩短')).toMatchObject({ passage: { text: text.slice(0, PASSAGE_SENT), length: text.length } })
})

it('sends only that something was left out once its chip is taken out, and the chip is back for the next question', async () => {
  const { shown, send } = line({ selected: new Set(['p1']) })
  await shown.click('不附带已选 1 张')
  expect(shown.said()).toContain('附上已选 1 张')
  expect(await send('随便聊聊')).toEqual({ page: 'canvas', leftOut: ['cards'] })
  expect(await send('这张呢')).toMatchObject({ cards: [card(1)], chips: ['已选 1 张'] })
})

it('puts a chip back for what is selected after one was taken out', async () => {
  const { store, shown, send } = line({ selected: new Set(['p1']) })
  await shown.click('不附带已选 1 张')
  await shown.settle(() => store.set({ selected: new Set(['p3']) }))
  expect(await send('这张呢')).toMatchObject({ cards: [card(3)] })
})

it('says on the chip that the model cannot see pictures, by the running turn’s model before the chosen one', async () => {
  const { store, shown, eyes } = line({ selected: new Set(['p1']) }, { blind: ['eye'] })
  expect(eyes()).toEqual(['当前模型看不了图'])
  const running = [{ turn: 't1', client, label: '', status: '', spent: [], sees: true }]
  await shown.settle(() => store.set({ agent: { ...store.state.agent!, running: running as never } }))
  expect(eyes()).toEqual(['小派会看到 1 张图'])
})

it('sends the passage the person selected while 小派 works, and says of the shot it follows that it is only following', async () => {
  const running = [{ turn: 't1', client, label: '', status: '', spent: [] }]
  const { store, shown, send } = line({ workspace: 'script', scriptSelection: { start: 5, end: 10, text: '灯塔亮起。' } })
  await shown.settle(() => store.set({ agent: { ...store.state.agent!, running: running as never } }))
  const sent = await send('这段改短')
  expect(sent).toMatchObject({ passage: { text: '灯塔亮起。' } })
  expect(sent).not.toHaveProperty('leftOut')
  await shown.settle(() => store.set({ workspace: 'board', focusShot: 'b', scriptSelection: null }))
  expect(await send('天再暗一点')).toEqual({ page: 'board', follows: true })
})

it('keeps a picture taken out of the question out while its page shows another state of it', async () => {
  const { store, shown, send } = line({ edited: { node: 'p1', step: null, asset: asset(1) } })
  await shown.click('不附带图 1')
  await shown.settle(() => store.set({ edited: { node: 'p1', step: 'cut', asset: asset(9) } }))
  expect(await send('随便聊聊')).toEqual({ page: 'picture', leftOut: ['cards'] })
  expect(await send('背景怎么样')).toMatchObject({ cards: [{ id: 'p1', asset: asset(9) }] })
})

it('keeps a passage taken out of the question out when it is rewritten, until the person selects another', async () => {
  const drawn = { start: 5, end: 10, text: '灯塔亮起。' }
  const { store, shown, send } = line({ workspace: 'script', scriptSelection: drawn })
  await shown.click('不附带剧本 5 字')
  await shown.settle(() => store.set({ scriptSelection: { start: 5, end: 8, text: '灯亮。', drawn } }))
  expect(shown.said()).toContain('附上剧本 3 字')
  await shown.settle(() => store.set({ scriptSelection: { start: 0, end: 5, text: '海面起雾。' } }))
  expect(await send('这段改短')).toMatchObject({ passage: { text: '海面起雾。' } })
})

it('names the page alone, without a chip, where nothing can be pointed at', async () => {
  const { shown, send } = line({ place: placeAt('models'), selected: new Set(['p1']) })
  expect(shown.tagged('div').map((attrs) => attrs['aria-label'])).not.toContain('这句话附带的内容')
  expect(await send('哪个模型适合海报')).toEqual({ page: 'models' })
})
