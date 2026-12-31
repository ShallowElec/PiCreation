import type { AgentProvider } from '@picreation/kernel/shared/agent'
import type { BackendInfo } from '@picreation/kernel/shared/api'
import type { MediaEntry } from '@picreation/kernel/shared/filmCreation'
import { emptyEpisode } from '@picreation/kernel/shared/film'
import type { Box } from '@picreation/kernel/shared/finish'
import { defaultPreferences } from '@picreation/kernel/shared/prefs'
import { emptyCut, type Cut, type FilmClip, type SoundClip } from '@picreation/kernel/shared/timeline'
import { afterEach, expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { openProject } from '../fakeProject'
import { makePicture } from './assemble'
import type { StudioTab } from './productionJob'
import { StudioAudio, StudioEffects } from './StudioAudio'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
afterEach(() => vi.restoreAllMocks())

const take: MediaEntry = {
  ref: 'radio',
  description: '对白',
  uses: [],
  source: { kind: 'audio', name: '独立录音', asset: `${'e'.repeat(64)}.wav`, duration: 6 },
}
const room: MediaEntry = {
  ref: 'room',
  description: '海风',
  uses: [],
  source: { kind: 'video', name: '环境底声', asset: `${'f'.repeat(64)}.mp4`, duration: 4 },
}
const picture = (id: string): FilmClip => ({
  ...makePicture(24, { kind: 'video', name: `镜头 ${id}`, duration: 2, asset: `${id.repeat(64)}.mp4` }),
  id,
})
const radio: SoundClip = {
  id: 'radio',
  start: 36,
  frames: 48,
  inFrame: 8,
  volume: 1,
  track: 'dialogue',
  fadeIn: 0,
  fadeOut: 0,
  source: take.source,
}
const cut: Cut = {
  ...emptyCut('v'),
  clips: [picture('a'), { ...picture('b'), excluded: true }, picture('c')],
  sounds: [radio],
  captions: [{ id: 'secret', start: 60, frames: 12, text: '别把对白发出去' }],
}
const range = { start: 30, end: 85 }
const box: Box = [0.4, 0.1, 0.6, 0.5]
const provider: AgentProvider = {
  id: 'coast',
  name: '海风',
  auth: ['api_key'],
  loggedIn: 'api_key',
  billing: 'metered',
  models: ['eye'],
  latest: 'eye',
}
const backend: BackendInfo = {
  runsOn: {},
  backends: [
    {
      id: 'engine',
      name: '声音引擎',
      plugin: 'p',
      ready: true,
      offers: { controls: [], loras: [], vaes: [], samplers: [], schedulers: [] },
    },
  ],
  models: [{ id: 'fx', name: '拟音师', tiers: [], backend: 'engine', capabilities: ['video-to-audio'] }],
}

const Sounds = (view: Parameters<typeof StudioEffects>[0]) => (
  <>
    <StudioAudio {...view} />
    <StudioEffects {...view} />
  </>
)

function open(selectedIds = ['c', 'radio'], scopes = ['view', 'edit', 'own', 'run']) {
  const { store } = openProject([], undefined, {
    principal: { id: 'me', scopes },
    preferences: defaultPreferences('1'),
    backend,
    envs: [],
    contributions: {
      entries: [{ kind: 'editSteps', plugin: 'picreation.steps-video', id: 'soundtrack', enabled: true, data: { name: '音效' } }],
    },
  })
  store.set({ workspace: 'edit', agent: { providers: [provider], running: [], receipts: [] } })
  const props = {
    store,
    cut,
    range,
    episode: emptyEpisode('ep', '海边'),
    frame: 60,
    selectedIds,
    media: [take, room],
    busy: false,
    readOnly: false,
    onSeek: vi.fn(),
    onBox: vi.fn(),
    propose: vi.fn<StudioTab['propose']>(),
    ask: vi.fn<StudioTab['ask']>(),
  }
  const page = mount(<Sounds {...props} />)
  const choose = (label: string, value: string) => page.fire('change', label, {}, { value })
  const check = (label: string) => page.fire('click', label, {}, { type: 'checkbox', checked: true })
  return { props, page, choose, check }
}

it('keeps the guide fixed, distinguishes an edited take from its bin recording and never substitutes a deleted take', async () => {
  const { page, props, choose } = open()
  expect(page.text()).not.toContain('镜头 b')
  await page.click('定位声源')
  expect(props.onSeek).toHaveBeenCalledWith(48)
  await page.type('同步搜索范围（秒）', '301')
  await page.click('分析并预览同步')
  await page.type('同步搜索范围（秒）', '1.5')
  await page.click('分析并预览同步')
  await choose('待同步录音', 'ref:radio')
  await page.fire('error', '试听素材 独立录音')
  expect(page.text()).toContain('无法试听')
  await page.click('分析并预览同步')
  page.show(<Sounds {...props} media={[room]} />)
  await page.click('分析并预览同步')
  expect(props.propose.mock.calls).toEqual([
    [{ type: 'soundSync', action: 'align', reference: 'c', recording: { id: 'radio' }, maxOffsetSeconds: 1.5 }],
    [{ type: 'soundSync', action: 'align', reference: 'c', recording: { ref: 'radio' }, maxOffsetSeconds: 1.5 }],
  ])
})

it('uses the audible local clock, inserts keys in order and navigates them in programme time', async () => {
  const { page, props } = open(['radio'])
  await page.click('添加声像关键帧')
  await page.type('声像', '70')
  page.show(<Sounds {...props} frame={48} />)
  expect(page.valueOf('声像')).toBe('35')
  await page.type('距离', '25')
  await page.click('下一个声像关键帧')
  expect(props.onSeek).toHaveBeenCalledWith(60)
  await page.click('预览声场')
  expect(props.propose).toHaveBeenCalledWith({
    type: 'soundSync',
    action: 'spatial',
    id: 'radio',
    spatial: {
      pan: 0,
      distance: 0,
      keys: [
        { frame: 12, pan: 0.35, distance: 0.25 },
        { frame: 24, pan: 0.7, distance: 0 },
      ],
    },
  })
})

it('keeps the manual draft while exploring follow mode but drops it on source changes and never submits while blocked', async () => {
  const { page, props, choose } = open(['radio'])
  await page.type('声像', '-60')
  await page.click('跟随画面')
  await page.click('手动声像')
  for (const guard of [{ readOnly: true }, { busy: true }, { blocked: '未连接' }]) {
    page.show(<Sounds {...props} {...guard} />)
    await page.click('预览声场')
  }
  page.show(<Sounds {...props} />)
  await page.click('预览声场')
  await choose('时间线声源', 'id:c')
  await page.click('预览声场')
  expect(props.propose.mock.calls).toEqual([[{ type: 'soundSync', action: 'spatial', id: 'radio', spatial: { pan: -0.6, distance: 0 } }]])
})
it('binds subject tracking to the monitor frame and refuses a box outside the chosen picture', async () => {
  const { page, props, choose, check } = open(['radio'])
  await page.click('跟随画面')
  await choose('跟随画面', 'id:c')
  await check('跟踪选框主体')
  await page.click('框选发声主体')
  expect(props.onBox).toHaveBeenCalledOnce()
  await page.type('基准距离', '40')
  await page.click('预览声像跟随')
  page.show(<Sounds {...props} box={box} frame={40} />)
  await page.click('预览声像跟随')
  page.show(<Sounds {...props} box={box} />)
  await page.click('预览声像跟随')
  expect(props.propose.mock.calls).toEqual([
    [{ type: 'soundSync', action: 'follow', id: 'radio', picture: 'c', frame: 60, box, distance: 0.4 }],
  ])
})

it('offers local inspection without run permission but never writes stems, ambience files or moves a grouped recording', async () => {
  const { page, props } = open(undefined, ['view', 'own', 'edit'])
  page.show(<Sounds {...props} cut={{ ...cut, sounds: [{ ...radio, group: 'linked' }] }} />)
  await page.click('分析并预览同步')
  await page.click('离线模型')
  await page.click('预览分轨')
  await page.click('预览环境声')
  page.show(<Sounds {...props} cut={emptyCut('v')} />)
  await page.click('检查本地模型')
  expect(props.propose.mock.calls).toEqual([[{ type: 'separate', action: 'inspect' }]])
})

it('requires a separate local model choice, a live source and three audible unlocked stem tracks', async () => {
  const { page, props } = open(['c'])
  await page.click('预览分轨')
  await page.click('离线模型')
  await page.click('预览分轨')
  const detached: SoundClip = { id: 'own', start: ['c', 0, 'cut', 'own'], frames: 48, track: 'dialogue', volume: 1, fadeIn: 0, fadeOut: 0 }
  for (const edited of [
    { ...cut, muted: ['music'] },
    { ...cut, locked: ['effects'] },
    { ...cut, sounds: [detached] },
    { ...cut, clips: [picture('a'), { ...picture('c'), protected: true }] },
  ] satisfies Cut[]) {
    page.show(<Sounds {...props} cut={edited} />)
    await page.click('预览分轨')
  }
  expect(props.propose.mock.calls).toEqual([
    [{ type: 'separate', action: 'split', id: 'c', mode: 'cpu' }],
    [{ type: 'separate', action: 'split', id: 'c', mode: 'model' }],
  ])
  expect(props.ask).not.toHaveBeenCalled()
})

it('bounds foley to the marked portion of the shot and permits spotting, not placement, on a locked track', async () => {
  const { page, props, choose, check } = open()
  await page.type('动作提示', '  关门  ')
  await check('指定播放头为动作点')
  await choose('音效来源', 'ref:room')
  await page.type('拟音音量', '50')
  page.show(<Sounds {...props} frame={85} />)
  await page.click('预览拟音')
  page.show(<Sounds {...props} cut={{ ...cut, locked: ['effects'] }} />)
  await page.click('分析动作点')
  await page.click('预览拟音')
  page.show(<Sounds {...props} />)
  await page.click('预览拟音')
  const target = { type: 'foley', id: 'c', range: { start: 48, end: 85 }, cue: '关门', frame: 60, ref: 'room' }
  expect(props.propose.mock.calls).toEqual([[{ ...target, action: 'spot' }], [{ ...target, action: 'sync', volume: 0.5 }]])
  expect(props.ask).not.toHaveBeenCalled()
})

it('keeps room tone sources mutually exclusive, rejects invalid fades and does not auto-select after a source disappears', async () => {
  const { page, props, choose } = open()
  await page.type('环境声淡化（帧）', '1.5')
  await page.click('预览环境声')
  await page.type('环境声淡化（帧）', '8')
  await page.click('预览环境声')
  await choose('环境声来源', 'id:radio')
  await page.click('预览环境声')
  await choose('环境声来源', 'ref:room')
  await page.click('预览环境声')
  page.show(<Sounds {...props} media={[take]} />)
  await page.click('预览环境声')
  const fill = { type: 'foley', action: 'ambience', range, volume: 0.35, fade: 8 }
  expect(props.propose.mock.calls).toEqual([[fill], [{ ...fill, id: 'radio' }], [{ ...fill, ref: 'room' }]])
})

it('only opens consent for a selected provider and a scoped missing-effect plan, never the dialogue or file', async () => {
  const { page, props, choose } = open()
  await page.click('小派补齐缺失音效')
  await page.click('核对拟音生成计划')
  await choose('视频转音效模型', JSON.stringify(['fx', 'engine']))
  await page.type('动作提示', 'https://example.org/file')
  await page.click('核对拟音生成计划')
  await page.type('动作提示', '碰杯')
  await page.click('核对拟音生成计划')
  await page.settle(() => props.store.set({ backend: { ...backend, models: [] } }))
  await page.click('核对拟音生成计划')
  expect(props.ask).toHaveBeenCalledOnce()
  const text = props.ask.mock.calls[0]![0]
  const plan: unknown = JSON.parse(text.split('\n').at(-1)!)
  expect(plan).toMatchObject({
    model: 'fx',
    backend: 'engine',
    segment: { clip: 'c', range: { start: 0, end: 37 } },
    spot: { action: 'spot', cue: '碰杯', id: 'c', range: { start: 48, end: 85 } },
  })
  expect(text).toMatch(/edit_timeline.*place.*track:effects/)
  expect(text).toMatch(/edit_timeline.*mix.*spot\.volume/)
  expect(text).not.toMatch(/别把对白发出去|https:|[a-f]{64}/)
  expect(props.propose).not.toHaveBeenCalled()
})
