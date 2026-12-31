import type { BackendInfo } from '@picreation/kernel/shared/api'
import { emptyEpisode } from '@picreation/kernel/shared/film'
import { defaultPreferences } from '@picreation/kernel/shared/prefs'
import { emptyCut, type Cut } from '@picreation/kernel/shared/timeline'
import { afterEach, expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { openProject } from '../fakeProject'
import type { StudioTab } from './productionJob'
import { useFilm } from './project'
import { StudioDialogue, StudioRoles } from './StudioVoice'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))
afterEach(() => vi.restoreAllMocks())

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
  models: [
    {
      id: 'speech',
      name: '朗读',
      tiers: [],
      backend: 'local',
      capabilities: ['text-to-speech'],
      fields: [
        {
          id: 'voice',
          title: '音色',
          field: {
            type: 'choice',
            title: '音色',
            options: [
              { value: 'lin', title: '林' },
              { value: 'lu', title: '陆' },
            ],
          },
        },
      ],
    },
  ],
}
const roles = [
  { speaker: '林', model: 'speech', voice: 'lin' },
  { speaker: '陆', model: 'speech', voice: 'lu' },
]
const cut: Cut = {
  ...emptyCut('rough'),
  clips: [
    {
      id: 'scene',
      name: '巷口',
      frames: 72,
      speed: 1,
      inFrame: 0,
      fit: 'cover',
      transition: 'cut',
      transitionFrames: 0,
      volume: 1,
      source: { name: '原画', kind: 'video', asset: `${'a'.repeat(64)}.mp4`, duration: 3 },
    },
  ],
  sounds: [
    {
      id: 'reading',
      track: 'dialogue',
      start: 24,
      frames: 48,
      inFrame: 12,
      volume: 1,
      fadeIn: 0,
      fadeOut: 0,
      source: { name: '配音', kind: 'audio', asset: `${'b'.repeat(64)}.wav`, duration: 3 },
    },
  ],
  captions: [
    { id: 'out', text: '不在范围内', start: 80, frames: 12 },
    { id: 'second', text: '陆：来了', start: 48, frames: 24 },
    { id: 'first', text: '林：慢点', start: ['reading', 0], frames: 24, animation: { type: 'highlight' } },
  ],
  cast: roles,
}
const box: StudioTab['box'] = [0.2, 0.4, 0.5, 0.6]
type Options = Partial<Pick<StudioTab, 'selectedIds' | 'cut' | 'blocked' | 'box' | 'frame' | 'busy' | 'readOnly' | 'range'>>
const StudioVoice = (view: Parameters<typeof StudioRoles>[0]) => (
  <>
    <StudioRoles {...view} />
    <StudioDialogue {...view} />
  </>
)

function open(initial: Options = {}) {
  const { store } = openProject([], undefined, {
    backend,
    project: { dir: '/projects/story', name: '故事' },
    principal: { id: 'user', scopes: ['view', 'edit', 'own', 'run'] },
    preferences: defaultPreferences('1'),
  })
  const episode = emptyEpisode('ep', '本集')
  const other = { ...emptyEpisode('other', '上集'), cuts: [{ ...emptyCut('last'), cast: roles }], activeCut: 'last' }
  const propose = vi.fn<StudioTab['propose']>()
  const ask = vi.fn<StudioTab['ask']>()
  const onSeek = vi.fn<StudioTab['onSeek']>()
  const onBox = vi.fn()
  function Page(props: Options) {
    const editor = useFilm(store)
    return (
      <StudioVoice
        {...{ store, episode, cut, propose, ask, onSeek, onBox }}
        editor={{ ...editor, film: { ...editor.film, episodes: [episode, other] } }}
        selectedIds={['second', 'first']}
        frame={36}
        readOnly={false}
        media={[]}
        busy={false}
        onRange={vi.fn()}
        onZoom={vi.fn()}
        onHandoff={vi.fn()}
        onInspect={vi.fn()}
        present={vi.fn()}
        task={vi.fn()}
        {...initial}
        {...props}
      />
    )
  }
  const page = mount(<Page />)
  const choose = (label: string, value: string) => page.fire('change', label, {}, { value })
  return { store, page, propose, ask, onSeek, onBox, choose, show: (next: Options) => page.show(<Page {...next} />) }
}

it('saves the selected speaker without generating and explains unavailable acting controls', async () => {
  const { page, choose, ask, propose } = open({ blocked: '小派未登录', cut: { ...cut, cast: [] } })
  await choose('配音模型', 'speech')
  await choose('角色音色', 'lin')
  await page.type('角色表演情绪', '惊讶')
  await page.type('角色语速', '1.1')
  await page.type('角色气声', '0.4')
  await page.click('预览角色设定')
  expect(propose).not.toHaveBeenCalled()
  await page.type('角色停顿（毫秒）', '300')
  expect(page.text()).toContain('情绪仅作备注')
  expect(page.text()).toContain('配音后处理')
  await page.click('预览角色设定')
  expect(propose).toHaveBeenCalledWith({
    type: 'performanceVoice',
    action: 'cast',
    roles: [{ speaker: '林', model: 'speech', voice: 'lin', emotion: '惊讶', speed: 1.1, pauseMs: 300, breath: 0.4 }],
  })
  await page.click('核对配音计划')
  expect(ask).not.toHaveBeenCalled()
})

it('copies from the specified cut without replacing namesakes unless explicitly requested', async () => {
  const { page, choose, propose } = open({ cut: { ...cut, cast: [roles[0]!] } })
  await choose('音色表来源', 'other')
  await page.click('预览沿用音色表')
  const operation = { type: 'performanceVoice', action: 'inherit', episodeId: 'other', cutId: 'last' }
  expect(propose).toHaveBeenLastCalledWith(operation)
  await page.fire('click', '替换同名角色', {}, { type: 'checkbox', checked: true })
  await page.click('预览沿用音色表')
  expect(propose).toHaveBeenLastCalledWith({ ...operation, overwrite: true })
  await page.click('移除设定')
  expect(propose).toHaveBeenLastCalledWith({ type: 'performanceVoice', action: 'remove', speaker: '林' })
})

it('hands the consent screen only the selected public cues in cut order and blocks a lost speech model', async () => {
  const { page, ask, propose, store } = open()
  await page.click('核对配音计划')
  const [plan] = ask.mock.calls[0]!
  expect(plan).toMatch(/read_cut.*prepare_cut_voice.*propose_plan.*获批.*generate.*wait_for_run/s)
  expect(plan).not.toMatch(/慢点|来了|不在范围内|\.wav|\.mp4/)
  expect(JSON.parse(plan.split('\n').at(-1)!)).toMatchObject({
    prepare_cut_voice: { episodeId: 'ep', cutId: 'rough', rev: 0, lines: [{ cue: 'first' }, { cue: 'second' }] },
    groups: [{ name: '朗读', location: '本机', count: 2 }],
  })
  expect(propose).not.toHaveBeenCalled()
  await page.settle(() => store.set({ backend: { ...backend, models: [] } }))
  await page.click('核对配音计划')
  expect(ask).toHaveBeenCalledTimes(1)
})

it('splits at the current absolute dialogue frame and refuses more than half a recording of silence', async () => {
  const { page, propose, show } = open()
  await page.type('对白停顿（毫秒）', '1001')
  await page.click('预览停顿')
  expect(propose).not.toHaveBeenCalled()
  await page.type('对白停顿（毫秒）', '500')
  await page.type('对白气声', '0.35')
  await page.click('预览停顿')
  expect(propose).toHaveBeenCalledWith({ type: 'performanceVoice', action: 'phrase', id: 'reading', at: 36, pauseMs: 500, breath: 0.35 })
  show({ frame: 72 })
  await page.click('预览停顿')
  expect(propose).toHaveBeenCalledTimes(1)
})

it('requires a first-frame mouth box and discloses partial audio coverage without enabling protected video', async () => {
  const { page, propose, onSeek, onBox, show } = open({ selectedIds: ['scene', 'reading'], box })
  await page.click('预览口型同步')
  expect(propose).not.toHaveBeenCalled()
  await page.click('定位视频首帧')
  expect(onSeek).toHaveBeenCalledWith(0)
  show({ frame: 0, box: undefined })
  await page.click('框选嘴部')
  expect(onBox).toHaveBeenCalledOnce()
  await page.click('预览口型同步')
  expect(propose).not.toHaveBeenCalled()
  show({ frame: 0 })
  expect(page.text()).toContain('重叠 48 / 72 帧')
  await page.type('口型变形强度', '0.6')
  await page.click('预览口型同步')
  expect(propose).not.toHaveBeenCalled()
  await page.fire('click', '确认口型授权', {}, { type: 'checkbox', checked: true })
  await page.click('预览口型同步')
  expect(propose).toHaveBeenCalledWith({ type: 'lipSync', id: 'scene', audio: 'reading', box, strength: 0.6 })
  show({ frame: 0, box: [0.4, 0.4, 0.7, 0.6] })
  await page.click('预览口型同步')
  expect(propose).toHaveBeenCalledTimes(1)
  show({ frame: 0, cut: { ...cut, clips: [{ ...cut.clips[0]!, protected: true }] } })
  await page.click('预览口型同步')
  expect(propose).toHaveBeenCalledTimes(1)
})

it('reads the exact file without its path, applies only selected cues, and sends sound only for the untrimmed source clock', async () => {
  const { page, choose, propose, ask } = open()
  const text = '[{"word":"慢","start":0.58,"end":0.92}]\n'
  await page.fire('change', '逐字时间戳文件', {}, { type: 'file', files: [new File([text], '词时.json')] })
  expect(page.valueOf('逐字时间戳内容')).toBe(text)
  expect(propose).not.toHaveBeenCalled()
  await choose('时间基准', 'source')
  await choose('字幕声音来源', 'reading')
  await page.click('预览逐字字幕')
  const operation = { type: 'alignWords', action: 'timestamps', captions: ['first', 'second'], text }
  expect(propose).toHaveBeenLastCalledWith({ ...operation, clock: 'source', sound: 'reading' })
  await choose('时间基准', 'cut')
  await page.click('预览逐字字幕')
  expect(propose).toHaveBeenLastCalledWith({ ...operation, clock: 'cut' })
  expect(ask).not.toHaveBeenCalled()
})

it('does not reuse a stale timestamp file after a paste, oversize read, or invalid UTF-8', async () => {
  const { page, propose } = open()
  const delayed = Promise.withResolvers<ArrayBuffer>()
  const read = (file: object) => page.fire('change', '逐字时间戳文件', {}, { type: 'file', files: [file] })
  await read({ name: 'slow.vtt', size: 100, arrayBuffer: () => delayed.promise })
  const text = '1\n00:00:01,000 --> 00:00:01,300\n慢'
  await page.type('逐字时间戳内容', text)
  await page.settle(() => delayed.resolve(new TextEncoder().encode('旧内容').buffer))
  await page.click('预览逐字字幕')
  expect(propose).toHaveBeenCalledWith(expect.objectContaining({ text }))
  await read(new File([new Uint8Array([0xff])], '错误.json'))
  expect(page.text()).toContain('无法读取文件')
  await page.click('预览逐字字幕')
  await read({ name: '大文件.vtt', size: 2_000_000 })
  expect(page.text()).toContain('时间戳文件过大')
  await page.click('预览逐字字幕')
  expect(propose).toHaveBeenCalledTimes(1)
})

it('keeps a prepared cue selection while seeking and reports incomplete source overlap before preview', async () => {
  const { page, show, choose, propose } = open({ selectedIds: [], frame: 36 })
  await choose('逐字时间来源', 'speech')
  await choose('字幕声音来源', 'reading')
  show({ frame: 55 })
  await page.click('预览逐字字幕')
  expect(propose).toHaveBeenCalledWith({ type: 'alignWords', action: 'speech', sound: 'reading', captions: ['first'] })
  await page.click('全选字幕')
  expect(page.text()).toContain('与声音重叠 2/3 条')
  await page.click('预览逐字字幕')
  expect(propose).toHaveBeenLastCalledWith({ type: 'alignWords', action: 'speech', sound: 'reading', captions: ['first', 'second', 'out'] })
})

it('keeps recognition, estimates and removal separate and blocks locked caption edits', async () => {
  const { page, choose, propose, show, ask } = open({ selectedIds: ['first'] })
  await choose('逐字时间来源', 'speech')
  await choose('字幕声音来源', 'reading')
  expect(page.text()).toContain('不识别台词')
  await page.click('预览逐字字幕')
  const base = { type: 'alignWords', captions: ['first'] }
  expect(propose).toHaveBeenLastCalledWith({ ...base, action: 'speech', sound: 'reading' })
  await choose('逐字时间来源', 'whisper')
  await choose('识别语言', 'zh')
  await page.click('预览逐字字幕')
  expect(propose).toHaveBeenLastCalledWith({ ...base, action: 'whisper', language: 'zh', sound: 'reading' })
  await choose('逐字时间来源', 'clear')
  await page.click('预览清除高亮')
  expect(propose).toHaveBeenLastCalledWith({ ...base, action: 'clear' })
  show({ cut: { ...cut, locked: ['captions'] } })
  await page.click('预览清除高亮')
  expect(propose).toHaveBeenCalledTimes(3)
  expect(ask).not.toHaveBeenCalled()
})
