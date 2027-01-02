import type { AgentProvider, CutTarget } from '@picreation/kernel/shared/agent'
import type { BackendInfo } from '@picreation/kernel/shared/api'
import { refOf } from '@picreation/kernel/shared/creationMedia'
import { emptyEpisode, filmEdit, filmPlace, readFilm } from '@picreation/kernel/shared/film'
import { addFindings } from '@picreation/kernel/shared/filmReview'
import type { Finding } from '@picreation/kernel/shared/finish'
import { followCut, storedCut } from '@picreation/kernel/shared/followCut'
import { defaultPreferences } from '@picreation/kernel/shared/prefs'
import type { ProductionResult } from '@picreation/kernel/shared/production'
import { emptyShot } from '@picreation/kernel/shared/shotTable'
import { emptyCut, type Cut } from '@picreation/kernel/shared/timeline'
import type { ViewCommand } from '@picreation/kernel/shared/view'
import { act, type ReactNode } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { download, redo, rename, undo } from '../actions'
import { targetOf } from '../activity/Lines'
import { showCutStep, useAgentFollow } from '../agent/follow'
import { usePageHints } from '../agent/pageHints'
import { api, client } from '../bridge'
import { mount } from '../fakeDom'
import { openProject, setParams } from '../fakeProject'
import { goTo } from '../pages'
import { drafterOf, type State } from '../store'
import { toast } from '../toast'
import { makePicture } from './assemble'
import { changeFilm, finishPicture, saveFilm } from './fakeFilm'
import { FilmWorkspace } from './FilmWorkspace'

const resetWindow = vi.hoisted(() => {
  const reset = () => vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  reset()
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  return reset
})
vi.mock('../chrome/Flyout', () => ({ Flyout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock(import('../toast'), async (original) => ({ ...(await original()), toast: vi.fn(() => 1) }))
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))
vi.mock(import('../actions'), async (original) => ({ ...(await original()), download: vi.fn() }))
// Unmounting in fakeDom's afterEach cancels pending previews. Keep the RPC spies until that finishes.
beforeEach(() => () => vi.restoreAllMocks())

const original: Cut = {
  ...emptyCut('live', '初剪'),
  clips: ['栈桥', '渔船'].map((name, i) => ({
    ...makePicture(24, { name, asset: `${String(i).repeat(64)}.png`, kind: 'image' }),
    id: `clip-${i}`,
    shotId: `shot-${i}`,
    frames: 24,
  })),
  captions: [{ id: 'line', text: '灯火渐远。', start: 0, frames: 16 }],
  cast: [{ speaker: '旁白', model: 'reader', voice: 'auto' }],
}
const issue: Finding = { text: '字幕越界', code: 'caption', item: 'line', frame: 4 }
const changed: ProductionResult = {
  cut: { ...original, captions: [{ ...original.captions[0]!, style: { y: 70 } }] },
  notices: ['调整了字幕高度'],
  points: [{ frame: 11, label: '回望' }],
}
const backend: BackendInfo = {
  runsOn: {},
  backends: [
    {
      id: 'local',
      name: '本机',
      plugin: 'voice',
      ready: true,
      offers: { controls: [], loras: [], vaes: [], samplers: [], schedulers: [] },
    },
  ],
  models: [{ id: 'reader', name: '朗读', tiers: [], backend: 'local', capabilities: ['text-to-speech'] }],
}
const provider: AgentProvider = {
  id: 'sea',
  name: '海风',
  models: ['a', 'b'],
  latest: 'a',
  loggedIn: 'api_key',
  auth: ['api_key'],
  billing: 'metered',
}

async function open(findings: Finding[] = [], cut = original, others: Cut[] = []) {
  // Each project writer listens for composition events for the lifetime of its page.
  resetWindow()
  const episode = { ...emptyEpisode('ep', '第一集'), cuts: [cut, ...others].map(storedCut), activeCut: cut.id }
  episode.story.shots = cut.clips.map(({ shotId, name }, index) => ({
    ...emptyShot(String(index + 1)),
    id: shotId!,
    action: name,
    imageIds: [],
  }))
  const { film } = readFilm({})
  const { put } = filmEdit(film, { ...film, episodes: [addFindings(episode, cut, findings, () => 'review', 1)] }, {}, 1)
  const nodes = Object.fromEntries(put.map(({ id, params }) => [id, { id, params, type: filmPlace(id)!.type, position: { x: 0, y: 0 } }]))
  const project = openProject(
    [saveFilm, finishPicture, setParams],
    { nodes, edges: {} },
    {
      project: { name: '航线', dir: '/projects/sea' },
      principal: { id: 'alice', name: '小林', scopes: ['view', 'own', 'edit', 'run'] },
      backend,
      preferences: defaultPreferences('1'),
    },
  )
  const { store } = project
  store.set({ workspace: 'edit', history: {}, agent: { providers: [provider], running: [], receipts: [] }, agentDraft: '私人草稿' })
  vi.spyOn(api, 'filmCache').mockResolvedValue({ bytes: 0, limit: 1024 ** 3, proxies: [], renders: [] })
  const produce = vi.spyOn(api, 'produceFilm').mockResolvedValue(changed)
  const cancel = vi.spyOn(api, 'cancelFilm').mockResolvedValue(undefined)
  const plan = vi
    .spyOn(api, 'productionPlan')
    .mockResolvedValue({ steps: ['检查安全区', '移动字幕'], warnings: ['复查冲突'], approval: 'approval' })
  const page = mount(<FilmWorkspace store={store} />)
  await page.click('AI 工具')
  const current = () => readFilm(store.state.doc.nodes).film.episodes[0]!
  const playhead = () => page.tagged('div').find((d) => d['aria-label'] === '播放头')?.['aria-valuenow']
  return { ...project, plan, produce, cancel, page, current, playhead }
}

it('keeps the studio open on selection, auditions independently and writes the exact preview once after navigating evidence', async () => {
  const { page, current, produce, saves, playhead, store } = await open()
  await page.click('渔船，24 帧')
  expect(store.state.focusClip).toBe('clip-1')
  await page.click('预览导演剪辑')
  await page.type('预览播放头', '3')
  expect(playhead()).toBe(24)
  await page.click('定位 00:00:00:11 回望')
  expect(playhead()).toBe(11)
  expect(saves).not.toHaveBeenCalled()
  await page.click('应用到当前剪辑')
  expect(current().cuts).toEqual([storedCut(changed.cut!)])
  expect(produce).toHaveBeenCalledOnce()
  expect(saves).toHaveBeenCalledOnce()
})

const elsewhere = `${'e'.repeat(64)}.png`
/** The cut with its second clip playing whatever its shot shows. */
const following: Cut = {
  ...original,
  clips: original.clips.map(({ source, ...clip }, i) => (i ? { ...clip, follows: true } : { ...clip, source: source! })),
}

it('keeps what a tool made while a picture that the cut does not play finished, and saves it over the newer project', async () => {
  const { page, others, produce, current } = await open()
  const pending = Promise.withResolvers<ProductionResult>()
  produce.mockReturnValueOnce(pending.promise)
  await page.click('预览导演剪辑')
  others('picture.finish', { asset: elsewhere })
  await page.settle(() => pending.resolve(changed))
  others('picture.finish', { asset: `${'d'.repeat(64)}.png` })
  await page.click('应用到当前剪辑')
  expect(current().cuts).toEqual([storedCut(changed.cut!)])
})

it('lays what a tool made on the pictures that a batch fills its shots with, at work and as the preview waits', async () => {
  const empty: Cut = { ...original, clips: original.clips.map(({ source: _, ...clip }) => ({ ...clip, follows: true })) }
  const { page, others, produce, store, current } = await open([], empty)
  const pending = Promise.withResolvers<ProductionResult>()
  produce.mockReturnValueOnce(pending.promise)
  await page.click('预览导演剪辑')
  const made = [elsewhere, `${'d'.repeat(64)}.png`]
  others('picture.finish', { asset: made[0], shotId: 'shot-0' })
  // It hands back whole clips, with what they showed when it began.
  await page.settle(() => pending.resolve({ ...changed, cut: { ...empty, clips: empty.clips.toReversed() } }))
  others('picture.finish', { asset: made[1], shotId: 'shot-1' })
  await page.settle()
  expect(page.text()).not.toContain('的画面已更新')
  await page.click('应用到当前剪辑')
  const [cut] = current().cuts
  expect(cut!.clips.map(({ id }) => id)).toEqual(['clip-1', 'clip-0'])
  const shown = followCut(store.state.doc, current(), cut!, backend).clips
  expect(shown.map(({ source }) => source?.asset)).toEqual(made.toReversed())
})

it('applies a preview over another version chosen for a shot since, which stays chosen', async () => {
  const { page, others, nodes, produce, current, store } = await open([], following)
  produce.mockResolvedValue({ ...changed, cut: { ...following, captions: [] } })
  others('picture.finish', { asset: elsewhere, shotId: 'shot-1' })
  await page.click('预览导演剪辑')
  const { film } = readFilm(nodes())
  const shots = [{ id: 'shot-1', references: [], card: 'card-shot-1' }]
  others('film.save', filmEdit(film, { ...film, episodes: [{ ...film.episodes[0]!, shots }] }, nodes(), 1))
  await page.click('应用到当前剪辑')
  expect(current()).toMatchObject({ shots, cuts: [{ captions: [] }] })
  expect(followCut(store.state.doc, current(), current().cuts[0]!, backend).clips[1]!.source?.asset).toBe(elsewhere)
})

it('keeps what 小派 was paid to see of a shot that shows another picture since, and names the shot', async () => {
  const { page, others, produce } = await open([], following)
  const words = { emotion: '平静', lens: '平视', framing: '居中', reason: '海面平静' }
  const scores = { energy: 20, acting: 60, continuity: 60, plot: 60 }
  const seen = { item: 'clip-1', frame: 24, ref: refOf(`${'d'.repeat(64)}.png`) }
  const fact = { ...words, ...scores, ...seen, beat: 'setup', role: 'action', size: 'wide' } as const
  vi.spyOn(api, 'agentDirection').mockResolvedValue({ evidence: [fact], notices: ['画面连贯'], findings: [issue], points: [] })
  others('picture.finish', { asset: `${'d'.repeat(64)}.png`, shotId: 'shot-1' })
  await page.settle()
  await page.click('小派看画面 · 联网')
  await page.click('确认发送画面')
  expect(page.text()).not.toContain('的画面已更新')
  others('picture.finish', { asset: elsewhere, shotId: 'shot-1' })
  await page.settle()
  expect(page.text()).toContain('画面连贯')
  expect(page.text()).toContain('镜头 2 的画面已更新')
  await page.click('返回')
  expect(page.text()).toMatch(/将参考 1 条画面观测.*镜头 2 的画面已更新/s)
  await page.click('预览导演剪辑')
  // It says of the new picture what was seen in the old.
  expect(produce.mock.lastCall![0].operation).toMatchObject({ evidence: [{ ...fact, ref: refOf(elsewhere) }] })
})

it('says of nothing that 小派 saw to be new where the picture came before the kernel read the project', async () => {
  const { page, others, store, current } = await open([], following)
  const read = Promise.withResolvers<void>()
  const direction = vi.spyOn(api, 'agentDirection').mockImplementation(async () => {
    await read.promise
    const cut = structuredClone(followCut(store.state.doc, current(), current().cuts[0]!, backend))
    const [words, scores] = [
      { emotion: '平静', lens: '平视', framing: '居中', reason: '海面平静' },
      { energy: 20, acting: 60, continuity: 60, plot: 60 },
    ]
    const fact = {
      ...words,
      ...scores,
      item: 'clip-1',
      frame: 24,
      ref: refOf(elsewhere),
      beat: 'setup',
      role: 'action',
      size: 'wide',
    } as const
    return { evidence: [fact], notices: ['画面连贯'], findings: [issue], points: [], workedOn: { rev: store.state.rev, cut } }
  })
  others('picture.finish', { asset: `${'d'.repeat(64)}.png`, shotId: 'shot-1' })
  await page.settle()
  await page.click('小派看画面 · 联网')
  await page.click('确认发送画面')
  expect(direction).toHaveBeenCalledOnce()
  others('picture.finish', { asset: elsewhere, shotId: 'shot-1' })
  await page.settle(read.resolve)
  expect(page.text()).toContain('画面连贯')
  expect(page.text()).not.toContain('的画面已更新')
  await page.click('返回')
  expect(page.text()).toContain('将参考 1 条画面观测')
  expect(page.text()).not.toContain('的画面已更新')
})

it('refuses a trim once the shot shows a video that lasts another time, and says so', async () => {
  const { page, others, produce, saves } = await open([], following)
  const take = (digit: string, duration: number) =>
    others('picture.finish', { asset: `${digit.repeat(64)}.mp4`, shotId: 'shot-1', duration })
  take('c', 5)
  await page.settle()
  produce.mockResolvedValue({ ...changed, cut: { ...following, clips: following.clips.map((clip) => ({ ...clip, inFrame: 6 })) } })
  await page.click('预览导演剪辑')
  take('d', 5)
  await page.settle()
  expect(page.text()).not.toContain('时长不同')
  take('e', 9)
  await page.settle()
  expect(page.text()).toContain('镜头 2 的新画面时长不同')
  await page.click('应用到当前剪辑')
  expect(saves).not.toHaveBeenCalled()
})

const videoOf = (digit: string, duration = 5) => ({ asset: `${digit.repeat(64)}.mp4`, duration })
/** `cut` as a tool hands it back once it split its second clip: the part it added does not follow the shot. */
function split(cut: Cut): Cut {
  const [first, { follows: _, ...second }] = cut.clips as [Cut['clips'][0], Cut['clips'][0]]
  return { ...cut, clips: [first, { ...second, follows: true, frames: 12 }, { ...second, id: 'half', inFrame: 12, frames: 12 }] }
}

it('never puts an older picture back, whatever lands while the preview is open, nor on undoing it', async () => {
  const { page, others, undoTheirs, produce, current, store } = await open([], following)
  const land = async (digit: string) => {
    others('picture.finish', { ...videoOf(digit), shotId: 'shot-1' })
    await page.settle()
  }
  const played = () => followCut(store.state.doc, current(), current().cuts[0]!, backend).clips.map(({ id, source }) => [id, source?.asset])
  await land('c')
  const before = followCut(store.state.doc, current(), current().cuts[0]!, backend)
  produce.mockResolvedValue({ ...changed, cut: { ...split(before), captions: changed.cut!.captions } })
  await page.click('预览导演剪辑')
  await land('d')
  await land('e')
  await page.click('应用到当前剪辑')
  const first = ['clip-0', original.clips[0]!.source!.asset]
  expect(played()).toEqual([first, ['clip-1', videoOf('e').asset], ['half', videoOf('e').asset]])
  undoTheirs('user')
  await page.settle()
  expect(played()).toEqual([first, ['clip-1', videoOf('e').asset]])
})

it('gives up what it made of a picture once the shot shows another, not of one that another shot shows', async () => {
  const { page, others, produce, saves } = await open([], following)
  const land = async (shot: number, digit: string) => {
    others('picture.finish', { ...videoOf(digit), shotId: `shot-${shot}` })
    await page.settle()
  }
  await land(1, 'c')
  const { follows: _, ...own } = following.clips[1]!
  const cut = { ...following, clips: [following.clips[0]!, { ...own, source: { ...videoOf('e'), kind: 'video' as const, name: '稳定' } }] }
  produce.mockResolvedValue({ ...changed, cut, derived: [{ asset: videoOf('e').asset, from: [videoOf('c').asset] }] })
  await page.click('预览导演剪辑')
  await land(0, 'f')
  expect(page.text()).not.toContain('请重新运行')
  await land(1, 'd')
  expect(page.text()).toContain('镜头 2 的画面已更新，请重新运行')
  await page.click('应用到当前剪辑')
  expect(saves).not.toHaveBeenCalled()
})

it.each([
  ['takes', 'while other edits are being saved', 'save', ''],
  ['gives up, once there is yet another,', 'while other edits are being saved', 'save', 'f'],
  ['takes', 'before the kernel reads the project', 'read', ''],
  ['gives up, once there is yet another,', 'before the kernel reads the project', 'read', 'f'],
])('%s what the kernel made of a picture that came %s', async (_, _when, window, later) => {
  const { page, others, produce, current, store, saves } = await open([], following)
  const land = (digit: string) => others('picture.finish', { ...videoOf(digit), shotId: 'shot-1' })
  land('c')
  others('picture.finish', { asset: elsewhere })
  await page.settle()
  const readProject = Promise.withResolvers<void>()
  produce.mockImplementation(async () => {
    await readProject.promise
    const read = structuredClone(followCut(store.state.doc, current(), current().cuts[0]!, backend))
    const { follows: _, ...own } = read.clips[1]!
    const made = { ...own, source: { ...videoOf('e'), kind: 'video' as const, name: '稳定' } }
    return {
      ...changed,
      cut: { ...read, clips: [read.clips[0]!, made] },
      derived: [{ asset: videoOf('e').asset, from: [videoOf('d').asset] }],
      workedOn: { rev: store.state.rev, cut: read },
    }
  })
  const { promise, resolve } = Promise.withResolvers<void>()
  const save = saves.getMockImplementation()!
  saves.mockImplementationOnce((request) => promise.then(() => save(request)))
  await page.settle(() => rename(store, `card-${elsewhere}`, '封面'))
  await page.click('预览导演剪辑')
  if (window === 'save') land('d')
  await page.settle(resolve)
  expect(produce).toHaveBeenCalledOnce()
  if (window === 'read') land('d')
  await page.settle(readProject.resolve)
  expect(page.text()).toContain('应用到当前剪辑')
  expect(page.text()).not.toMatch(/的画面已更新|应用后会替换新画面/)
  if (later) land(later)
  await page.settle()
  expect(page.text().includes('镜头 2 的画面已更新，请重新运行')).toBe(!!later)
  await page.click('应用到当前剪辑')
  expect(current().cuts[0]!.clips[1]!.source?.asset).toBe(later ? undefined : videoOf('e').asset)
})

it('leaves a clip whose shot was joined to another as it is stored, for the shot to be parted again', async () => {
  const { page, others, nodes, produce, current, store } = await open([], following)
  others('picture.finish', { ...videoOf('c'), shotId: 'shot-1' })
  const { film } = readFilm(nodes())
  const [episode] = film.episodes
  const joined = {
    ...episode!,
    story: { ...episode!.story, shots: episode!.story.shots.slice(0, 1) },
    shots: [{ id: 'shot-0', references: [], joined: [{ shot: 'shot-1', card: 'card-shot-1' }] }],
  }
  others('film.save', filmEdit(film, { ...film, episodes: [joined] }, nodes(), 1))
  await page.settle()
  const { clips } = current().cuts[0]!
  const read = structuredClone(followCut(store.state.doc, current(), current().cuts[0]!, backend))
  expect(read.clips.map(({ shotId }) => shotId)).toEqual(['shot-0', 'shot-0'])
  produce.mockResolvedValue({
    ...changed,
    cut: { ...structuredClone(read), captions: changed.cut!.captions },
    workedOn: { rev: store.state.rev, cut: read },
  })
  await page.click('预览导演剪辑')
  await page.click('应用到当前剪辑')
  expect(current().cuts[0]!.captions).toMatchObject([{ style: { y: 70 } }])
  expect(current().cuts[0]!.clips).toEqual(clips)
})

it.each([
  ['', {}, '剪辑或项目已改动，结果未应用'],
  [' and that somebody paid for', { basedOn: 1 }, '已生成的候选保留在画布上，可直接选用'],
])('gives up what was made of a cut that differs in more than its pictures%s', async (_, paid, said) => {
  const { page, produce, store } = await open()
  const read = { ...original, clips: original.clips.slice(1) }
  produce.mockResolvedValue({ ...changed, ...paid, workedOn: { rev: store.state.rev, cut: read } })
  await page.click('预览导演剪辑')
  expect(page.text()).toContain(said)
  expect(page.text()).not.toContain('应用到当前剪辑')
})

it('keeps a candidate that was paid for, and says first that it takes the place of a picture that came since', async () => {
  const { page, others, produce, current } = await open([], following)
  const { follows: _, ...own } = following.clips[1]!
  const cut = { ...following, clips: [following.clips[0]!, { ...own, source: { ...videoOf('e'), kind: 'video' as const, name: '候选' } }] }
  produce.mockResolvedValue({ ...changed, cut })
  await page.click('预览导演剪辑')
  expect(page.text()).not.toContain('应用后会替换新画面')
  others('picture.finish', { ...videoOf('d'), shotId: 'shot-1' })
  await page.settle()
  expect(page.text()).toContain('按镜头 2 之前的画面制作，应用后会替换新画面')
  await page.click('应用到当前剪辑')
  expect(current().cuts[0]!.clips[1]!.source?.asset).toBe(videoOf('e').asset)
})

it('asks again where a picture that a candidate would replace comes while other edits are being saved', async () => {
  const { page, others, produce, current, store, saves } = await open([], following)
  others('picture.finish', { asset: elsewhere })
  await page.settle()
  const { follows: _, ...own } = following.clips[1]!
  const cut = { ...following, clips: [following.clips[0]!, { ...own, source: { ...videoOf('e'), kind: 'video' as const, name: '候选' } }] }
  produce.mockResolvedValue({ ...changed, cut })
  await page.click('预览导演剪辑')
  const { promise, resolve } = Promise.withResolvers<void>()
  const save = saves.getMockImplementation()!
  saves.mockImplementationOnce((request) => promise.then(() => save(request)))
  await page.settle(() => rename(store, `card-${elsewhere}`, '封面'))
  await page.click('应用到当前剪辑')
  others('picture.finish', { ...videoOf('d'), shotId: 'shot-1' })
  await page.settle(resolve)
  expect(page.text()).toContain('按镜头 2 之前的画面制作，应用后会替换新画面')
  expect(current().cuts[0]!.clips[1]!.source).toBeUndefined()
  await page.click('应用到当前剪辑')
  expect(current().cuts[0]!.clips[1]!.source?.asset).toBe(videoOf('e').asset)
})

it('makes a new version of the pictures there are once it is agreed to', async () => {
  const { page, others, produce, current, store } = await open([], following)
  others('picture.finish', { ...videoOf('c'), shotId: 'shot-1' })
  await page.settle()
  const before = followCut(store.state.doc, current(), current().cuts[0]!, backend)
  produce.mockResolvedValue({ versions: [{ ...split(before), id: 'other', name: '悬疑版' }], points: [], notices: [] })
  await page.fire('change', '导演方案应用方式', {}, { value: 'new' })
  await page.click('预览对照版本')
  others('picture.finish', { ...videoOf('d'), shotId: 'shot-1' })
  await page.settle()
  await page.click('新建版本')
  const { clips } = followCut(store.state.doc, current(), current().cuts[1]!, backend)
  expect(clips.slice(1).map(({ source }) => source?.asset)).toEqual([videoOf('d').asset, videoOf('d').asset])
})

it.each([
  ['takes', 5],
  ['refuses', 9],
] as const)('%s a picture of %s s that lands in a version of another episode, which the preview changes', async (does, duration) => {
  const { page, others, nodes, produce, saves, store } = await open()
  const { film } = readFilm(nodes())
  const second = following.clips[1]!
  const next = {
    ...emptyEpisode('two', '第二集'),
    cuts: [storedCut({ ...following, id: 'next', clips: [{ ...second, shotId: 'shot-9' }], captions: [] })],
    activeCut: 'next',
  }
  next.story.shots = [{ ...emptyShot('1'), id: 'shot-9', action: '灯塔', imageIds: [] }]
  others('film.save', filmEdit(film, { ...film, episodes: [...film.episodes, next] }, nodes(), 1))
  others('picture.finish', { ...videoOf('c'), shotId: 'shot-9' })
  await page.settle()
  const there = () => {
    const episode = readFilm(store.state.doc.nodes).film.episodes[1]!
    return followCut(store.state.doc, episode, episode.cuts[0]!, backend)
  }
  const { follows: _, ...clip } = there().clips[0]!
  const cut = { ...there(), clips: [{ ...clip, inFrame: 6, volume: 0.5 }] }
  produce.mockResolvedValue({ points: [], notices: [], otherCuts: [{ episodeId: 'two', cut }] })
  await page.click('预览导演剪辑')
  others('picture.finish', { ...videoOf('e'), shotId: 'shot-9' })
  await page.settle()
  others('picture.finish', { ...videoOf('d', duration), shotId: 'shot-9' })
  await page.settle()
  expect(page.text().includes('镜头 1 的新画面时长不同')).toBe(does === 'refuses')
  saves.mockClear()
  await page.click('更新 1 个目标剪辑')
  expect(saves).toHaveBeenCalledTimes(does === 'takes' ? 1 : 0)
  expect(there().clips[0]!.source?.asset).toBe(videoOf('d').asset)
})

it.each([
  ['a picture came to it before the kernel read it', true],
  ['one of its shots was joined to another', false],
])('changes the captions of another episode over its locked pictures, where %s', async (_, lands) => {
  const { page, others, nodes, produce, store } = await open()
  const { film } = readFilm(nodes())
  const clips = following.clips.slice(1).flatMap((clip) => ['shot-9', 'shot-8'].map((shotId) => ({ ...clip, id: `of-${shotId}`, shotId })))
  const next = {
    ...emptyEpisode('two', '第二集'),
    cuts: [storedCut({ ...following, id: 'next', clips, captions: [], locked: ['picture'] })],
    activeCut: 'next',
    shots: [{ id: 'shot-9', references: [], joined: [{ shot: 'shot-8', card: 'card-shot-8' }] }],
  }
  next.story.shots = [{ ...emptyShot('1'), id: 'shot-9', action: '灯塔', imageIds: [] }]
  others('film.save', filmEdit(film, { ...film, episodes: [...film.episodes, next] }, nodes(), 1))
  others('picture.finish', { ...videoOf('c'), shotId: 'shot-8' })
  await page.settle()
  const there = () => readFilm(store.state.doc.nodes).film.episodes[1]!
  const stored = there().cuts[0]!.clips
  const readProject = Promise.withResolvers<void>()
  produce.mockImplementation(async () => {
    await readProject.promise
    const { doc, rev } = store.state
    const [open, read] = readFilm(doc.nodes).film.episodes.map((episode) =>
      structuredClone(followCut(doc, episode, episode.cuts[0]!, backend)),
    )
    const cut = { ...structuredClone(read!), captions: original.captions }
    const workedOn = { rev, cut: open!, others: [{ episodeId: 'two', cut: read! }] }
    return { points: [], notices: [], otherCuts: [{ episodeId: 'two', cut }], workedOn }
  })
  await page.click('预览导演剪辑')
  expect(produce).toHaveBeenCalledOnce()
  if (lands) others('picture.finish', { ...videoOf('d'), shotId: 'shot-9' })
  await page.settle(readProject.resolve)
  expect(page.text()).not.toContain('已锁定')
  await page.click('更新 1 个目标剪辑')
  await page.settle()
  expect(there().cuts[0]!.captions).toHaveLength(1)
  expect(there().cuts[0]!.clips).toEqual(stored)
})

const proposal: Cut = {
  ...original,
  clips: [original.clips[0]!, { ...original.clips[1]!, fit: 'contain' }],
  captions: [{ ...original.captions[0]!, frames: 60 }],
}

it('auditions just the kept groups, locates the shot without losing the selection and saves only those changes once', async () => {
  const { page, current, produce, saves, playhead, store } = await open()
  produce.mockResolvedValue({ ...changed, cut: proposal, points: [{ frame: 24, item: 'clip-1', label: '保留完整船身' }] })
  await page.click('栈桥，24 帧')
  await page.click('预览导演剪辑')
  const duration = () => Number(page.tagged('input').find((input) => input['aria-label'] === '预览播放头')?.max)
  expect(duration()).toBe(60)
  await page.click(page.said().find((name) => name.startsWith('定位原版 00:00:01:00') && name.includes('渔船'))!)
  expect(duration()).toBe(48)
  await page.click(page.said().find((name) => name.startsWith('定位预览 00:00:01:00') && name.includes('渔船'))!)
  expect(duration()).toBe(60)
  expect(playhead()).toBe(24)
  expect(store.state.focusClip).toBe('clip-0')
  await page.click('全部跳过')
  expect(duration()).toBe(48)
  expect(page.said()).not.toContain('应用到当前剪辑')
  const keep = page.tagged('input').find((input) => input['aria-label']?.startsWith('保留第') && input['aria-label'].includes('渔船'))!
  await page.fire('click', keep['aria-label']!, {}, { type: 'checkbox', checked: true })
  expect(page.text()).toContain('保留 1 / 2 组')
  expect(duration()).toBe(48)
  expect(saves).not.toHaveBeenCalled()
  await page.click('应用所选 1 组')
  expect(current().cuts).toEqual([storedCut({ ...original, clips: proposal.clips })])
  expect(produce).toHaveBeenCalledOnce()
  expect(saves).toHaveBeenCalledOnce()
})

it('updates the preview timecode and seek point when an earlier extension is skipped', async () => {
  const cut = { ...original, clips: original.clips.map((clip) => ({ ...clip, frames: 120 })) }
  const { page, produce, playhead } = await open([], cut)
  produce.mockResolvedValue({
    cut: {
      ...cut,
      clips: [
        { ...cut.clips[0]!, frames: 240 },
        { ...cut.clips[1]!, volume: 0.5 },
      ],
    },
    notices: [],
    points: [],
  })
  await page.click('预览导演剪辑')
  await page.click('定位预览 00:00:10:00 渔船')
  expect(page.valueOf('预览播放头')).toBe('240')
  expect(playhead()).toBe(120)
  const extension = page.tagged('input').find((input) => input['aria-label']?.startsWith('保留第') && input['aria-label'].includes('栈桥'))!
  await page.fire('click', extension['aria-label']!, {}, { type: 'checkbox', checked: false })
  expect(page.text()).toContain('保留 1 / 2 组')
  expect(page.said()).toContain('定位预览 00:00:05:00 渔船')
  await page.click('定位预览 00:00:05:00 渔船')
  expect(page.valueOf('预览播放头')).toBe('120')
  expect(playhead()).toBe(120)
})

it('reviews reordered shots together and seeks each timeline at the matching shot', async () => {
  const { page, produce, playhead, saves } = await open()
  const cut: Cut = {
    ...original,
    clips: original.clips.toReversed(),
    captions: [{ ...original.captions[0]!, start: ['clip-0', 0] }],
  }
  produce.mockResolvedValue({ cut, notices: [], points: [] })
  await page.click('预览导演剪辑')
  expect(page.text()).toContain('保留 1 / 1 组')
  expect(page.text()).toContain('一起处理')
  await page.click(page.said().find((name) => name.startsWith('定位预览 00:00:00:00') && name.includes('渔船'))!)
  expect(playhead()).toBe(24)
  expect(page.valueOf('预览播放头')).toBe('0')
  await page.click('返回')
  expect(saves).not.toHaveBeenCalled()
})

it('applies the kept part of a proposal with another clip selected since', async () => {
  const { page, produce, current } = await open()
  produce.mockResolvedValue({ ...changed, cut: proposal })
  await page.click('预览导演剪辑')
  const first = page.tagged('input').find((input) => input['aria-label']?.startsWith('保留第'))!
  await page.fire('click', first['aria-label']!, {}, { type: 'checkbox', checked: false })
  await page.click('渔船，24 帧')
  await page.click('应用所选 1 组')
  expect(page.text()).toContain('已应用 1 组')
  expect(current().cuts).not.toEqual([storedCut(original)])
})

it('keeps a repair, its review status and derived material in a single edit', async () => {
  const { page, current, produce, store, saves } = await open([issue])
  const source = { ...original.clips[0]!.source!, name: '修复图', asset: `${'2'.repeat(64)}.png` }
  produce.mockResolvedValue({ ...changed, cut: proposal, resolved: [current().reviews[0]!.id], materials: [source] })
  for (const button of ['修整', '审片', '全选待修复', '查看修复计划', '确认并执行修复']) await page.click(button)
  expect(page.text()).toMatch(/审片问题.*候选素材.*一起应用/)
  expect(page.tagged('input').some((input) => input['aria-label']?.startsWith('保留第'))).toBe(false)
  expect(current().reviews[0]!.status).toBe('open')
  expect(saves).not.toHaveBeenCalled()
  await page.click('应用到当前剪辑')
  expect(current().reviews[0]!.status).toBe('changed')
  expect(current().cuts).toEqual([storedCut(proposal)])
  expect(readFilm(store.state.doc.nodes).film.materials[0]?.source).toEqual(source)
  expect(saves).toHaveBeenCalledOnce()
})

it('cancels only the displayed job and ignores its late result while a different proposal is pending', async () => {
  const { page, produce, store, cancel, saves } = await open()
  const a = Promise.withResolvers<ProductionResult>(),
    b = Promise.withResolvers<ProductionResult>()
  produce.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise)
  await page.click('预览导演剪辑')
  const id = produce.mock.calls[0]![1]
  await page.settle(() =>
    store.set({ filmJob: { id, kind: 'production', cut: '初剪', state: 'running', progress: 42, by: { id: 'alice', name: '小林' } } }),
  )
  expect(page.tagged('span').find(({ role }) => role === 'progressbar')?.['aria-valuenow']).toBe(42)
  await page.click('停止')
  expect(cancel).toHaveBeenCalledExactlyOnceWith(id)
  await page.settle(() => store.set({ filmJob: null }))
  await page.click('预览导演剪辑')
  await page.settle(() => a.resolve(changed))
  expect(page.text()).not.toContain('调整了字幕高度')
  await page.settle(() => b.resolve(changed))
  expect(page.text()).toContain('调整了字幕高度')
  expect(cancel).toHaveBeenCalledOnce()
  expect(saves).not.toHaveBeenCalled()
})

it('goes on with a tool’s work and keeps its words while another is used, and says there when its preview waits', async () => {
  const { page, produce, cancel, saves } = await open()
  const pending = Promise.withResolvers<ProductionResult>()
  produce.mockReturnValueOnce(pending.promise)
  await page.type('记忆名称', '潮汐')
  await page.click('预览导演剪辑')
  await page.click('修整')
  await page.click('全片调整')
  expect(page.said()).toContain('停止')
  await page.settle(() => pending.resolve(changed))
  expect(cancel).not.toHaveBeenCalled()
  expect(page.text()).toContain('「导演」待确认')
  expect(page.said()).not.toContain('应用到当前剪辑')
  await page.click('查看')
  expect(page.said()).toContain('应用到当前剪辑')
  await page.click('返回')
  expect(page.valueOf('记忆名称')).toBe('潮汐')
  expect(saves).not.toHaveBeenCalled()
})

/** What the dot on the button of 「AI 工具」 is read out as. */
const dot = (page: Awaited<ReturnType<typeof open>>['page']) =>
  page.tagged('span').find((s) => s.class?.startsWith('ui-dot') && s.role === 'img')?.['aria-label']

it.each(['版本', '关闭AI 工具'])(
  'goes on with a tool’s work after %s, and the dot on its button says so and then that its preview waits',
  async (press) => {
    const { page, produce, cancel } = await open()
    const pending = Promise.withResolvers<ProductionResult>()
    produce.mockReturnValueOnce(pending.promise)
    await page.click('预览导演剪辑')
    await page.click(press)
    expect(dot(page)).toBe('处理中')
    await page.settle(() => pending.resolve(changed))
    expect(cancel).not.toHaveBeenCalled()
    expect(dot(page)).toBe('待确认')
    await page.click('AI 工具')
    expect(page.said()).toContain('应用到当前剪辑')
    expect(dot(page)).toBeUndefined()
  },
)

const other: Cut = { ...original, id: 'other', name: '快剪' }
const inOther: CutTarget = { episodeId: 'ep', cutId: 'other', frame: 0, rev: 0 }
const ways: [string, string, (at: Awaited<ReturnType<typeof open>>) => Promise<void>][] = [
  ['the version chosen above', '切换版本', ({ page }) => page.fire('change', '剪辑版本', {}, { value: 'other' })],
  ['a copy of the version', '切换版本', ({ page }) => page.click('另存版本')],
  [
    'the version chosen in 版本',
    '切换版本',
    async ({ page }) => {
      if (!page.said().includes('关闭版本')) await page.click('版本')
      await page.fire('change', '当前版本', {}, { value: 'other' })
    },
  ],
  ['a change listed in another version', '切换版本', ({ page, store }) => page.settle(() => showCutStep(store, inOther))],
  [
    'an entry of 活动 about another version',
    '切换版本',
    ({ page, store }) => {
      const show = targetOf({ kind: 'edit', targets: [{ id: 'cut/ep/other', name: '快剪' }] }, store.state.doc.nodes)
      return page.settle(() => {
        if (typeof show === 'function') show(store)
      })
    },
  ],
  ['another page', '离开此页', ({ page, store }) => page.settle(() => goTo(store, { workspace: 'board' }))],
]
it.each(ways)('asks before %s ends a tool’s work, which only the person agreeing stops', async (_, what, go) => {
  const at = await open([], original, [other])
  const { page, produce, cancel, store } = at
  produce.mockReturnValue(new Promise(() => undefined))
  await page.click('预览导演剪辑')
  const place = () => [store.state.workspace, store.state.opened.cuts['ep'], store.state.focusClip]
  const before = place()
  await go(at)
  expect(page.text()).toContain(`「导演」处理中，${what}会停止。`)
  await page.click('取消')
  expect(place()).toEqual(before)
  expect(cancel).not.toHaveBeenCalled()
  await go(at)
  await page.click(what)
  expect(cancel).toHaveBeenCalledOnce()
  expect(place()).not.toEqual(before)
})

it('comes back from a place to ask, where the question shows', async () => {
  const { page, produce, store } = await open()
  produce.mockReturnValue(new Promise(() => undefined))
  await page.click('预览导演剪辑')
  await page.settle(() => store.set({ place: { place: 'settings' } }))
  await page.settle(() => goTo(store, {}))
  expect(store.state).toMatchObject({ place: { place: 'canvas' }, workspace: 'edit' })
  expect(page.text()).toContain('「导演」处理中，离开此页会停止。')
})

/** Has the kernel take back the person's newest step, which gave the record `id` what it holds beside `was`. */
function takesBack({ store }: Awaited<ReturnType<typeof open>>, id: string, was: object) {
  return vi.spyOn(api, 'undo').mockImplementation(() => {
    const node = store.state.doc.nodes[id]!
    const changes = [{ table: 'nodes' as const, id, after: { ...node, params: { ...node.params, ...was } } }]
    store.update({ broadcast: { rev: 1, actor: 'user', command: 'undo', changes }, history: {} })
    return Promise.resolve({ ok: true, result: { label: '改名', rev: 1, kept: 0, nodes: [id] }, rev: 1 })
  })
}

it('asks before an undo that shows in another version, and undoes nothing where the person says no', async () => {
  const at = await open([], original, [other])
  const { page, store } = at
  store.set({ history: { undo: '改名', undoRev: 1, undoCuts: ['cut/ep/other'] } })
  const takeBack = takesBack(at, 'cut/ep/other', { name: '旧名' })
  await page.click('预览导演剪辑')
  await act(() => undo(store))
  expect(page.text()).toContain('「导演」待确认，切换版本会放弃。')
  await page.click('取消')
  expect([takeBack.mock.calls.length, store.state.opened.cuts]).toEqual([0, {}])
  await act(() => undo(store))
  await page.click('切换版本')
  await page.settle()
  expect([takeBack.mock.calls.length, store.state.opened.cuts]).toEqual([1, { ep: 'other' }])
  expect(page.said()).not.toContain('取消')
})

it('asks before an undo in the version a tool is at work on, and takes back no later step in its stead', async () => {
  const at = await open()
  const { page, store, produce } = at
  const history = { undo: '改名', undoRev: 1, undoCuts: ['cut/ep/live'] }
  store.set({ history })
  const takeBack = takesBack(at, 'cut/ep/live', { name: '旧名' })
  produce.mockReturnValue(new Promise(() => undefined))
  await page.click('预览导演剪辑')
  await act(() => undo(store))
  expect(page.text()).toContain('「导演」处理中，撤销会停止。')
  expect(takeBack).not.toHaveBeenCalled()
  store.set({ history: { ...history, undoRev: 2 } })
  await page.click('撤销')
  await page.settle()
  expect(takeBack).not.toHaveBeenCalled()
  expect(toast).toHaveBeenLastCalledWith('项目已改动，请再次撤销')
  await act(() => undo(store))
  expect(takeBack).toHaveBeenCalledOnce()
})

it.each(['undo', 'redo'] as const)(
  'asks before an %s that changes what the open cut plays, and not where only another plays it',
  async (way) => {
    const { page, store, produce } = await open([], original, [other])
    const back = vi.spyOn(api, way).mockResolvedValue({ ok: false, code: 'nothing_to_undo', message: '', rev: 0 })
    const takeBack = way === 'undo' ? undo : redo
    const over = (cut: string) => store.set({ history: { [way]: '改图', [`${way}Rev`]: 1, [`${way}Over`]: [cut] } })
    produce.mockReturnValue(new Promise(() => undefined))
    await page.click('预览导演剪辑')
    over('cut/ep/live')
    await act(() => takeBack(store))
    expect(page.text()).toContain(`「导演」处理中，${way === 'undo' ? '撤销' : '重做'}会停止。`)
    await page.click('取消')
    expect(back).not.toHaveBeenCalled()
    over('cut/ep/other')
    await act(() => takeBack(store))
    expect(back).toHaveBeenCalledOnce()
  },
)

it('stays for a tool’s work on an undo that shows on another page, and tells of the undo', async () => {
  const at = await open()
  const { page, store, produce } = at
  takesBack(at, 'story/ep', { script: '旧稿' })
  produce.mockReturnValue(new Promise(() => undefined))
  await page.click('预览导演剪辑')
  await act(() => undo(store))
  expect([store.state.workspace, page.said().includes('取消')]).toEqual(['edit', false])
  expect(toast).toHaveBeenLastCalledWith('已撤销「改名」')
})

it('is not left by the assistant’s own moves while a tool is at work, and asks nothing about them', async () => {
  const { page, produce, cancel, store } = await open([], original, [other])
  produce.mockReturnValue(new Promise(() => undefined))
  function Followed() {
    useAgentFollow(store)
    return <FilmWorkspace store={store} />
  }
  page.show(<Followed />)
  await page.click('AI 工具')
  await page.click('预览导演剪辑')
  const free = { currency: 'USD', amount: 0 }
  const step = { ...inOther, index: 1, label: '调整快剪', workspace: 'edit' as const, reason: '节奏偏慢' }
  const running = [{ client, turn: 't1', label: '调整快剪', status: '思考中', spent: [], step, model: { spent: free, cap: free } }]
  await page.settle(() => store.set({ agent: { ...store.state.agent!, running } }))
  expect(store.state).toMatchObject({ workspace: 'edit', opened: { cuts: {} }, agentManual: 't1' })
  expect(page.said()).not.toContain('取消')
  expect(cancel).not.toHaveBeenCalled()
})

it('offers what a followed agent wants to show elsewhere while a tool is at work, in place of going there', async () => {
  const { page, produce, store } = await open()
  produce.mockReturnValue(new Promise(() => undefined))
  const on = vi.spyOn(api, 'on')
  const importRecipes = () => undefined
  function Hinted() {
    usePageHints(store, importRecipes)
    return <FilmWorkspace store={store} />
  }
  page.show(<Hinted />)
  await page.click('AI 工具')
  await page.click('预览导演剪辑')
  store.set({ following: 'x', agents: [{ id: 'x', actor: 'external:one', name: 'Codex', colour: 0, runs: 0 }] })
  Object.assign(document, { visibilityState: 'visible' })
  const heard = on.mock.calls.findLast(([channel]) => channel === 'view')![1] as (command: ViewCommand) => void
  const target = { kind: 'agent' as const, draft: '海边' }
  await page.settle(() =>
    heard({ client, account: drafterOf(store.state), agent: 'x', name: 'Codex', title: '查看草稿', manual: false, target }),
  )
  expect([store.state.workspace, page.said().includes('取消')]).toEqual(['edit', false])
  expect(vi.mocked(toast).mock.lastCall?.[0]).toBe('Codex 建议：查看给小派的草稿')
})

it('says that a tool’s work stopped when another person’s undo took its version away', async () => {
  const { page, produce, cancel, store } = await open([], original, [other])
  produce.mockReturnValue(new Promise(() => undefined))
  await page.click('预览导演剪辑')
  await page.settle(() => store.set({ opened: { episode: 'ep', cuts: { ep: 'other' } } }))
  expect(cancel).toHaveBeenCalledOnce()
  expect(toast).toHaveBeenLastCalledWith('AI 工具：已停止')
})

it('asks before a preview nobody confirmed is given up for another version', async () => {
  const { page, store } = await open([], original, [other])
  await page.click('预览导演剪辑')
  await page.fire('change', '剪辑版本', {}, { value: 'other' })
  expect(page.text()).toContain('「导演」待确认，切换版本会放弃。')
  expect(store.state.opened.cuts).toEqual({})
})

it('goes on importing behind another tool with the panel closed, and ends it only by 停止', async () => {
  const { page, store } = await open()
  const upload = vi.spyOn(api, 'importImage')
  const picture = (name: string) => new File([name], `${name}.png`, { type: 'image/png' })
  const start = async () => {
    const first = Promise.withResolvers<string>()
    upload.mockReturnValueOnce(first.promise)
    await page.fire('change', '选择本机图片', {}, { type: 'file', files: [picture('a'), picture('b')] })
    await page.click('导入到项目')
    return () => first.resolve(`${'c'.repeat(64)}.png`)
  }
  const materials = () => readFilm(store.state.doc.nodes).film.materials.length
  await page.click('批量')
  await page.click('导入导出')
  const stopped = await start()
  await page.click('停止')
  expect(upload.mock.calls[0]?.[1]?.aborted).toBe(true)
  await page.settle(stopped)
  expect(materials()).toBe(0)
  await page.click('取消选择')
  const goOn = await start()
  await page.click('章节')
  await page.click('关闭AI 工具')
  upload.mockResolvedValueOnce(`${'d'.repeat(64)}.png`)
  await page.settle(goOn)
  await page.settle()
  expect(materials()).toBe(2)
  expect(dot(page)).toBe('已完成')
})

it('goes on where the person asked to once an import ends by itself, which cannot be stopped as it saves', async () => {
  const { page, store } = await open()
  const [file, saved] = [Promise.withResolvers<string>(), Promise.withResolvers<void>()]
  vi.spyOn(api, 'importImage').mockReturnValue(file.promise)
  await page.click('批量')
  await page.click('导入导出')
  const files = ['a.png', 'b.png'].map((name) => new File([name], name, { type: 'image/png' }))
  await page.fire('change', '选择本机图片', {}, { type: 'file', files })
  await page.click('导入到项目')
  await page.settle(() => goTo(store, { workspace: 'board' }))
  expect(store.state.workspace).toBe('edit')
  const execute = vi.mocked(api.execute)
  const save = execute.getMockImplementation()!
  execute.mockImplementationOnce((...args) => saved.promise.then(() => save(...args)))
  await page.settle(() => file.resolve(`${'c'.repeat(64)}.png`))
  expect(page.said()).not.toContain('停止')
  await page.settle(() => saved.resolve())
  await page.settle()
  expect(store.state.workspace).toBe('board')
  expect(readFilm(store.state.doc.nodes).film.materials).toHaveLength(1)
})

it('reads the batch again when an answer to its plan came while another tool was in hand', async () => {
  const { page } = await open()
  vi.spyOn(api, 'studioBatchStatus').mockResolvedValue({ generators: [] })
  const pending = Promise.withResolvers<never>()
  vi.spyOn(api, 'studioBatchPlan').mockReturnValue(pending.promise)
  await page.click('批量')
  await page.click('逐集制作')
  await page.settle()
  await page.click('查看制作计划')
  expect(page.text()).toContain('正在核对范围和费用')
  await page.click('章节')
  await page.click('逐集制作')
  await page.settle()
  expect(page.text()).not.toContain('正在核对范围和费用')
  expect(page.said()).toContain('刷新批次状态')
})

it('opens again at the tool used last, each part at its own, and at 章节 from the timeline', async () => {
  const { page } = await open()
  const part = () => page.tagged('div').find((d) => d.class === 'ai-list')?.['aria-label']
  await page.click('修整')
  await page.click('对白')
  await page.click('批量')
  await page.click('修整')
  expect(page.text()).toContain('对白口型同步')
  await page.click('关闭AI 工具')
  await page.click('AI 工具')
  expect(part()).toBe('修整')
  expect(page.text()).toContain('对白口型同步')
  await page.click('管理章节和标记')
  expect(part()).toBe('批量')
  expect(page.text()).toContain('跨集联动')
})

it('gives the result to the range it was asked for, which the preview names, whatever is marked or selected since', async () => {
  const { page, produce, saves } = await open()
  const pending = Promise.withResolvers<ProductionResult>()
  produce.mockReturnValueOnce(pending.promise)
  for (const button of ['修整', '审片', '渔船，24 帧', '设置入点', '本地审片']) await page.click(button)
  const { range } = produce.mock.calls[0]![0].operation as { range?: { start: number; end: number } }
  expect(range).toEqual({ start: 24, end: 48 })
  await page.click('栈桥，24 帧')
  await page.click('设置入点')
  await page.settle(() => pending.resolve(changed))
  expect(page.text()).toContain('00:00:01:00 – 00:00:01:23')
  await page.click('应用到当前剪辑')
  expect(saves).toHaveBeenCalledOnce()
})

it('says that the cut was changed meanwhile where a result cannot be applied', async () => {
  const { page, produce, saves } = await open()
  const pending = Promise.withResolvers<ProductionResult>()
  produce.mockReturnValueOnce(pending.promise)
  await page.click('预览导演剪辑')
  await page.click('渔船，24 帧')
  await page.click('删除所选')
  saves.mockClear()
  await page.settle(() => pending.resolve(changed))
  expect(page.text()).toContain('剪辑或项目已改动，结果未应用')
  expect(saves).not.toHaveBeenCalled()
})

it('adds multiple explicit alternate cuts without selecting or overwriting the live one', async () => {
  const { page, produce, current, store } = await open()
  const versions = ['悬疑版', '抒情版'].map((name, i) => ({ ...original, name, id: `alternate-${i}`, clips: [original.clips[i]!] }))
  produce.mockResolvedValue({ versions, points: [], notices: [] })
  await page.fire('change', '导演方案应用方式', {}, { value: 'new' })
  await page.click('预览对照版本')
  await page.fire('change', '预览内容', {}, { value: '1' })
  expect(current().cuts).toEqual([storedCut(original)])
  await page.click('新建版本')
  expect(current().cuts).toEqual([storedCut(original), ...versions.map((cut) => storedCut(cut))])
  expect(store.state.opened.cuts.ep).not.toBe(versions[1]!.id)
  await page.click('对比版本')
  expect(page.text()).toContain('B · 悬疑版')
})

it('persists findings only after acceptance and binds repair execution to the exact reviewed plan', async () => {
  const { page, produce, plan, current, saves } = await open()
  produce.mockResolvedValueOnce({ points: [], notices: [], findings: [issue] }).mockResolvedValueOnce({
    points: [],
    notices: [],
    scores: [{ frame: 4, name: '字幕', before: 80, after: 60, accepted: false }],
    comparisons: [{ frame: 4, before: original.clips[0]!.source!, after: original.clips[1]!.source! }],
  })
  await page.click('修整')
  await page.click('审片')
  await page.click('本地审片')
  expect(current().reviews).toEqual([])
  await page.click('保存审片结果')
  const review = current().reviews[0]!
  expect(review.text).toBe(issue.text)
  await page.click('全选待修复')
  await page.fire('change', '修复轮数上限', {}, { value: '2' })
  await page.click('查看修复计划')
  expect(page.text()).toMatch(/字幕越界.*检查安全区.*移动字幕.*复查冲突/s)
  expect(plan.mock.calls[0]![0].operation).toEqual({ type: 'repairLoop', ids: [review.id], rounds: 2 })
  expect(produce).toHaveBeenCalledOnce()
  await page.click('确认并执行修复')
  expect(produce.mock.calls[1]![0]).toEqual({ ...plan.mock.calls[0]![0], approval: 'approval' })
  expect(page.text()).toMatch(/修复对比.*80 → 60 · 已回退/s)
  expect(page.said()).not.toContain('应用到当前剪辑')
  expect(current().reviews[0]!.status).toBe('open')
  expect(saves).toHaveBeenCalledOnce()
})

it('invalidates the scoped repair confirmation on a change of the film before generation', async () => {
  const at = await open([issue])
  const { page, produce } = at
  for (const button of ['修整', '审片', '全选待修复', '查看修复计划']) await page.click(button)
  changeFilm(at)
  await page.click('确认并执行修复')
  expect(page.text()).toContain('项目已变更')
  expect(produce).not.toHaveBeenCalled()
})

it('takes what a consented generation made once the page has its card, and never over a later change of the film', async () => {
  const at = await open([{ code: 'wardrobe', item: 'clip-1', reference: 'clip-0', frame: 24, text: '外套变化' }])
  const { page, others, produce, saves } = at
  const pending = Promise.withResolvers<ProductionResult>()
  produce.mockReturnValueOnce(pending.promise)
  await page.click('修整')
  await page.click('审片')
  await page.click('全选待修复')
  await page.fire('click', '允许重新生成', {}, { type: 'checkbox', checked: true })
  await page.type('费用上限', '0')
  await page.click('查看修复计划')
  expect(page.text()).toContain('总费用上限 0')
  await page.click('确认并执行修复')
  await page.settle(() => pending.resolve({ ...changed, basedOn: 1 }))
  expect(page.text()).not.toContain('调整了字幕高度')
  others('picture.finish', { asset: elsewhere })
  await page.settle()
  expect(page.text()).toContain('调整了字幕高度')
  changeFilm(at)
  await page.click('应用到当前剪辑')
  expect(page.text()).toContain('项目已变更')
  expect(saves).not.toHaveBeenCalled()
})

const offline: [Partial<State>, string] = [{ online: false }, '未连接']
const offered: [Partial<State>, string] = [{ backend: { ...backend, models: [] } }, '模型或运行位置已变更']
it.each([
  ['the page goes offline waiting for its card', false, ...offline],
  ['the page goes offline with its preview open', true, ...offline],
  ['another model is offered as the page waits for its card', false, ...offered],
  ['another model is offered with its preview open', true, ...offered],
])('says where a paid candidate is when %s', async (_, landed, change, why) => {
  const { page, others, produce, store } = await open()
  if (landed) others('picture.finish', { asset: elsewhere })
  produce.mockResolvedValue({ ...changed, basedOn: 1 })
  await page.click('预览导演剪辑')
  expect(page.text().includes('调整了字幕高度')).toBe(landed)
  await page.settle(() => store.set(change))
  others('picture.finish', { asset: `${'d'.repeat(64)}.png` })
  await page.settle()
  expect(page.text()).toContain(`${why}，修复未应用。已生成的候选保留在画布上，可直接选用`)
})

it('sends only the displayed voice proposal, refusing a changed provider and leaving the agent draft intact', async () => {
  const { page, store } = await open()
  const prompt = vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: 'turn' })
  await page.click('角色配音')
  await page.click('核对配音计划')
  expect(page.text()).toContain('海风 · a')
  await page.settle(() => store.set({ agent: { providers: [{ ...provider, latest: 'b' }], running: [], receipts: [] } }))
  await page.click('确认发送')
  expect(prompt).not.toHaveBeenCalled()
  await page.click('返回')
  await page.click('核对配音计划')
  const reviewed = page.text()
  await page.click('确认发送')
  const sent = prompt.mock.calls[0]![0]
  expect(reviewed).toContain(sent)
  expect(sent).toContain('prepare_cut_voice')
  expect(sent).not.toContain('私人草稿')
  expect(store.state.agentDraft).toBe('私人草稿')
})

it('cancels the consented vision request without cancelling an unrelated film job or presenting late findings', async () => {
  const { page, cancel, saves } = await open()
  const answer = Promise.withResolvers<Awaited<ReturnType<typeof api.agentDirection>>>()
  const run = vi.spyOn(api, 'agentDirection').mockReturnValue(answer.promise)
  const stop = vi.spyOn(api, 'agentDirectionAbort').mockResolvedValue(undefined)
  await page.click('小派看画面 · 联网')
  expect(run).not.toHaveBeenCalled()
  await page.click('确认发送画面')
  await page.click('另存版本')
  expect(page.text()).toContain('切换版本会停止，已发出的请求仍可能计费。')
  await page.click('取消')
  await page.click('停止')
  expect(stop).toHaveBeenCalledExactlyOnceWith(run.mock.calls[0]![0].id)
  expect(cancel).not.toHaveBeenCalled()
  await page.settle(() => answer.resolve({ evidence: [], notices: ['旧报告'], findings: [issue], points: [] }))
  expect(page.text()).not.toContain('旧报告')
  expect(saves).not.toHaveBeenCalled()
})

it('offers an explicit download without changing the film and does not reuse the file after reconnecting', async () => {
  const { page, store, produce, saves } = await open()
  const file = { download: '/downloads/cut', name: '镜头.zip' }
  produce.mockResolvedValue({ points: [], notices: [], delivery: file })
  await page.click('批量')
  await page.click('导入导出')
  await page.click('生成 ZIP')
  expect(download).not.toHaveBeenCalled()
  await page.click('下载 · 镜头.zip')
  expect(download).toHaveBeenCalledExactlyOnceWith(file.download, file.name)
  await page.settle(() => store.set({ online: false }))
  await page.settle(() => store.set({ online: true }))
  expect(page.said()).not.toContain('下载 · 镜头.zip')
  expect(saves).not.toHaveBeenCalled()
})
