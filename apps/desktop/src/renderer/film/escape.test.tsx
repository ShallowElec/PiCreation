/** Escape and a press elsewhere on the pages of a film: each takes away one thing, the last opened, and never the page. */
import type { Session } from '@picreation/kernel/shared/api'
import { emptyEpisode, filmEdit, filmPlace, readFilm, type Film } from '@picreation/kernel/shared/film'
import { storedCut } from '@picreation/kernel/shared/followCut'
import { emptyCut } from '@picreation/kernel/shared/timeline'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { holdModal } from '../modal'
import { openPanel } from '../panels'
import { newShot } from '../storyboard/draft'
import { StoryEditor } from '../storyboard/StoryEditor'
import { Store } from '../store'
import { makePicture } from './assemble'
import { FilmWorkspace } from './FilmWorkspace'

type Listener = (event: object) => void
const onWindow = vi.hoisted(() => {
  const heard: { type: string; listener: (event: object) => void; capture: boolean }[] = []
  vi.stubGlobal('window', {
    HTMLIFrameElement: class {},
    addEventListener: (type: string, listener: Listener, capture = false) => heard.push({ type, listener, capture }),
    removeEventListener: (type: string, listener: Listener) => {
      const at = heard.findIndex((item) => item.type === type && item.listener === listener)
      if (at >= 0) heard.splice(at, 1)
    },
  })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('Element', class {})
  vi.stubGlobal('HTMLButtonElement', class {})
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  return heard
})
afterEach(() => vi.restoreAllMocks())

/** 剧本, 分镜 or 剪辑 of the shots s1 and s2, each cut in, with s1 selected, under the pages' header. */
function filmPage(workspace: 'script' | 'board' | 'edit') {
  vi.spyOn(api, 'listProjects').mockResolvedValue([])
  const episode = emptyEpisode('episode', '第 1 集')
  episode.story.shots = ['s1', 's2'].map((id) => ({ ...newShot({ action: id }), id }))
  const clips = ['s1', 's2'].map((shotId) => ({ ...makePicture(24), id: `k-${shotId}`, shotId }))
  episode.cuts = [storedCut({ ...emptyCut('cut'), clips })]
  const film: Film = { ...readFilm({}).film, episodes: [episode] }
  const nodes = filmEdit(readFilm({}).film, film, {}, 1).put.map(({ id, params }) => ({
    id,
    type: filmPlace(id)!.type,
    params,
    position: { x: 0, y: 0 },
  }))
  const session = {
    documentId: 'document',
    document: { nodes: Object.fromEntries(nodes.map((node) => [node.id, node])), edges: {} },
    rev: 0,
    project: { name: '潮汐来信', dir: '/projects/tide' },
    runs: [],
    backend: { models: [], backends: [], runsOn: {} },
    // What 分镜 reads of the making of its pictures.
    contributions: { entries: [] },
    plugins: { plugins: [] },
    models: { models: [], folders: [] },
    settings: { model: '', tier: '', width: 1344, height: 768, count: 1 },
    envs: [],
    openRequests: [],
    preferences: { keys: {}, remoteMachines: false, budget: null },
    llmSpent: [],
    spent: [],
    saved: { state: 'saved' },
    principal: { name: '小林', kind: 'person', scopes: ['view', 'edit', 'own'] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ workspace, focusShot: 's1' })
  const page = mount(workspace === 'edit' ? <FilmWorkspace store={store} /> : <StoryEditor store={store} mode={workspace} />)
  /** Presses `key` with the focus in what has class `at`, a field with words when `inWords`, heard as in a browser until something stops it. */
  const press = async (key: string, at: string, inWords = false, target: object = document.body) => {
    let stopped = false
    const stop = () => void (stopped = true)
    const event = { key, target, stopPropagation: stop, stopImmediatePropagation: stop, preventDefault: () => undefined }
    const hear = (capture: boolean) =>
      page.settle(() => onWindow.filter((l) => l.type === 'keydown' && l.capture === capture).forEach((l) => stopped || l.listener(event)))
    await hear(true)
    const { target: _, ...onPage } = event
    // Without a browser's input events React follows a textarea by events this DOM has none of; an input's it leaves alone.
    if (!stopped) await page.fire('keydown', at, onPage, inWords ? { selectionStart: 1, nodeName: 'INPUT' } : {})
    if (!stopped) await page.tell('keydown', event)
    if (!stopped) await hear(false)
  }
  /** Presses on what has class `at`, outside all that is open. */
  const pressOn = async (at: string) => {
    await page.settle(() => onWindow.filter((l) => l.type === 'pointerdown').forEach((l) => l.listener({ target: document.body })))
    await page.tell('pointerdown', { target: document.body })
    await page.fire('click', at)
  }
  /** What is open over or beside the page, by what it is read out as. */
  const open = () => [
    ...page.tagged('aside').map((aside) => (aside.class?.endsWith('expanded') ? '设定与素材（展开）' : aside['aria-label'])),
    ...page.tagged('article').flatMap((row) => (row['aria-label'] === '单镜' ? ['单镜'] : [])),
    ...(page.said().includes('打开单镜') || page.said().includes('已上画布') ? ['菜单'] : []),
  ]
  return { store, page, press, pressOn, open }
}

it.each<[string, 'board' | 'edit', string[], string, string[][]]>([
  ['the shot menu, then the single shot, on 分镜', 'board', ['单镜', '更多'], 'board-shot', [['单镜', '菜单'], ['单镜'], [], []]],
  [
    'the widened 设定与素材, then that panel, which has the focus, in 剪辑',
    'edit',
    ['设定与素材', '展开管理器'],
    'film-library',
    [['设定与素材（展开）', '检视器'], ['素材与设定', '检视器'], ['检视器'], ['检视器']],
  ],
  ['no panel without the focus in 剪辑', 'edit', [], 'film-monitor-wrap', [['检视器'], ['检视器']]],
])('Escape closes %s, one press each', async (_, workspace, opening, at, seen) => {
  const { store, page, press, open } = filmPage(workspace)
  // Its button is the header's.
  for (const name of opening) await (name === '设定与素材' ? page.settle(() => openPanel(store, 'left', true)) : page.click(name))
  const shown = [open()]
  while (shown.length < seen.length) {
    await press('Escape', at)
    shown.push(open())
  }
  expect(shown).toEqual(seen)
  expect(store.state).toMatchObject({ workspace, focusShot: 's1' })
})

it.each<['script' | 'board' | 'edit', string]>([
  ['script', '版本与建议'],
  ['script', '剧本更多'],
  ['board', '更多'],
  ['board', '镜头 1 更多操作'],
  ['edit', '检视器'],
  ['edit', '剪辑设置'],
  ['edit', '版本'],
  ['edit', '批注'],
])('on %s, %s shows whether what it opens is open, and closes it by a second press and by Escape on it', async (workspace, button) => {
  const { store, page, press } = filmPage(workspace)
  await page.settle(() => openPanel(store, 'right', false))
  const isOpen = () => page.tagged('button')[page.said().indexOf(button)]?.['aria-expanded']
  const seen = [isOpen()]
  for (const act of [() => page.click(button), () => page.click(button), () => page.click(button), () => press('Escape', button)]) {
    await act()
    seen.push(isOpen())
  }
  expect(seen).toEqual([false, true, false, true, false])
})

it.each<['script' | 'edit', string[], string, string, string]>([
  ['script', ['版本与建议'], '导入候选草稿', 'side-panel', '版本与建议'],
  ['edit', ['批注', '给所有人'], '批注内容', 'side-panel', '批注'],
  ['edit', ['剪辑设置'], '字幕内容', 'side-panel', '剪辑设置'],
  ['edit', ['设定与素材', '设定'], '新设定名称', 'film-library', '素材与设定'],
  ['edit', ['设定与素材'], '图片网址', 'film-library', '素材与设定'],
])('on %s, what is typed beside the page after %j in %s outlives its panel, which Escape there only leaves first', async (...given) => {
  const [workspace, opening, field, panel, name] = given
  const { store, page, press, open } = filmPage(workspace)
  // The button of 设定与素材 is the header's.
  const start = async () => {
    for (const button of opening) await (button === '设定与素材' ? page.settle(() => openPanel(store, 'left', true)) : page.click(button))
  }
  await start()
  await page.type(field, '等潮水退去。')
  await press('Escape', field, true)
  expect([page.focused(), open().includes(name)]).toEqual([name, true])
  await press('Escape', panel)
  expect(open()).not.toContain(name)
  await start()
  expect(page.valueOf(field)).toBe('等潮水退去。')
})

it('a press on a row while the menu of another is open closes that and selects the row', async () => {
  const { store, page, pressOn, open } = filmPage('board')
  await page.settle(() => store.set({ focusShot: 's2' }))
  await page.click('镜头 2 更多操作')
  const before = open().length
  await pressOn('镜头 1')
  expect([before, open(), store.state.focusShot]).toEqual([1, [], 's1'])
})

it('the keys of 剪辑 go to a menu open over it', async () => {
  const { page, press } = filmPage('edit')
  const playhead = () => page.tagged('div').find((div) => div.role === 'slider')?.['aria-valuenow']
  const close = holdModal('menu', { above: true, covers: false })
  await press('ArrowRight', 'film-monitor-wrap')
  const under = playhead()
  close()
  await press('ArrowRight', 'film-monitor-wrap')
  expect([under, playhead()]).toEqual([0, 1])
})

it('Space plays in 剪辑 with the focus on the button whose panel Escape closed', async () => {
  const { page, press, open } = filmPage('edit')
  await press('Escape', 'side-panel')
  const focused = page.focused()
  await press(' ', focused!, false, new HTMLButtonElement())
  expect([focused, open(), page.said().includes('暂停')]).toEqual(['检视器', [], true])
})

it.each([
  ['the switch', ['单镜']],
  ['the cell menu', ['镜头 1 更多操作', '打开单镜']],
  ['the clock', ['编辑镜头 1 时长']],
] as const)('Escape from a shot opened with %s focuses the corresponding wall cell', async (_, opening) => {
  const { page, press } = filmPage('board')
  for (const name of opening) await page.click(name)
  expect(page.headings()).toContain('镜头 1')
  await press('Escape', 'board-shot')
  expect(page.focused()).toBe('镜头 1')
})

it('leaves a tag editor before returning to the wall', async () => {
  const { page, press } = filmPage('board')
  await page.click('单镜')
  await page.click('添加')
  await page.click('景别')
  expect(page.focused()).toBe('景别')
  await press('Escape', '景别', true)
  expect(page.headings()).toContain('镜头 1')
  expect(page.tagged('input').some((input) => input['aria-label'] === '景别')).toBe(false)
  await press('Escape', 'board-shot')
  expect(page.focused()).toBe('镜头 1')
})

it('the script menu toggles and cancels its table import without discarding the pasted draft', async () => {
  const { page } = filmPage('script')
  const toggle = async () => {
    await page.click('剧本更多')
    await page.click('导入分镜')
  }
  await toggle()
  await page.type('粘贴分镜表', '镜号\t画面\n1\t海面')
  await toggle()
  expect(page.said()).not.toContain('确认导入')
  await toggle()
  expect(page.valueOf('粘贴分镜表')).toBe('镜号\t画面\n1\t海面')
  await page.click('取消')
  expect(page.said()).not.toContain('确认导入')
})
