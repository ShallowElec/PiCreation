import type { AgentProvider } from '@picreation/kernel/shared/agent'
import type { BackendInfo } from '@picreation/kernel/shared/api'
import { refOf } from '@picreation/kernel/shared/creationMedia'
import type { Assistance, Creation as Result } from '@picreation/kernel/shared/filmCreation'
import { activeCut, activeEpisode, emptyEpisode, filmEdit, filmPlace, readFilm } from '@picreation/kernel/shared/film'
import { followCut, storedCut } from '@picreation/kernel/shared/followCut'
import { defaultPreferences } from '@picreation/kernel/shared/prefs'
import { emptyShot } from '@picreation/kernel/shared/shotTable'
import { emptyCut, type Cut } from '@picreation/kernel/shared/timeline'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { openProject } from '../fakeProject'
import { changeFilm, finishPicture, saveFilm } from './fakeFilm'
import { makePicture } from './assemble'
import { AiTools } from './AiTools'
import type { AiTool } from './toolParts'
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
  id: 'coast',
  name: '海风',
  auth: ['api_key'],
  loggedIn: 'api_key',
  billing: 'metered',
  models: ['eye', 'other'],
  latest: 'eye',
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
const original: Cut = {
  ...emptyCut('v', '初剪'),
  clips: ['灯塔', '码头'].map((name, index) => ({
    ...makePicture(24, { kind: 'image', asset: `${String(index).repeat(64)}.png`, name }),
    id: `clip-${index}`,
    frames: 48,
  })),
  captions: [
    { id: 'a', start: 8, frames: 24, text: '风停了。' },
    { id: 'b', start: 80, frames: 16, text: '门开了。' },
  ],
}
const change: Result = { cut: { ...original, captions: [] }, points: [], notices: ['删去停顿'] }

function open(tool: AiTool = '文本', cut = original) {
  const episode = { ...emptyEpisode('ep', '第 1 集'), cuts: [storedCut(cut)], activeCut: 'v' }
  episode.story.shots = [{ ...emptyShot('1'), id: 'pier', action: '码头', imageIds: [] }]
  const { film } = readFilm({})
  const { put } = filmEdit(film, { ...film, episodes: [episode] }, {}, 1)
  const nodes = Object.fromEntries(put.map(({ id, params }) => [id, { id, params, type: filmPlace(id)!.type, position: { x: 0, y: 0 } }]))
  const project = openProject(
    [saveFilm, finishPicture],
    { nodes, edges: {} },
    {
      project: { dir: '/projects/coast', name: '海边' },
      principal: { id: 'alice', scopes: ['view', 'own', 'edit', 'run'] },
      backend,
      preferences: defaultPreferences('1'),
    },
  )
  const { store } = project
  const agent = { providers: [provider], running: [], receipts: [] }
  store.set({ workspace: 'edit', agent, agentDraft: '个人草稿', aiTools: [tool] })
  const compose = vi.spyOn(api, 'composeFilm').mockResolvedValue(change)
  const cancel = vi.spyOn(api, 'cancelFilm').mockResolvedValue(undefined)
  const assist = vi.spyOn(api, 'agentFilmAssist').mockResolvedValue({ type: 'translate', lines: [{ cue: 'a', text: 'The wind stopped.' }] })
  const abort = vi.spyOn(api, 'agentFilmAssistAbort').mockResolvedValue(undefined)
  const prompt = vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: 'turn' })
  function Page({ selected = 'a' }: { selected?: string }) {
    const editor = useFilm(store)
    const episode = activeEpisode(editor.film)
    const cut = followCut(editor.doc, episode, activeCut(episode), store.state.backend)
    return (
      <AiTools
        onWork={vi.fn()}
        shown
        store={store}
        editor={editor}
        cut={cut}
        episode={episode}
        frame={8}
        selectedIds={[selected]}
        readOnly={false}
        playing={false}
        onPause={vi.fn()}
        onVersion={vi.fn()}
        onSeek={vi.fn()}
        onInspect={vi.fn()}
        onRange={vi.fn()}
        onZoom={vi.fn()}
        onHandoff={vi.fn()}
        onClose={vi.fn()}
      />
    )
  }
  return { ...project, page: mount(<Page />), Page, agent, compose, cancel, assist, abort, prompt }
}

it('never offers a write for an analysis or unchanged result', async () => {
  const { page, compose, saves } = open()
  compose.mockResolvedValueOnce({ notices: ['节奏平稳'], points: [] }).mockResolvedValueOnce({ ...change, cut: original })
  await page.click('节奏')
  for (const label of ['查看节奏报告', '预览节奏优化']) {
    await page.click(label)
    expect(page.text()).toContain('没有需要应用的改动')
    expect(page.said()).not.toContain('应用到当前剪辑')
    await page.click('返回')
  }
  expect(saves).not.toHaveBeenCalled()
})

const elsewhere = `${'e'.repeat(64)}.png`
/** The second clip plays whatever its shot shows. */
const following: Cut = {
  ...original,
  clips: original.clips.map(({ source, ...clip }, i) => (i ? { ...clip, shotId: 'pier', follows: true } : { ...clip, source: source! })),
}

it.each([
  ['the cut does not play', original, {}],
  ['the cut plays', following, { shotId: 'pier' }],
])('keeps a result while a picture that %s finishes, and applies it to that', async (_, cut, of) => {
  const { page, compose, others, store } = open('文本', cut)
  const pending = Promise.withResolvers<Result>()
  compose.mockReturnValue(pending.promise)
  await page.fire('click', '选择字幕 00:00:00:08 风停了。', {}, { type: 'checkbox', checked: true })
  await page.click('预览删除')
  others('picture.finish', { asset: elsewhere, ...of })
  await page.settle(() => pending.resolve({ ...change, cut: { ...cut, captions: [] } }))
  await page.click('应用到当前剪辑')
  const episode = readFilm(store.state.doc.nodes).film.episodes[0]!
  const now = followCut(store.state.doc, episode, activeCut(episode), backend)
  expect(now.captions).toEqual([])
  expect(now.clips[1]!.source?.asset).toBe('shotId' in of ? elsewhere : original.clips[1]!.source!.asset)
})

it('keeps where a clip was trimmed to in a picture that came before the kernel read the project', async () => {
  const pier = { asset: `${'c'.repeat(64)}.mp4`, duration: 5 }
  const trims = { [pier.asset]: 12 }
  const { page, compose, others, store } = open('节奏', {
    ...following,
    clips: following.clips.map((clip, i) => (i ? { ...clip, trims } : clip)),
  })
  const stored = () => readFilm(store.state.doc.nodes).film.episodes[0]!
  const read = Promise.withResolvers<void>()
  compose.mockImplementation(async () => {
    await read.promise
    const cut = structuredClone(followCut(store.state.doc, stored(), activeCut(stored()), backend))
    const louder = cut.clips.map((clip) => ({ ...clip, volume: 0.5 }))
    return { ...change, cut: { ...cut, clips: louder }, workedOn: { rev: store.state.rev, cut } }
  })
  await page.click('预览节奏优化')
  expect(compose).toHaveBeenCalledOnce()
  others('picture.finish', { ...pier, shotId: 'pier' })
  await page.settle(read.resolve)
  await page.click('应用到当前剪辑')
  expect(activeCut(stored()).clips[1]).toMatchObject({ volume: 0.5, trims })
})

it('says why a previewed trim does not hold for a video that lasts another time', async () => {
  const { page, compose, others, saves } = open('文本', following)
  others('picture.finish', { asset: `${'c'.repeat(64)}.mp4`, shotId: 'pier', duration: 5 })
  compose.mockResolvedValue({ ...change, cut: { ...following, clips: following.clips.map((clip) => ({ ...clip, frames: 24 })) } })
  await page.fire('click', '选择字幕 00:00:00:08 风停了。', {}, { type: 'checkbox', checked: true })
  await page.click('预览删除')
  others('picture.finish', { asset: `${'d'.repeat(64)}.mp4`, shotId: 'pier', duration: 9 })
  await page.settle()
  expect(page.text()).toContain('的新画面时长不同')
  await page.click('应用到当前剪辑')
  expect(saves).not.toHaveBeenCalled()
})

it('applies a preview to the line it was asked for, which it names, whatever is selected since', async () => {
  const { page, Page, compose, saves } = open()
  const pending = Promise.withResolvers<Result>()
  compose.mockReturnValue(pending.promise)
  await page.fire('click', '选择字幕 00:00:00:08 风停了。', {}, { type: 'checkbox', checked: true })
  await page.click('预览删除')
  page.show(<Page selected="b" />)
  await page.settle(() => pending.resolve(change))
  expect(page.text()).toContain('字幕「风停了。」')
  expect(page.text()).not.toContain('字幕「门开了。」')
  await page.click('应用到当前剪辑')
  expect(page.text()).toContain('已应用到当前剪辑')
  expect(saves).toHaveBeenCalledOnce()
})

it('cancels exactly the pending local job and refuses a late answer after losing ownership', async () => {
  const { page, store, compose, cancel, saves } = open()
  const delayed = Promise.withResolvers<Result>()
  compose.mockReturnValueOnce(delayed.promise).mockReturnValueOnce(delayed.promise)
  await page.click('节奏')
  await page.click('预览节奏优化')
  await page.click('停止')
  await page.click('预览节奏优化')
  expect(cancel).toHaveBeenCalledExactlyOnceWith(compose.mock.calls[0]![1])
  await page.settle(() => store.set({ principal: { ...store.state.principal, scopes: ['view', 'edit'] } }))
  await page.settle(() => delayed.resolve(change))
  expect(page.text()).toContain('需要项目所有者或成员权限')
  expect(page.said()).not.toContain('应用到当前剪辑')
  await page.click('预览节奏优化')
  expect(compose).toHaveBeenCalledTimes(2)
  expect(saves).not.toHaveBeenCalled()
})

it('recovers from a local error and stops a subsequent analysis when the panel closes', async () => {
  const { page, compose, cancel } = open()
  compose.mockRejectedValueOnce(new Error('无法读取素材')).mockReturnValueOnce(new Promise(() => undefined))
  await page.click('节奏')
  await page.click('查看节奏报告')
  expect(page.text()).toContain('无法读取素材')
  await page.click('查看节奏报告')
  page.show(null)
  expect(cancel).toHaveBeenCalledExactlyOnceWith(compose.mock.calls[1]![1])
})

it('binds one-shot consent to the exact timed lines and provider, returning translations to the same editable form', async () => {
  const { page, store, agent, assist, prompt, saves } = open()
  await page.click('生成')
  await page.click('配音')
  await page.type('目标语言', '英语')
  await page.click('翻译空白句')
  expect(page.text()).toContain('海风 · eye')
  expect(page.text()).toContain('00:00:00:08 · 24 帧 · 风停了。')
  expect(page.text()).toContain('按模型用量计费')
  await page.settle(() => store.set({ agent: { ...agent, providers: [{ ...provider, latest: 'other' }] } }))
  await page.click('确认发送台词')
  expect(assist).not.toHaveBeenCalled()
  await page.click('返回')
  await page.click('翻译空白句')
  await page.click('确认发送台词')
  expect(assist.mock.calls[0]?.[0]).toMatchObject({
    documentId: 'start 1',
    episodeId: 'ep',
    cut: { id: 'v' },
    rev: 0,
    provider: 'coast',
    model: 'other',
    task: { type: 'translate', ids: ['a'], language: '英语' },
  })
  expect(page.valueOf('第 1 句译文')).toBe('The wind stopped.')
  expect(prompt).not.toHaveBeenCalled()
  expect(saves).not.toHaveBeenCalled()
})

it('shows only the chosen visual sample names and discards a result after the matching request is cancelled', async () => {
  const { page, assist, abort } = open()
  const delayed = Promise.withResolvers<Assistance>()
  assist.mockReturnValue(delayed.promise)
  await page.click('生成')
  await page.click('素材')
  await page.type('搜索项目素材', '灯塔')
  await page.fire('click', '画面样本 灯塔', {}, { type: 'checkbox', checked: true })
  await page.click('小派查找画面')
  expect(page.text()).toContain('图片 · 灯塔')
  expect(page.text()).not.toContain('图片 · 码头')
  expect(assist).not.toHaveBeenCalled()
  await page.click('确认发送画面')
  const request = assist.mock.calls[0]![0]
  expect(request.task).toMatchObject({ type: 'vision', query: '灯塔' })
  await page.click('停止')
  expect(abort).toHaveBeenCalledExactlyOnceWith(request.id)
  await page.settle(() => delayed.resolve({ type: 'vision', matches: [] }))
  expect(page.said()).not.toContain('画面匹配')
})

it('keeps a match for a fixed sample without warning about another picture in the cut', async () => {
  const { page, assist, others } = open('素材', following)
  const pending = Promise.withResolvers<Assistance>()
  assist.mockReturnValueOnce(pending.promise)
  await page.type('搜索项目素材', '灯塔')
  await page.fire('click', '画面样本 灯塔', {}, { type: 'checkbox', checked: true })
  await page.click('小派查找画面')
  await page.click('确认发送画面')
  others('picture.finish', { asset: elsewhere, shotId: 'pier' })
  const ref = refOf(original.clips[0]!.source!.asset)
  await page.settle(() => pending.resolve({ type: 'vision', matches: [{ ref, reason: '白色灯塔' }] }))
  expect(page.text()).toContain('白色灯塔')
  expect(page.text()).not.toContain('的画面已更新')
})

it('keeps text-only picks through an equivalent take but not a shorter candidate or an account switch', async () => {
  const { page, assist, store, others, undoTheirs } = open('预告片', following)
  others('picture.finish', { asset: `${'d'.repeat(64)}.png`, shotId: 'pier' })
  const pending = Promise.withResolvers<Assistance>()
  assist.mockReturnValueOnce(pending.promise)
  await page.fire('change', '防剧透', {}, { value: 'all' })
  await page.click('请小派选镜')
  expect(page.text()).toContain('48 帧 · 码头')
  await page.click('确认发送剧情')
  others('picture.finish', { asset: elsewhere, shotId: 'pier' })
  await page.settle(() => pending.resolve({ type: 'story', picks: ['clip-1'], avoid: [], reason: '以码头开场' }))
  expect(page.text()).toContain('小派建议：以码头开场')
  expect(page.text()).not.toContain('的画面已更新')
  others('picture.finish', { asset: `${'f'.repeat(64)}.mp4`, shotId: 'pier', duration: 0.5 })
  expect(page.text()).toContain('取材条件已变')
  undoTheirs()
  expect(page.text()).toContain('小派建议：以码头开场')
  await page.settle(() => store.set({ principal: { ...store.state.principal, account: 'bob' } }))
  expect(page.text()).not.toContain('以码头开场')
})

it('still invalidates manual picks when their picture is replaced', async () => {
  const { page, others } = open('预告片', following)
  others('picture.finish', { asset: `${'d'.repeat(64)}.png`, shotId: 'pier' })
  await page.click('手动选镜')
  await page.fire('change', '取舍 00:00:02:00 · 码头', {}, { value: 'picks' })
  others('picture.finish', { asset: elsewhere, shotId: 'pier' })
  expect(page.text()).toContain('取材条件已变')
})

it('previews the actual dialogue in the spoiler-safe story range and requires new consent on a change of the film', async () => {
  const at = open('预告片')
  const { page, assist } = at
  await page.click('请小派选镜')
  expect(page.text()).toContain('风停了。')
  expect(page.text()).not.toContain('门开了。')
  changeFilm(at)
  await page.click('确认发送剧情')
  expect(page.text()).toContain('项目已变更')
  expect(assist).not.toHaveBeenCalled()
})

it('rejects a changed speech backend and sends only the reviewed plan, never the conversation draft', async () => {
  const { page, store, prompt, assist } = open()
  await page.click('生成')
  await page.click('配音')
  await page.click('生成配音')
  await page.fire('change', '配音模型', {}, { value: 'reader' })
  await page.type('第 1 句配音稿', '风终于停了。')
  await page.click('核对配音计划')
  const reviewed = page.text()
  expect(reviewed).toMatch(/1 句.*朗读.*本机.*生成方案和预算/s)
  await page.settle(() => store.set({ backend: { ...backend, models: [] } }))
  await page.click('发送配音计划')
  expect(prompt).not.toHaveBeenCalled()
  await page.click('返回')
  await page.settle(() => store.set({ backend }))
  await page.click('核对配音计划')
  const { principal } = store.state
  await page.settle(() => store.set({ principal: { ...principal, scopes: ['view', 'edit', 'own'] } }))
  await page.click('发送配音计划')
  expect(page.text()).toContain('没有生成权限')
  expect(prompt).not.toHaveBeenCalled()
  await page.settle(() => store.set({ principal }))
  await page.click('发送配音计划')
  const sent = prompt.mock.calls[0]![0]
  expect(reviewed).toContain(sent)
  expect(sent).toContain('propose_plan')
  expect(sent).toContain('风终于停了。')
  expect(sent).not.toMatch(/个人草稿|门开了。/)
  expect(store.state).toMatchObject({ openAgent: true, agentDraft: '个人草稿', agentPrompts: [{ text: sent, turn: 'turn' }] })
  expect(assist).not.toHaveBeenCalled()
})
