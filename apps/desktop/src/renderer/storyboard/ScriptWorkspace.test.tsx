import { builtinCommands, CommandBus } from '@picreation/core'
import type { History, Session } from '@picreation/kernel/shared/api'
import { emptyEpisode, filmEdit, filmPlace, readFilm, type Episode } from '@picreation/kernel/shared/film'
import { storyShot } from '@picreation/kernel/shared/shotTable'
import type { StoryShot } from '@picreation/kernel/shared/story'
import { shotDisplayNumber } from '@picreation/kernel/shared/storyboard'
import { appCommands, keepWordsOnUndo } from '@picreation/kernel/testing'
import { act } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { goTo } from '../pages'
import { Store } from '../store'
import { saveAll } from '../unsaved'
import { StoryEditor } from './StoryEditor'

const newWindow = vi.hoisted(() => {
  const install = () => vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  install()
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  return install
})
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))
afterEach(() => {
  vi.restoreAllMocks()
  // A film writer listens for composition events for the lifetime of its window.
  newWindow()
})

/** A script in the project, saved and undone through the real film commands. */
function manuscript(script = '', shots: StoryShot[] = [], editable = true, others: Episode[] = []) {
  const { film } = readFilm({})
  const episode = { ...film.episodes[0]!, story: { title: '', script, shots } }
  const { put } = filmEdit(film, { ...film, episodes: [episode, ...others] }, {}, 1)
  const nodes = Object.fromEntries(put.map(({ id, params }) => [id, { id, type: filmPlace(id)!.type, position: { x: 0, y: 0 }, params }]))
  let next = 0
  const bus = new CommandBus([...builtinCommands, ...appCommands(() => null)], {
    document: { nodes, edges: {} },
    newId: () => `id-${++next}`,
    onListenerError: (error) => {
      throw error
    },
  })
  keepWordsOnUndo(bus)
  const session = {
    documentId: 'script',
    project: { name: '渡轮', dir: '/film' },
    document: bus.document,
    rev: 0,
    history: {},
    runs: [],
    backend: { models: [], backends: [], runsOn: {} },
    principal: { id: 'writer', name: '林', kind: 'person', scopes: editable ? ['view', 'edit'] : ['view'] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ workspace: 'script' })
  bus.subscribe((broadcast) => {
    const history = { undo: bus.undoLabel, undoRev: bus.undoRevOf(undefined), redo: bus.redoLabel } as History
    store.update({ broadcast, history })
  })
  vi.spyOn(api, 'execute').mockImplementation(async ({ command, args, id }) =>
    bus.execute({ command, args, actor: 'user', ...(id && { id }) }),
  )
  const saved = () => readFilm(bus.document.nodes).film.episodes[0]!.story
  const page = mount(<StoryEditor store={store} mode="script" />)
  const split = async () => {
    await page.click('拆成分镜')
    await page.click('按行拆')
    await act(async () => void (await saveAll()))
  }
  return { store, page, saved, split, bus }
}

it('opens a blank page ready to type, or lets the writer skip it without creating a shot', async () => {
  const { page, store, saved } = manuscript()
  expect(page.saidIn('script-ways')).toEqual(['自己写', '我有剧本', '只有一个念头'])
  await page.click('自己写')
  expect(page.focused()).toBe('剧本')
  await page.click('剧本更多')
  await page.click('返回开始')
  await page.click('跳过剧本，直接排镜头')
  expect([store.state.workspace, saved().shots]).toEqual(['board', []])
})

it('previews pasted words without writing them until confirmed, then puts the caret after the last word', async () => {
  const { page, saved } = manuscript()
  const words = '第一场　码头\n  𠮷明回头。\n'
  await page.click('我有剧本')
  await page.type('粘贴剧本', words)
  await page.click('返回')
  expect(saved().script).toBe('')
  await page.click('我有剧本')
  await page.click('导入剧本')
  expect([page.focused(), page.caret(), page.valueOf('剧本')]).toEqual(['剧本', words.length, words])
  await act(async () => void (await saveAll()))
  expect(saved().script).toBe(words)
})

it('keeps the initially open episode’s import preview when returning to it by id', async () => {
  const { page, store } = manuscript('', [], true, [emptyEpisode('next', '第二集')])
  const first = readFilm(store.state.doc.nodes).film.episodes[0]!.id
  await page.click('我有剧本')
  await page.type('粘贴剧本', '潮水退去。')
  await page.settle(() => store.set({ opened: { episode: 'next', cuts: {} } }))
  await page.click('我有剧本')
  expect(page.valueOf('粘贴剧本')).toBe('')
  await page.type('粘贴剧本', '潮水涨了。')
  await page.settle(() => store.set({ opened: { episode: first, cuts: {} } }))
  await page.click('我有剧本')
  expect(page.valueOf('粘贴剧本')).toBe('潮水退去。')
})

it('reads dropped text with normalized line endings and keeps the preview if the next file is unsupported', async () => {
  const { page } = manuscript()
  const drop = (name: string) => page.fire('drop', 'script-start', { dataTransfer: { files: [new File(['雾。\r\n笛声。'], name)] } })
  await drop('码头.md')
  expect(page.valueOf('粘贴剧本')).toBe('雾。\n笛声。')
  await drop('码头.pdf')
  expect(page.text()).toContain('请选择 Word')
  expect(page.valueOf('粘贴剧本')).toBe('雾。\n笛声。')
})

it.each([
  ['', '只有一个念头', '先写一段剧本'],
  ['船来了。\n船走了。', '让小派拆', '只把还没有镜头的段落'],
])('opens a proposal for %s without sending or replacing the conversation draft', async (script, action, request) => {
  const { page, store } = manuscript(script)
  const send = vi.spyOn(api, 'agentPrompt').mockRejectedValue(new Error('Unexpected send'))
  await page.settle(() => store.set({ agentDraft: '我的草稿' }))
  if (script) await page.click('拆成分镜')
  await page.click(action)
  expect(store.state).toMatchObject({ openAgent: true, agentDraft: '我的草稿' })
  expect(store.state.agentDrafts[0]?.text).toContain(request)
  expect(send).not.toHaveBeenCalled()
})

it('links thumbnails and the caret in both directions, including two shots in the same paragraph', async () => {
  const script = '天亮了。\n灯灭了。船靠岸。'
  const shots = ['天亮了。', '灯灭了。', '船靠岸。'].map((source) => storyShot(source, { source, action: source }))
  const { page, store } = manuscript(script, shots)
  const start = script.indexOf('船')
  await page.fire('mouseup', 'script-editor', {}, { value: script, selectionStart: start, selectionEnd: start })
  expect(store.state.focusShot).toBe('船靠岸。')
  expect(
    page
      .tagged('button')
      .filter((b) => b['aria-current'] === 'step')
      .map((b) => b['aria-label']),
  ).toEqual(['镜头 3：船靠岸。'])
  await page.click('镜头 2：灯灭了。')
  expect([page.focused(), page.caret(), store.state.focusShot]).toEqual(['剧本', script.indexOf('灯'), '灯灭了。'])
  expect(store.state.scriptSelection).toEqual({ start: script.indexOf('灯'), end: start, text: '灯灭了。' })
})

it('binds repeated paragraphs by UTF-16 offset, excluding blank lines, scene headings and cast lists', async () => {
  const script = '第一场　码头\n角色：𠮷明\n  雨停了。\n\n雨停了。'
  const { split, saved } = manuscript(script)
  await split()
  const starts = [script.indexOf('雨'), script.lastIndexOf('雨')]
  expect(saved().shots.map((shot) => shot.anchor)).toEqual(starts.map((start) => ({ start, end: start + 4 })))
  expect(saved().shots.map((shot) => shot.people)).toEqual(['𠮷明', '𠮷明'])
})

it.each([
  ['spreadsheet', '镜号\t画面\t原文\nA\t"雨停了。\n灯亮了。"\t雨停了。\nB\t远景\t雨停了。'],
  ['Markdown', '| 镜号 | 画面 | 原文 |\n| --- | --- | --- |\n| A | 雨停了。\\|灯亮了。 | 雨停了。 |\n| B | 远景 | 雨停了。 |'],
  ['horizontal', '| Shot | A | B |\n| --- | --- | --- |\n| Action | 雨停了。 | 远景 |\n| Source | 雨停了。 | 雨停了。 |'],
])('locates repeated excerpts in their source cells in a %s table, not in a description', async (_, script) => {
  const { page, split, saved, store } = manuscript(script)
  await split()
  const starts = [...script.matchAll(/雨停了。/g)].slice(1).map((match) => match.index)
  expect(saved().shots.map((shot) => shot.anchor)).toEqual(starts.map((start) => ({ start, end: start + 4 })))
  await page.settle(() => goTo(store, { workspace: 'script' }))
  await page.click('镜头 B：远景')
  expect(page.caret()).toBe(script.lastIndexOf('雨停了。'))
})

it.each([
  ['镜号\t原文\nA\t雨停了。\nB\t雨停了。', '\nC\t雨停了。'],
  ['| Shot | A | B |\n| Source | 雨停了。 | 雨停了。 |', ' 雨停了。 |'],
])('fills only the added source cell in %s even when it repeats earlier text', async (script, added) => {
  const { page, store, split, saved } = manuscript(script)
  await split()
  const before = saved().shots
  await page.settle(() => goTo(store, { workspace: 'script' }))
  const changed = script.replace('| B |', '| B | C |') + added
  await page.type('剧本', changed)
  expect(page.text()).toContain('1 段还没有镜头')
  await page.click('定位')
  expect(page.caret()).toBe(changed.lastIndexOf('雨停了。'))
  await split()
  expect(saved().shots).toEqual([...before, expect.objectContaining({ number: 'C', source: '雨停了。' })])
})

it('recognizes a numbered row without a source after both picture and sound were edited', async () => {
  const kept = storyShot('kept', { number: '3A', action: '背影', sound: '鸟鸣' })
  const { saved, split } = manuscript('镜号\t画面\t声音\n3A\t海面\t潮声\n4\t灯塔\t风声', [kept])
  await split()
  expect(saved().shots).toEqual([kept, expect.objectContaining({ number: '4', action: '灯塔', sound: '风声' })])
})

it('keeps an edited unnumbered shot tied to its original table row when filling the next one', async () => {
  const row = '海面\t远景'
  const script = `画面\t景别\n${row}`
  const { page, store, bus, saved, split } = manuscript(script)
  await split()
  const { film } = readFilm(bus.document.nodes)
  const episode = film.episodes[0]!
  const edited = { ...episode.story.shots[0]!, action: '甲板上的背影' }
  const changed = { ...episode, story: { ...episode.story, shots: [edited] } }
  await page.settle(() => {
    const args = filmEdit(film, { ...film, episodes: [changed] }, bus.document.nodes, 2)
    bus.execute({ command: 'film.save', args, actor: 'user' })
    goTo(store, { workspace: 'script' })
  })
  await page.click('镜头 1：甲板上的背影')
  expect(store.state.scriptSelection).toEqual({ start: script.indexOf(row), end: script.length, text: row })
  await page.type('剧本', `${script}\n海面\t近景`)
  expect(page.text()).toContain('1 段还没有镜头')
  await split()
  expect(saved().shots).toEqual([edited, expect.objectContaining({ action: '海面', size: '近景' })])
})

it('inserts between legacy shots using their source cells, not another occurrence in the picture column', async () => {
  const a = storyShot('a', { number: 'A', source: '雨。', action: '雨。' })
  const b = storyShot('b', { number: 'B', source: '雨。', action: '灯亮。' })
  const script = '镜号\t画面\t原文\nA\t雨。\t雨。\nC\t门口。\t门开。\nB\t灯亮。\t雨。'
  const { page, split, saved } = manuscript(script, [a, b])
  await page.click('镜头 B：灯亮。')
  expect(page.caret()).toBe(script.lastIndexOf('雨。'))
  await split()
  expect(saved().shots).toEqual([a, expect.objectContaining({ number: 'C', source: '门开。' }), b])
})

it('respects each exact anchor when two tables restart at the same number with the same source', async () => {
  const table = (place: string) => `镜号\t画面\t原文\n1\t${place}\t雨。`
  const script = `${table('北岸')}\n\n${table('南岸')}`
  const { page, store, split } = manuscript(script)
  await split()
  await page.settle(() => goTo(store, { workspace: 'script' }))
  await page.click('镜头 1：北岸')
  expect(page.caret()).toBe(script.indexOf('雨。'))
  await page.click('镜头 1：南岸')
  expect(page.caret()).toBe(script.lastIndexOf('雨。'))
  await page.type('剧本', `${script}\n\n${table('西岸')}`)
  expect(page.text()).toContain('1 段还没有镜头')
  await page.click('定位')
  expect(page.caret()).toBe(`${script}\n\n${table('西岸')}`.lastIndexOf('雨。'))
})

it('matches unanchored shots to whole paragraphs before shorter occurrences inside another one', async () => {
  const lines = ['暴雨。', '雨。', '雨。']
  const script = lines.join('\n')
  const shots = lines.map((source, index) => storyShot(`s${index}`, { source, action: source, number: String(index + 1) }))
  const { page } = manuscript(script, shots)
  await page.click('镜头 2：雨。')
  expect(page.caret()).toBe(script.indexOf('\n') + 1)
  await page.click('镜头 3：雨。')
  expect(page.caret()).toBe(script.lastIndexOf('雨。'))
  expect(page.said()).not.toContain('定位')
  expect(page.tagged('button').find((b) => b['aria-label'] === '拆成分镜')?.disabled).toBe('')
})

it('keeps existing numbers unambiguous when the missing passage comes before shot one', async () => {
  const one = storyShot('one', { number: '1', source: '渡轮。' })
  const two = storyShot('two', { number: '2', source: '海鸥。' })
  const { saved, split } = manuscript('天亮了。\n渡轮。\n海鸥。\n天黑了。', [one, two])
  await split()
  const { shots } = saved()
  expect(shots).toEqual([expect.objectContaining({ source: '天亮了。' }), one, two, expect.objectContaining({ source: '天黑了。' })])
  expect(new Set(shots.map(shotDisplayNumber)).size).toBe(shots.length)
})

it('cycles through only uncovered paragraphs and fills them in place as one undo without replacing edited shots', async () => {
  const script = '场景：码头\n海风。\n夜色。\n  夜色。\n\n雾散开。\n汽笛。'
  const first = storyShot('a', { number: 'A', source: '海风。\n夜色。', action: '保留改写', duration: '3s' })
  const last = storyShot('z', { number: 'Z', source: '汽笛', action: '拉远' })
  const { page, bus, saved, split, store } = manuscript(script, [first, last])
  expect(page.text()).toContain('2 段还没有镜头')
  for (const start of [script.lastIndexOf('夜'), script.indexOf('雾'), script.lastIndexOf('夜')]) {
    await page.click('定位')
    expect(page.caret()).toBe(start)
  }
  await split()
  expect(store.state.workspace).toBe('board')
  expect(saved().shots).toEqual([
    first,
    expect.objectContaining({ source: '夜色。', scene: '码头', id: store.state.focusShot }),
    expect.objectContaining({ source: '雾散开。', scene: '码头' }),
    last,
  ])
  expect(page.said()).not.toContain('定位')
  expect(page.tagged('button').find((b) => b['aria-label'] === '拆成分镜')?.disabled).toBe('')
  await page.settle(() => void bus.undo({ actor: 'user' }))
  expect(saved()).toEqual({ title: '', script, shots: [first, last] })
})

it('lets a viewer visit an unbound shot and read history without offering script changes', async () => {
  const { page, store } = manuscript('渡轮离开。', [storyShot('loose', { action: '空镜' })], false)
  await page.click('镜头 1：空镜')
  expect([store.state.focusShot, store.state.scriptSelection]).toEqual(['loose', null])
  expect(page.text()).toContain('没有对应原文')
  expect(page.said()).toContain('版本与建议')
  await page.click('剧本更多')
  for (const label of ['拆成分镜', '重新拆分全部', '导入分镜', '添加到分镜']) expect(page.said()).not.toContain(label)
})
