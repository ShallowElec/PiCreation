import type { AgentProvider } from '@picreation/kernel/shared/agent'
import { activeCut, activeEpisode, emptyEpisode, filmEdit, readFilm, type Episode } from '@picreation/kernel/shared/film'
import { addFindings } from '@picreation/kernel/shared/filmReview'
import type { Box, Finding, FinishResult } from '@picreation/kernel/shared/finish'
import { followCut, storedCut } from '@picreation/kernel/shared/followCut'
import { NOTHING_OFFERED } from '@picreation/kernel/shared/image'
import { defaultPreferences } from '@picreation/kernel/shared/prefs'
import { emptyCut, type Cut, type FilmClip } from '@picreation/kernel/shared/timeline'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { openProject } from '../fakeProject'
import { finishPicture, saveFilm } from './fakeFilm'
import { AiTools } from './AiTools'
import { useFilm } from './project'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))
afterEach(() => vi.restoreAllMocks())

const provider: AgentProvider = {
  id: 'named',
  name: '海风',
  loggedIn: 'api_key',
  auth: ['api_key'],
  billing: 'metered',
  latest: 'eye',
  models: ['eye', 'other'],
}
const shot = (id: string) => ({
  id,
  number: id,
  action: id,
  sound: '',
  source: '',
  duration: '',
  scene: '',
  people: '',
  references: '',
  imageIds: [],
})
const clip = (id: string): FilmClip => ({
  id,
  shotId: id,
  name: id,
  source: { kind: 'video', asset: `${id.repeat(64)}.mp4`, duration: 1, name: id },
  inFrame: 0,
  frames: 24,
  fit: 'cover',
  speed: 1,
  volume: 1,
  transition: 'cut',
  transitionFrames: 0,
})
const original: Cut = {
  ...emptyCut('v', '剪辑版'),
  clips: [clip('a'), clip('b')],
  captions: [{ id: 'cue', start: 24, frames: 24, text: '海', style: { x: 99, y: 100 } }],
}
const caption: Finding = { frame: 26, code: 'caption', item: 'cue', text: '字幕超出画面' }
const wardrobe: Finding = { frame: 28, code: 'wardrobe', item: 'b', reference: 'a', text: '衣服变了' }
const marked = { start: 24, end: 36 }
const box: Box = [0.1, 0.2, 0.3, 0.6]

function open(findings: Finding[] = [], value = original) {
  const { store, others, saves, nodes } = openProject([saveFilm, finishPicture], undefined, {
    project: { dir: '/projects/film', name: '海' },
    principal: { id: 'alice', scopes: ['view', 'edit', 'own', 'run'] },
    backend: NOTHING_OFFERED,
    preferences: defaultPreferences('1'),
  })
  const ep: Episode = {
    ...emptyEpisode('tide', '第 1 集'),
    story: { title: '', script: '', shots: [shot('a'), shot('b')] },
    cuts: [emptyCut('rough'), storedCut(value)],
    activeCut: 'v',
  }
  let index = 0
  const initial = addFindings(ep, value, findings, () => `review-${++index}`, 1)
  const stored = () => readFilm(nodes()).film.episodes[0]!
  const replace = (episode: Episode) => {
    const { film } = readFilm(nodes())
    others('film.save', filmEdit(film, { ...film, episodes: [episode] }, nodes(), 1))
  }
  replace(initial)
  store.set({
    workspace: 'edit',
    aiTools: ['质检'],
    opened: { episode: 'tide', cuts: { tide: 'v' } },
    agent: { providers: [provider], running: [], receipts: [] },
  })
  const onSeek = vi.fn()
  const finish = vi.spyOn(api, 'finishFilm').mockResolvedValue({ cut: value, notices: [], repaired: [], findings: [] })
  const vision = vi.spyOn(api, 'agentContinuity').mockResolvedValue({ notices: [], findings: [wardrobe] })
  const prompt = vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: 'turn' })
  const abort = vi.spyOn(api, 'agentContinuityAbort').mockResolvedValue(undefined)
  const cancel = vi.spyOn(api, 'cancelFilm').mockResolvedValue(undefined)
  function Page({ range = marked, selection = 'b' }: { range?: typeof marked; selection?: string }) {
    const editor = useFilm(store)
    const episode = activeEpisode(editor.film)
    const cut = followCut(editor.doc, episode, activeCut(episode), store.state.backend)
    return (
      <AiTools
        onWork={vi.fn()}
        shown
        store={store}
        editor={editor}
        episode={episode}
        cut={cut}
        frame={27}
        range={range}
        box={box}
        selectedIds={[selection]}
        readOnly={false}
        onSeek={onSeek}
        onPause={() => undefined}
        onVersion={() => undefined}
        onInspect={() => undefined}
        onRange={() => undefined}
        onZoom={() => undefined}
        onHandoff={() => undefined}
        onClose={() => undefined}
        playing={false}
      />
    )
  }
  const page = mount(<Page />)
  return { page, Page, store, others, onSeek, saves, finish, vision, prompt, cancel, abort, stored, replace }
}

it('checks the stored active version locally, locates the result, and keeps ignored evidence through another scan', async () => {
  const { page, finish, vision, stored, onSeek, saves } = open()
  finish.mockResolvedValue({ cut: original, notices: ['仅检查时码'], repaired: [], findings: [wardrobe, wardrobe] })
  expect(finish).not.toHaveBeenCalled()
  await page.click('本地质检')
  expect(finish.mock.calls[0]?.[0]).toEqual({
    documentId: 'start 1',
    episodeId: 'tide',
    cut: storedCut(original),
    rev: 1,
    operation: { type: 'audit', range: marked },
  })
  expect(page.text()).toContain('仅检查时码')
  await page.click('定位 衣服变了')
  expect(onSeek).toHaveBeenCalledWith(28)
  await page.click('忽略 衣服变了')
  await page.click('本地质检')
  expect(stored().reviews).toMatchObject([{ finding: { ignored: true, itemFile: original.clips[1]!.source!.asset } }])
  expect(saves).toHaveBeenCalledTimes(2)
  expect(vision).not.toHaveBeenCalled()
  await page.fire('change', '问题状态', {}, { value: 'ignored' })
  await page.click('恢复 衣服变了')
  expect(stored().reviews[0]?.finding?.ignored).toBe(false)
})

const elsewhere = `${'e'.repeat(64)}.png`
/** The second clip plays whatever its shot shows. */
const following: Cut = {
  ...original,
  clips: original.clips.map(({ source, ...clip }, i) => (i ? { ...clip, follows: true } : { ...clip, source: source! })),
}

it.each([
  ['nothing of a picture that the cut does not play', original, {}, ''],
  ['which shot shows another picture by now', following, { shotId: 'b' }, '镜头 2 的画面已更新，请核对'],
])('records what a check found, and says %s', async (_, cut, of, note) => {
  const { page, finish, others, stored } = open([], cut)
  const pending = Promise.withResolvers<FinishResult>()
  finish.mockReturnValue(pending.promise)
  await page.click('本地质检')
  others('picture.finish', { asset: elsewhere, ...of })
  await page.settle(() => pending.resolve({ cut, notices: [], repaired: [], findings: [wardrobe] }))
  expect(page.text()).toContain(note)
  expect(page.text().includes('的画面已更新')).toBe(!!note)
  // It was found in the picture there was.
  expect(stored().reviews).toMatchObject([{ finding: { code: 'wardrobe', ...(!note && { itemFile: original.clips[1]!.source!.asset }) } }])
  expect(JSON.stringify(stored().reviews)).not.toContain(elsewhere)
})

it.each([
  ['a local check', ['本地质检']],
  ['a check by 小派', ['小派看画面', '确认发送画面']],
])('says after %s of no picture to be new that came before the kernel read the project', async (_, steps) => {
  const { page, finish, vision, others, store, stored } = open([], following)
  const read = Promise.withResolvers<void>()
  const check = async () => {
    await read.promise
    const cut = structuredClone(followCut(store.state.doc, stored(), stored().cuts[1]!, store.state.backend))
    return { cut, notices: [], repaired: [], findings: [wardrobe], workedOn: { rev: store.state.rev, cut } }
  }
  finish.mockImplementation(check)
  vision.mockImplementation(check)
  for (const step of steps) await page.click(step)
  expect(finish.mock.calls.length + vision.mock.calls.length).toBe(1)
  others('picture.finish', { asset: elsewhere, shotId: 'b' })
  await page.settle(read.resolve)
  expect(page.text()).toContain('新增 1 个问题')
  expect(page.text()).not.toContain('的画面已更新')
  expect(stored().reviews).toMatchObject([{ finding: { itemFile: elsewhere } }])
})

it('keeps where a clip was trimmed to in a picture that came before the kernel read the project', async () => {
  const boat = { asset: `${'c'.repeat(64)}.mp4`, duration: 5 }
  const trims = { [boat.asset]: 12 }
  const { page, finish, others, store, stored } = open([], {
    ...following,
    clips: following.clips.map((clip, i) => (i ? { ...clip, trims } : clip)),
  })
  const read = Promise.withResolvers<void>()
  finish.mockImplementation(async () => {
    await read.promise
    const cut = structuredClone(followCut(store.state.doc, stored(), stored().cuts[1]!, store.state.backend))
    const graded = { ...cut, clips: cut.clips.map((clip) => ({ ...clip, volume: 0.5 })) }
    return { cut: graded, notices: [], repaired: [], findings: [], workedOn: { rev: store.state.rev, cut } }
  })
  await page.click('全片调整')
  await page.click('统一调色')
  expect(finish).toHaveBeenCalledOnce()
  others('picture.finish', { ...boat, shotId: 'b' })
  await page.settle(read.resolve)
  expect(stored().cuts[1]!.clips[1]).toMatchObject({ volume: 0.5, trims })
})

it('shows every in-range step first, commits local work once and hands only the remaining IDs to a separately confirmed agent turn', async () => {
  const { page, finish, prompt, stored, store, saves } = open([
    caption,
    wardrobe,
    { frame: 30, code: 'gap', text: '有黑底' },
    { frame: 23, code: 'missing', text: '另一处' },
  ])
  const moved = { ...original, captions: [{ ...original.captions[0]!, style: { x: 80, y: 90 } }] }
  finish.mockResolvedValue({ cut: moved, notices: [], repaired: ['review-1'], findings: [] })
  await page.click('修复全部')
  expect(page.text()).toMatch(/字幕超出画面.*本地修复.*衣服变了.*需生成.*有黑底.*暂不修改/s)
  expect(page.text()).not.toContain('另一处')
  expect(finish).not.toHaveBeenCalled()
  expect(saves).not.toHaveBeenCalled()
  await page.click('确认本地修复')
  expect(finish.mock.calls[0]?.[0].operation).toEqual({ type: 'repair', ids: ['review-1'] })
  expect(saves).toHaveBeenCalledTimes(1)
  expect(stored().cuts.find((item) => item.id === 'v')?.captions[0]?.style).toEqual({ x: 80, y: 90 })
  expect(stored().reviews.map((item) => item.status)).toEqual(['changed', 'open', 'open', 'open'])
  expect(prompt).not.toHaveBeenCalled()
  const preview = page.text()
  await page.click('发送生成计划')
  expect(prompt).toHaveBeenCalledTimes(1)
  const text = prompt.mock.calls[0]![0]
  expect(preview).toContain(text)
  expect(text).toContain(JSON.stringify({ documentId: 'start 1', episodeId: 'tide', cutId: 'v', rev: 2, reviewIds: ['review-2'] }))
  expect(text).toContain('propose_plan')
  expect(text).not.toMatch(/衣服变了|\.mp4/)
  expect(store.state.agentPrompts[0]?.turn).toBe('turn')
  expect(stored().reviews[1]?.status).toBe('open')
})

it('lets a reviewer approve and reopen a repaired finding', async () => {
  const { page, stored, replace } = open([caption])
  const episode = stored()
  replace({ ...episode, reviews: [{ ...episode.reviews[0]!, status: 'changed' }] })
  await page.fire('change', '问题状态', {}, { value: 'all' })
  await page.click('复核通过 字幕超出画面')
  expect(stored().reviews[0]?.status).toBe('approved')
  await page.click('重新打开 字幕超出画面')
  expect(stored().reviews[0]?.status).toBe('open')
})

it('refuses an outdated plan even if only another person’s review changed', async () => {
  const { page, stored, finish, replace } = open([caption])
  await page.click('修复 字幕超出画面')
  const episode = stored()
  replace({ ...episode, reviews: [{ ...episode.reviews[0]!, status: 'approved' }] })
  await page.click('确认本地修复')
  expect(page.text()).toContain('已变更')
  expect(finish).not.toHaveBeenCalled()
  expect(stored().reviews[0]?.status).toBe('approved')
})

it('does not offer to change locked captions or submit a generation without a provider', async () => {
  const { page, store, prompt, finish } = open([caption, wardrobe], { ...original, locked: ['captions'] })
  await page.settle(() => store.set({ agent: { providers: [], running: [], receipts: [] } }))
  await page.click('修复全部')
  expect(page.text()).toContain('字幕轨已锁定')
  expect(page.text()).toContain('登录并选择模型')
  expect(page.said()).not.toContain('确认本地修复')
  await page.click('发送生成计划')
  expect(prompt).not.toHaveBeenCalled()
  expect(finish).not.toHaveBeenCalled()
})

it('invalidates frame consent when the model changes and discards an answer that races cancellation', async () => {
  const { page, store, vision, abort, saves } = open()
  const delayed = Promise.withResolvers<Awaited<ReturnType<typeof api.agentContinuity>>>()
  vision.mockReturnValue(delayed.promise)
  await page.click('小派看画面')
  expect(page.text()).toContain('海风 · eye')
  expect(page.text()).toContain('00:00:01:00 – 00:00:01:11 · 12 帧')
  expect(page.text()).toContain('按模型用量计费')
  await page.settle(() => store.set({ agent: { providers: [{ ...provider, latest: 'other' }], running: [], receipts: [] } }))
  await page.click('确认发送画面')
  expect(vision).not.toHaveBeenCalled()
  await page.click('返回')
  await page.click('小派看画面')
  await page.click('确认发送画面')
  expect(vision.mock.calls[0]?.[0]).toMatchObject({ model: 'other', provider: 'named', range: marked, rev: 1, cut: { id: 'v' } })
  await page.click('停止')
  expect(abort).toHaveBeenCalledWith(vision.mock.calls[0]![0].id)
  await page.settle(() => delayed.resolve({ findings: [wardrobe], notices: [] }))
  expect(saves).not.toHaveBeenCalled()
})

it('keeps a selected shot and reference distinct and stops a boxed reframe when the panel closes', async () => {
  const { page, finish, cancel, saves } = open()
  await page.click('全片调整')
  await page.fire('change', '画面范围', {}, { value: 'selected' })
  await page.fire('change', '调色参考', {}, { value: 'a' })
  await page.click('统一调色')
  expect(finish.mock.calls[0]?.[0].operation).toEqual({ type: 'grade', ids: ['b'], reference: 'a' })
  expect(page.text()).toContain('未更改剪辑')
  const pending = Promise.withResolvers<FinishResult>()
  finish.mockReturnValue(pending.promise)
  await page.fire('change', '重构画幅', {}, { value: '竖屏 9:16' })
  await page.click('智能重构')
  expect(finish.mock.calls[1]?.[0].operation).toEqual({ type: 'reframe', ids: ['b'], width: 1080, height: 1920, box, frame: 27 })
  page.show(null)
  expect(cancel).toHaveBeenCalledWith(finish.mock.calls[1]![1])
  await page.settle(() => pending.resolve({ cut: { ...original, width: 1080, height: 1920 }, notices: [], repaired: [], findings: [] }))
  expect(saves).not.toHaveBeenCalled()
})

it('grades the shot it was asked for, and says which, with another selected since', async () => {
  const { page, Page, finish } = open()
  const pending = Promise.withResolvers<FinishResult>()
  finish.mockReturnValue(pending.promise)
  await page.click('全片调整')
  await page.fire('change', '画面范围', {}, { value: 'selected' })
  await page.click('统一调色')
  page.show(<Page selection="a" />)
  await page.settle(() => pending.resolve({ cut: original, notices: ['已统一'], repaired: [], findings: [] }))
  const said = page.text()
  expect(said).toContain('已统一')
  expect(said).toContain(`${original.clips[1]!.name}已统一`)
})

it('applies a late repair to what it was asked for with another interval marked since', async () => {
  const { page, Page, finish, saves, stored } = open([caption])
  const delayed = Promise.withResolvers<FinishResult>()
  finish.mockReturnValue(delayed.promise)
  await page.click('修复 字幕超出画面')
  await page.click('确认本地修复')
  page.show(<Page range={{ start: 0, end: 24 }} />)
  await page.settle(() => delayed.resolve({ cut: { ...original, captions: [] }, notices: [], repaired: ['review-1'], findings: [] }))
  expect(page.text()).toContain('1 项已修改，待复核')
  expect(stored().reviews[0]?.status).toBe('changed')
  expect(saves).toHaveBeenCalledOnce()
})
