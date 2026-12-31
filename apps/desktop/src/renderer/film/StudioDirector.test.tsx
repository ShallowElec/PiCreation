import { act } from 'react'
import type { AgentProvider } from '@picreation/kernel/shared/agent'
import type { MediaEntry } from '@picreation/kernel/shared/filmCreation'
import { refOf } from '@picreation/kernel/shared/creationMedia'
import type { DirectionResult } from '@picreation/kernel/shared/directionEvidence'
import { emptyEpisode } from '@picreation/kernel/shared/film'
import { storedCut } from '@picreation/kernel/shared/followCut'
import { NOTHING_OFFERED } from '@picreation/kernel/shared/image'
import { defaultPreferences } from '@picreation/kernel/shared/prefs'
import { emptyCut, type Cut, type FilmSource } from '@picreation/kernel/shared/timeline'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { openProject } from '../fakeProject'
import { makePicture } from './assemble'
import type { StudioTab } from './productionJob'
import { useFilm } from './project'
import { StudioDirector } from './StudioDirector'

const newWindow = vi.hoisted(() => {
  const reset = () => vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  reset()
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  return reset
})
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))
afterEach(() => {
  vi.restoreAllMocks()
  // A film writer listens for composition events for the lifetime of its page.
  newWindow()
})

const provider: AgentProvider = {
  id: 'coast',
  name: '海风',
  auth: ['api_key'],
  loggedIn: 'api_key',
  billing: 'metered',
  latest: 'eye',
  models: ['eye', 'other'],
}
const entry = (source: FilmSource): MediaEntry => ({ ref: refOf(source.asset), source, uses: [], description: '' })
const video = entry({ kind: 'video', asset: `${'e'.repeat(64)}.mp4`, name: '潮汐', duration: 20 })
const still = entry({ kind: 'image', asset: `${'f'.repeat(64)}.png`, name: '堤岸' })
const cut: Cut = {
  ...emptyCut('v', '粗剪'),
  clips: ['a', 'b', 'c'].map((id) => ({ ...makePicture(24, { kind: 'video', asset: `${id.repeat(64)}.mp4`, name: id, duration: 4 }), id })),
  memory: [{ key: '灯光', value: '冷' }],
  captions: [
    { id: 'before', start: 0, frames: 24, text: '未入选台词' },
    { id: 'line', start: 96, frames: 24, text: '雨停了。' },
  ],
}
const range = { start: 96, end: 192 }
const result: DirectionResult = {
  findings: [],
  points: [],
  notices: [],
  evidence: [
    {
      item: 'b',
      frame: 96,
      second: 0,
      ref: refOf(cut.clips[1]!.source!.asset),
      beat: 'climax',
      role: 'reaction',
      size: 'close',
      emotion: '警觉',
      energy: 90,
      acting: 88,
      plot: 75,
      continuity: 70,
      lens: '中焦',
      framing: '侧脸',
      reason: '听见脚步',
    },
  ],
}

function open() {
  const { store, saves } = openProject([], undefined, {
    principal: { id: 'alice', scopes: ['view', 'edit', 'own', 'run'] },
    project: { dir: '/projects/coast', name: '潮汐' },
    backend: NOTHING_OFFERED,
    preferences: defaultPreferences('1'),
  })
  const previous = {
    ...emptyEpisode('previous', '前集'),
    cuts: [
      {
        ...emptyCut('v', '初版'),
        memory: [
          { key: '灯光', value: '暖' },
          { key: '天气', value: '雨' },
        ],
      },
    ],
    activeCut: 'v',
  }
  const agent = (latest: string) => ({ providers: [{ ...provider, latest }], running: [], receipts: [] })
  store.set({ workspace: 'edit', agent: agent('eye') })
  const send = vi.spyOn(api, 'agentDirection').mockResolvedValue(result)
  const cancel = vi.spyOn(api, 'agentDirectionAbort').mockResolvedValue(undefined)
  const props = {
    store,
    cut,
    range,
    selectedIds: ['b'],
    frame: 10,
    media: [video, still],
    busy: false,
    readOnly: false,
    onRange: vi.fn(),
    onZoom: vi.fn(),
    onInspect: vi.fn(),
    onHandoff: vi.fn(),
    onSeek: vi.fn(),
    present: vi.fn(),
    ask: vi.fn<StudioTab['ask']>(),
    propose: vi.fn<StudioTab['propose']>(),
    task: vi.fn<StudioTab['task']>(),
  }
  function Page(overrides: Partial<Pick<StudioTab, 'cut' | 'range' | 'media' | 'readOnly' | 'selectedIds'>>) {
    const editor = useFilm(store)
    const value = overrides.cut ?? cut
    const episode = { ...emptyEpisode('ep', '海边'), activeCut: value.id, cuts: [storedCut(value)] }
    const film = { ...editor.film, episodes: [previous, episode], activeEpisode: episode.id }
    return <StudioDirector {...props} {...overrides} episode={episode} editor={{ ...editor, film }} />
  }
  const page = mount(<Page />)
  const choose = (label: string, value: string) => page.fire('change', label, {}, { value })
  const check = (label: string) => page.fire('click', label, {}, { type: 'checkbox', checked: true })
  const switchModel = () => page.settle(() => store.set({ agent: agent('other') }))
  return { page, Page, choose, check, switchModel, send, cancel, saves, ...props }
}

it('keeps whole-source detection independent of the marked edit and refuses to split a span shorter than its target', async () => {
  const { page, Page, propose, task } = open()
  page.show(<Page cut={emptyCut('v')} range={undefined} />)
  await page.type('最短镜头（帧）', '1.5')
  await page.click('本地预览拆镜')
  await page.type('最短镜头（帧）', '6')
  await page.type('切换阈值', '0.21')
  await page.click('本地预览拆镜')
  page.show(<Page cut={{ ...cut, locked: ['picture'] }} />)
  await page.click('本地预览拆镜')
  await page.type('每条目标时长（秒）', '4')
  await page.click('预览短片版本')
  await page.type('每条目标时长（秒）', '1.5')
  await page.click('预览短片版本')
  expect(propose.mock.calls).toEqual([
    [{ type: 'breakdown', action: 'shots', ref: video.ref, threshold: 0.21, minFrames: 6 }],
    [{ type: 'breakdown', action: 'shorts', range, seconds: 1.5 }],
  ])
  expect(task).not.toHaveBeenCalled()
})

it('preserves zero intensity and per-shot direction across previews without turning an alternate into a live edit', async () => {
  const { page, choose, check, propose, task, onSeek } = open()
  await page.click('定位提示镜头')
  expect(onSeek).toHaveBeenCalledWith(96)
  await choose('叙事位置', 'climax')
  await choose('情绪强度', '0')
  await page.type('镜头情绪', '惊讶')
  await choose('静音插镜', still.ref)
  await check('标记叙事问题')
  await page.click('分析叙事与情绪')
  await page.type('导演意图', '  反应留白  ')
  await choose('导演风格', 'lyrical')
  await page.click('预览导演剪辑')
  await choose('导演方案应用方式', 'new')
  await page.type('悬疑版名称', '粗剪')
  await page.click('预览对照版本')
  await page.type('悬疑版名称', '回忆')
  await page.click('预览对照版本')
  const cues = [{ id: 'b', beat: 'climax', emotion: '惊讶', intensity: 0, insert: { ref: still.ref } }]
  const edits = { type: 'director', timing: true, camera: true, music: true, cues }
  expect(propose.mock.calls).toEqual([
    [{ type: 'director', action: 'analyze', cues, review: true }],
    [{ ...edits, action: 'direct', note: '反应留白', style: 'lyrical' }],
    [
      {
        ...edits,
        action: 'alternatives',
        variants: [
          { name: '回忆', style: 'suspense', note: '反应留白' },
          { name: '抒情版', style: 'lyrical', note: '反应留白' },
        ],
      },
    ],
  ])
  expect(task).not.toHaveBeenCalled()
})

it('reads back pacing and the whole-cut shot number without widening the marked edit or sending media', async () => {
  const { page, propose, ask, send, saves } = open()
  await page.type('导演意图', '  节奏紧凑，保留第二镜  ')
  expect(page.text()).toContain('本地识别：收紧节奏 · 第 2 镜必须保留')
  await page.click('本地预览意图剪辑')
  expect(propose).toHaveBeenCalledExactlyOnceWith({ type: 'directionPlan', intent: '节奏紧凑，保留第二镜', range })
  expect(ask).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
  expect(saves).not.toHaveBeenCalled()
})

it('retains assigned roles by shot when the selection changes and refuses to drop a constraint outside the new scope', async () => {
  const { page, Page, choose, check, propose } = open()
  page.show(<Page range={undefined} selectedIds={['b', 'a']} />)
  await check('仅限选中镜头')
  await choose('蒙太奇方式', 'reaction')
  await choose('编排镜头', 'a')
  await choose('编排角色', 'reveal')
  await choose('创作约束', 'keep')
  await choose('编排镜头', 'b')
  await choose('编排角色', 'reaction')
  await page.type('最早揭晓（帧）', '95.5')
  await page.click('本地预览意图剪辑')
  await page.type('最早揭晓（帧）', '96')
  await page.click('本地预览意图剪辑')
  page.show(<Page range={undefined} selectedIds={['b', 'c']} />)
  expect(page.text()).toContain('第 1 镜 · 范围外')
  await page.click('本地预览意图剪辑')
  expect(propose).toHaveBeenCalledExactlyOnceWith({
    type: 'directionPlan',
    strategy: 'reaction',
    ids: ['a', 'b'],
    keep: ['a'],
    revealAfter: 96,
    roles: [
      { id: 'a', role: 'reveal' },
      { id: 'b', role: 'reaction' },
    ],
  })
})

it('does not execute a recognized fragment of an ambiguous instruction and offers only an explicit scoped request to the agent', async () => {
  const { page, choose, propose, ask, send } = open()
  await page.type('导演意图', '节奏紧凑，别让观众猜到是谁')
  await choose('创作约束', 'freeze')
  expect(page.text()).toContain('本地未能识别第 2 条要求')
  await page.click('本地预览意图剪辑')
  expect(propose).not.toHaveBeenCalled()
  expect(ask).not.toHaveBeenCalled()
  await page.click('请小派解读')
  expect(ask).toHaveBeenCalledOnce()
  const text = ask.mock.calls[0]![0]
  expect(text).toContain('apply:false')
  expect(text).toContain('别让观众猜到是谁')
  expect(text).toContain('"freeze":["b"]')
  expect(text).toContain('"range":{"start":96,"end":192}')
  expect(text).not.toMatch(/雨停了|未入选台词|海边|\.mp4/)
  expect(send).not.toHaveBeenCalled()
})

it('explains contradictory shot assignments and can clear just the role without losing the exclusion', async () => {
  const { page, choose, propose } = open()
  await choose('创作范围', 'all')
  await choose('编排角色', 'insert')
  await choose('创作约束', 'forbid')
  await page.click('本地预览意图剪辑')
  expect(page.text()).toContain('禁止出现的镜头不能参与编排')
  await choose('编排角色', '')
  await page.click('本地预览意图剪辑')
  expect(propose).toHaveBeenCalledExactlyOnceWith({ type: 'directionPlan', forbid: ['b'] })
})

it('keeps same-named cuts in separate episodes distinct and discloses a conflicting memory before replacing it', async () => {
  const { page, choose, propose, saves } = open()
  await choose('记忆来源', JSON.stringify(['previous', 'v']))
  await choose('继承范围', '天气')
  await page.click('预览继承记忆')
  await choose('继承范围', '灯光')
  expect(page.text()).toContain('将覆盖同名记忆：灯光')
  await page.click('预览继承并覆盖同名记忆')
  await choose('本版记忆', '灯光')
  await page.type('记忆内容', '深蓝')
  expect(page.text()).toContain('将替换：冷')
  await page.click('预览替换记忆')
  await page.click('预览移除记忆')
  const source = { type: 'director', action: 'inherit', episodeId: 'previous', cutId: 'v' }
  expect(propose.mock.calls).toEqual([
    [{ ...source, keys: ['天气'] }],
    [{ ...source, keys: ['灯光'], replace: true }],
    [{ type: 'director', action: 'remember', entries: [{ key: '灯光', value: '深蓝' }], replace: true }],
    [{ type: 'director', action: 'forget', key: '灯光' }],
  ])
  expect(saves).not.toHaveBeenCalled()
})

it('compares explicit project takes locally without leaking them into reference style or another shot', async () => {
  const { page, Page, choose, propose, send } = open()
  await choose('添加候选 · 0/12', still.ref)
  await page.type('表演或情节要求', ' 迟疑 ')
  await page.click('本地比较')
  await page.click('预览优选替换')
  await choose('选片镜头', 'a')
  await page.click('预览优选替换')
  await choose('参考视频', video.ref)
  await page.click('预览风格匹配')
  page.show(<Page media={[still]} />)
  await page.click('预览风格匹配')
  const take = { type: 'selectTakes', id: 'b', refs: [still.ref], intent: '迟疑' }
  expect(propose.mock.calls).toEqual([
    [{ ...take, action: 'rank' }],
    [{ ...take, action: 'select' }],
    [{ type: 'matchStyle', action: 'apply', ref: video.ref, range }],
  ])
  expect(send).not.toHaveBeenCalled()
})

it('shows only approved words and reuses semantic evidence only within the inspected scope', async () => {
  const { page, Page, check, task, send, propose } = open()
  await page.click('小派看画面 · 联网')
  expect(page.text()).toContain('海风 · eye')
  expect(page.text()).toContain('00:00:04:00 – 00:00:07:23')
  expect(page.text()).not.toContain('雨停了。')
  await check('同时发送分镜与台词')
  expect(page.text()).toContain('雨停了。')
  expect(page.text()).not.toContain('未入选台词')
  expect(task).not.toHaveBeenCalled()
  await page.click('确认发送画面')
  await act(async () => {
    await task.mock.calls[0]![0](new AbortController().signal, vi.fn())
  })
  expect(send.mock.calls[0]?.[0]).toMatchObject({
    range,
    confirmed: true,
    provider: 'coast',
    model: 'eye',
    billing: 'metered',
    cap: { amount: 1, currency: 'USD' },
    maxCalls: 1,
    refs: [],
    script: true,
  })
  await page.click('分析叙事与情绪')
  page.show(<Page range={{ start: 0, end: 96 }} />)
  await page.click('分析叙事与情绪')
  expect(propose.mock.calls).toEqual([
    [{ type: 'director', action: 'analyze', review: false, evidence: result.evidence }],
    [{ type: 'director', action: 'analyze', review: false }],
  ])
  page.show(<Page />)
  await page.click('分析叙事与情绪')
  expect(propose).toHaveBeenLastCalledWith({ type: 'director', action: 'analyze', review: false, evidence: result.evidence })
  expect(send).toHaveBeenCalledTimes(1)
})

it('can inspect only complete pictures, and permits local diagnosis despite an unavailable visual request', async () => {
  const { page, Page, choose, task, propose } = open()
  const missing = { ...cut, clips: cut.clips.map((clip) => (clip.id === 'c' ? { ...clip, source: undefined } : clip)) }
  page.show(<Page cut={missing} />)
  await page.click('小派看画面 · 联网')
  expect(page.said()).toContain('确认发送画面')
  await page.click('返回')
  await choose('创作范围', 'all')
  await page.click('小派看画面 · 联网')
  expect(page.text()).toContain('所选镜头缺少画面')
  expect(page.said()).not.toContain('确认发送画面')
  await page.click('分析叙事与情绪')
  expect(propose).toHaveBeenCalledWith({ type: 'director', action: 'analyze', review: false })
  expect(task).not.toHaveBeenCalled()
})

it('rejects changed references or providers, even when the model changes while saving before dispatch', async () => {
  const { page, choose, task, send, switchModel } = open()
  await choose('参考视频', video.ref)
  await page.click('联网分析参考片与目标画面')
  await choose('参考视频', '')
  await page.click('确认发送画面')
  expect(task).not.toHaveBeenCalled()
  await page.click('小派看画面 · 联网')
  await page.click('确认发送画面')
  await switchModel()
  await expect(task.mock.calls[0]![0](new AbortController().signal, vi.fn())).rejects.toThrow('模型或费用设置已变更')
  expect(send).not.toHaveBeenCalled()
})

it('keeps full local narrative analysis available above the vision limit and consents to the shorter span only', async () => {
  const { page, Page, task, send, propose } = open()
  const long = { ...cut, clips: Array.from({ length: 125 }, (_, i) => ({ ...cut.clips[0]!, id: `shot-${i}` })) }
  page.show(<Page cut={long} range={undefined} />)
  expect(page.text()).toContain('本次联网最多看 124 镜')
  await page.click('小派看画面 · 联网')
  expect(page.said()).not.toContain('确认发送画面')
  await page.click('分析叙事与情绪')
  expect(propose).toHaveBeenCalledWith({ type: 'director', action: 'analyze', review: false })
  const span = { start: 96, end: 125 * 96 }
  page.show(<Page cut={long} range={span} />)
  await page.click('小派看画面 · 联网')
  expect(page.text()).toContain('仅发送上述范围内')
  await page.click('确认发送画面')
  await act(async () => {
    await task.mock.calls[0]![0](new AbortController().signal, vi.fn())
  })
  expect(send.mock.calls[0]?.[0]).toMatchObject({ range: span, maxCalls: 32, refs: [], script: false })
})

it('aborts the exact candidate request and discards evidence from a late reply', async () => {
  const { page, choose, task, send, cancel, propose } = open()
  const deferred = Promise.withResolvers<DirectionResult>()
  send.mockReturnValue(deferred.promise)
  await choose('添加候选 · 0/12', still.ref)
  await page.click('联网比较候选与相邻镜头')
  expect(page.text()).toContain('图片 · 堤岸')
  await page.click('确认发送画面')
  const controller = new AbortController()
  const pending = task.mock.calls[0]![0](controller.signal, vi.fn())
  const request = send.mock.calls[0]![0]
  expect(request).toMatchObject({ range: { start: 0, end: 288 }, refs: [still.ref], script: false })
  controller.abort()
  deferred.resolve(result)
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(cancel).toHaveBeenCalledWith(request.id)
  await page.click('本地比较')
  expect(propose).toHaveBeenCalledWith({ type: 'selectTakes', action: 'rank', id: 'b', refs: [still.ref] })
})
