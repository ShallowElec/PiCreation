import type { BackendInfo } from '@picreation/kernel/shared/api'
import type { MediaEntry } from '@picreation/kernel/shared/filmCreation'
import { emptyEpisode } from '@picreation/kernel/shared/film'
import { emptyCut, type Cut } from '@picreation/kernel/shared/timeline'
import { afterEach, expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { openProject } from '../fakeProject'
import type { CreateTab } from './creationJob'
import { CreateVoice } from './CreateVoice'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
afterEach(() => vi.restoreAllMocks())

const cut: Cut = {
  ...emptyCut('rough'),
  captions: [
    { id: 'title', start: 0, frames: 24, text: '第一幕', lane: 1 },
    { id: 'a', start: 24, frames: 36, text: '等一下。' },
    { id: 'b', start: 72, frames: 24, text: '我在这。' },
    { id: 'c', start: 96, frames: 24, text: '不在本次配音范围。' },
  ],
}
const speech: BackendInfo = {
  runsOn: {},
  backends: [
    { id: 'local', name: '本机', plugin: 'p', ready: true, offers: { controls: [], loras: [], vaes: [], samplers: [], schedulers: [] } },
  ],
  models: [
    {
      id: 'reader',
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
              { value: 'auto', title: '自动' },
              { value: 'lin', title: '林' },
            ],
          },
        },
      ],
    },
  ],
}
const take: MediaEntry = {
  ref: 'take',
  description: '试音',
  uses: [],
  source: { name: '第二遍', kind: 'audio', duration: 1.5, asset: `${'a'.repeat(64)}.wav` },
}

function open(
  options: Partial<Pick<CreateTab, 'blocked' | 'media' | 'selectedIds' | 'cut'>> = {},
  backend: BackendInfo = { models: [], backends: [], runsOn: {} },
) {
  const { store } = openProject([], undefined, { backend })
  const props = {
    store,
    episode: emptyEpisode('episode', '海边'),
    cut,
    media: [],
    selectedIds: ['a', 'b'],
    frame: 24,
    busy: false,
    readOnly: false,
    onSeek: vi.fn(),
    propose: vi.fn<CreateTab['propose']>(),
    assist: vi.fn<CreateTab['assist']>(),
    ask: vi.fn<CreateTab['ask']>(),
    ...options,
  }
  return { props, page: mount(<CreateVoice {...props} />) }
}

it('sends only selected blank cues to translation, lets the editor correct the result, then previews just the chosen subtitles', async () => {
  const { props, page } = open()
  expect(page.text()).not.toContain('第一幕')
  await page.type('目标语言', ' 英语 ')
  await page.type('第 1 句译文', 'Wait.')
  expect(props.assist).not.toHaveBeenCalled()
  await page.click('翻译空白句')
  const [task, accept] = props.assist.mock.calls[0]!
  expect(task).toEqual({ type: 'translate', ids: ['b'], language: '英语' })
  await page.settle(() => accept({ type: 'translate', lines: [{ cue: 'b', text: 'Here.' }] }))
  expect(page.valueOf('第 2 句译文')).toBe('Here.')
  expect(props.propose).not.toHaveBeenCalled()
  await page.type('第 2 句译文', 'I am here.')
  await page.click('定位第 1 句')
  expect(props.onSeek).toHaveBeenCalledWith(24)
  expect(page.valueOf('第 1 句译文')).toBe('Wait.')
  await page.click('预览字幕')
  const subtitles = {
    type: 'localize',
    mode: 'bilingual',
    language: '英语',
    lines: [
      { cue: 'a', text: 'Wait.' },
      { cue: 'b', text: 'I am here.' },
    ],
  }
  expect(props.propose).toHaveBeenLastCalledWith(subtitles)
  await page.fire('change', '字幕方式', {}, { value: 'translated' })
  await page.click('预览字幕')
  expect(props.propose).toHaveBeenLastCalledWith({ ...subtitles, mode: 'translated' })
  expect(props.ask).not.toHaveBeenCalled()
})

it('maps finished takes without a provider and never leaks audio edits into a subtitle-only preview', async () => {
  const missing = { ...take, ref: 'unknown', source: { ...take.source, name: '未知时长', duration: undefined } }
  const { page, props } = open({ blocked: '未登录', selectedIds: ['a'], media: [take, missing] })
  await page.click('已有配音')
  expect(page.text()).not.toContain('未知时长')
  await page.fire('change', '第 1 句配音素材', {}, { value: 'take' })
  await page.fire('change', '时长处理', {}, { value: 'natural' })
  await page.click('静音原对白和画面原声')
  await page.type('第 1 句语速', '2.1')
  await page.click('预览配音')
  expect(props.propose).not.toHaveBeenCalled()
  await page.type('第 1 句语速', '1.25')
  await page.click('预览配音')
  const audio = { cue: 'a', audio: 'take', speed: 1.25 }
  expect(props.propose).toHaveBeenLastCalledWith({ type: 'localize', mode: 'voice', fit: 'natural', replaceAudio: true, lines: [audio] })
  await page.fire('change', '字幕方式', {}, { value: 'bilingual' })
  await page.type('第 1 句译文', 'Wait.')
  await page.click('预览配音')
  expect(props.propose).toHaveBeenLastCalledWith({
    type: 'localize',
    mode: 'bilingual',
    fit: 'natural',
    replaceAudio: true,
    lines: [{ ...audio, text: 'Wait.' }],
  })
  await page.click('仅字幕')
  await page.click('预览字幕')
  expect(props.propose).toHaveBeenLastCalledWith({ type: 'localize', mode: 'bilingual', lines: [{ cue: 'a', text: 'Wait.' }] })
  expect(props.ask).not.toHaveBeenCalled()
  expect(props.assist).not.toHaveBeenCalled()
})

it('keeps one voice per role and gives only the approved-scope dubbing plan to the host, not a generation request', async () => {
  const { page, props } = open({}, speech)
  await page.click('生成配音')
  await page.fire('change', '配音模型', {}, { value: 'reader' })
  expect(page.text()).toContain('情绪仅作表演备注')
  expect(page.text()).toContain('1.50 秒')
  await page.type('第 1 句角色', '林舟')
  await page.fire('change', '角色音色', {}, { value: 'lin' })
  await page.type('第 1 句情绪', '焦急')
  await page.type('第 1 句语速', '1.2')
  await page.type('第 1 句配音稿', '<停一下>')
  await page.click('定位第 2 句')
  await page.type('第 2 句角色', '林舟')
  expect(props.ask).not.toHaveBeenCalled()
  await page.click('核对配音计划')
  const [prompt, scope] = props.ask.mock.calls[0]!
  expect(scope).toBe('2 句 · 朗读 · 本机')
  expect(prompt).toMatch(/read_cut.*prepare_cut_voice.*propose_plan.*获批.*generate.*wait_for_run.*search_cut_media.*compose_cut/s)
  expect(prompt).not.toMatch(/<停一下>|不在本次配音范围|我在这/)
  expect(JSON.parse(prompt.split('\n').at(-1)!)).toMatchObject({
    prepare_cut_voice: {
      documentId: 'start 1',
      episodeId: 'episode',
      cutId: 'rough',
      rev: 0,
      model: 'reader',
      lines: [
        { cue: 'a', speaker: '林舟', voice: 'lin', text: '<停一下>', emotion: '焦急', speed: 1.2 },
        { cue: 'b', speaker: '林舟', voice: 'lin' },
      ],
    },
    localize: { mode: 'voice', fit: 'fit', replaceAudio: false },
  })
  expect(props.propose).not.toHaveBeenCalled()
})

it('will not send an oversized reading or silently move the same model to another backend', async () => {
  const { page, props } = open({ selectedIds: ['a'] }, speech)
  await page.click('生成配音')
  await page.fire('change', '配音模型', {}, { value: 'reader' })
  await page.type('第 1 句配音稿', '长'.repeat(3900))
  await page.click('核对配音计划')
  expect(page.text()).toContain('配音计划过长')
  await page.type('第 1 句配音稿', '停一下。')
  await page.settle(() =>
    props.store.set({
      backend: {
        runsOn: {},
        models: [{ ...speech.models[0]!, backend: 'other' }],
        backends: [{ ...speech.backends[0]!, id: 'other', name: '另一台' }],
      },
    }),
  )
  await page.click('核对配音计划')
  expect(props.ask).not.toHaveBeenCalled()
  expect(page.text()).toContain('运行位置已变更')
})

it('blocks missing speech models, obsolete takes and changed cue timings instead of substituting another target', async () => {
  const { page, props } = open({ media: [take], selectedIds: ['a'] })
  await page.click('生成配音')
  await page.click('核对配音计划')
  expect(props.ask).not.toHaveBeenCalled()
  expect(page.text()).toContain('没有可用的配音模型')
  await page.click('已有配音')
  await page.fire('change', '第 1 句配音素材', {}, { value: 'take' })
  page.show(<CreateVoice {...props} media={[]} />)
  await page.click('预览配音')
  expect(props.propose).not.toHaveBeenCalled()
  page.show(<CreateVoice {...props} cut={{ ...cut, captions: cut.captions.map((c) => ({ ...c, frames: 16 })) }} />)
  await page.click('预览配音')
  expect(props.propose).not.toHaveBeenCalled()
  expect(page.text()).toContain('对白已变更')
})
