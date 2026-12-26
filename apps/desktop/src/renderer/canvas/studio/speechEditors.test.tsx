import { defineCommand } from '@picreation/core'
import { activeCut, filmEdit, filmPlace, readFilm, type FilmEdit } from '@picreation/kernel/shared/film'
import { followCut } from '@picreation/kernel/shared/followCut'
import { defaultRecipe, IMAGE, NOTHING_OFFERED, type Result } from '@picreation/kernel/shared/image'
import { currentRevision, newSetting, revised } from '@picreation/kernel/shared/settingPictures'
import type { StudioMedia } from '@picreation/kernel/shared/studio'
import { playedCut } from '@picreation/kernel/shared/timeline'
import type { StudioData } from '@picreation/plugin-api'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { anyArgs, openProject } from '../../fakeProject'
import { startStudio } from './actions'
import { AlignEditor } from './AlignEditor'
import type { EditorProps } from './fields'
import { VoiceEditor } from './VoiceEditor'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
vi.mock(import('../../unsaved'), async (original) => (await import('../../fakeUnsaved')).forgetful(await original()))
afterEach(() => vi.restoreAllMocks())

const saveFilm = defineCommand({
  id: 'film.save',
  title: '编辑影片',
  effect: 'edit',
  about: { plumbing: 'a test' },
  args: anyArgs<FilmEdit>(),
  run(tx, { put, remove }) {
    for (const { id, params } of put) tx.put('nodes', { id, type: filmPlace(id)!.type, position: { x: 0, y: 0 }, params })
    for (const id of remove) tx.remove('nodes', id)
  },
})
const base = defaultRecipe({ model: '', tier: '', width: 640, height: 360, count: 1 }, NOTHING_OFFERED)
const audio = (id: string): StudioMedia => ({ asset: `${id.repeat(64)}.wav`, kind: 'audio', width: 1024, height: 256, duration: 3 })
const spec: EditorProps<'voice'>['spec'] = { kind: 'voice', language: 'zh', description: '温和的中低音' }
const align: EditorProps<'align'>['spec'] = { kind: 'align', language: 'zh', transcript: '船来了。' }
const video: StudioMedia = { asset: `${'a'.repeat(64)}.mp4`, kind: 'video', width: 640, height: 360, duration: 3, fps: 24 }
const take = (key: string, description: string, prompt: string): Result => ({
  ...audio(key),
  made: { inputs: [], recipe: { ...base, output: 'audio', prompt, creation: { studio: { spec: { ...spec, description }, media: [] } } } },
})
const aligned: Result = {
  ...audio('d'),
  studioData: {
    words: [
      { text: '船', start: 0, end: 0.5 },
      { text: '来', start: 0.5, end: 1, uncertain: true },
      { text: '了。', start: 1.25, end: 1.75 },
    ],
  },
  made: { inputs: [], recipe: { ...base, output: 'audio', creation: { studio: { spec: align, media: [video] } } } },
}
const card = (id: string, results: Result[]) => ({
  id,
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: { name: id, results, current: results.length - 1, recipe: results.at(-1)!.made!.recipe, size: 320, steps: [], outputs: {} },
})

function open(alignment = false) {
  const original = readFilm({}).film
  const actor = revised(newSetting('lin', 'voice', '林夏', 'v1', 1), { notes: '明亮的女声' })
  const episode = {
    ...original.episodes[0]!,
    story: {
      title: '渡口',
      script: '旁白：日出了。',
      shots: [
        {
          id: 'ship',
          number: '03',
          action: '靠岸',
          source: '',
          people: '林夏',
          scene: '',
          sound: '林夏：（笑）船来了。\n音效：汽笛',
          duration: '3s',
          references: '',
          imageIds: [],
        },
      ],
    },
    shots: [{ id: 'ship', references: [{ entityId: actor.id, revisionId: 'v1' }] }],
  }
  const project = { ...original, episodes: [episode], entities: [revised(actor, { notes: '低沉的女声' }, 'v2', 2)] }
  const { put } = filmEdit(original, project, {}, 2)
  const initial = {
    ...Object.fromEntries(put.map(({ id, params }) => [id, { id, params, position: { x: 0, y: 0 }, type: filmPlace(id)!.type }])),
    first: card('first', [take('b', '轻快', '你看。'), take('c', '缓慢', '日出了。')]),
    other: card('other', [take('e', '平静', '等我。')]),
    line: card('line', [aligned]),
  }
  const opened = openProject(
    [saveFilm],
    { nodes: initial, edges: {} },
    {
      project: { name: '渡口', dir: '/projects/river' },
      principal: { scopes: ['edit', 'view'] },
      backend: NOTHING_OFFERED,
    },
  )
  const { store, nodes } = opened
  const session = startStudio(store, { id: alignment ? 'line' : 'first' })
  if (!session?.id) throw new Error('Expected a recorded card')
  const start = session
  function Desk() {
    const [voice, design] = useState(spec)
    const [prompt, speak] = useState('回家吧。')
    const [review, correct] = useState<StudioData>()
    const [matching, match] = useState(alignment)
    const [text, transcript] = useState(align)
    if (matching)
      return (
        <AlignEditor
          store={store}
          tool={{ kind: 'align', audio: true, video: true }}
          spec={text}
          media={[video]}
          prompt=""
          setPrompt={speak}
          set={transcript}
          result={aligned}
          start={start}
          review={review}
          setReview={correct}
          voice={(prompt, language, description) => {
            speak(prompt)
            design({ ...spec, language, description: description ?? '' })
            match(false)
          }}
        />
      )
    return (
      <VoiceEditor
        store={store}
        tool={{ kind: 'voice' }}
        start={start}
        spec={voice}
        media={[]}
        prompt={prompt}
        setPrompt={speak}
        set={(spec, _media, text = prompt) => {
          design(spec)
          speak(text)
        }}
        align={(_, words, language) => {
          transcript({ ...align, transcript: words, language })
          match(true)
        }}
      />
    )
  }
  const read = () => readFilm(nodes()).film
  const played = () => {
    const e = read().episodes[0]!
    return playedCut(followCut({ nodes: nodes(), edges: {} }, e, activeCut(e), NOTHING_OFFERED))
  }
  return { ...opened, page: mount(<Desk />), read, played }
}

it('takes only the spoken line and the voice version its shot bound, then saves a reusable design without changing that binding', async () => {
  const { page, read } = open()
  await page.fire('change', '剧本与分镜', {}, { value: '0' })
  expect(page.valueOf('配音台词')).toBe('船来了。')
  expect(page.valueOf('声音描述')).toBe('明亮的女声')
  await page.type('声音描述', '沉稳轻柔')
  await page.click('保存声音新版本')
  expect(currentRevision(read().entities[0]!).notes).toBe('沉稳轻柔')
  expect(read().episodes[0]!.shots[0]!.references[0]?.revisionId).toBe('v1')
  await page.fire('change', '剧本与分镜', {}, { value: '1' })
  expect(page.valueOf('配音台词')).toBe('日出了。')
  await page.fire('change', '声音模板', {}, { value: 'role:2' })
  expect(page.valueOf('声音描述')).toBe('沉稳轻柔')
})

it('compares the old recording and another card, reuses just its design and puts the chosen take on the dialogue track', async () => {
  const { page, played } = open()
  await page.fire('change', '试听版本 A', {}, { value: 'first:0' })
  await page.fire('change', '试听版本 B', {}, { value: 'other:0' })
  expect(page.tagged('audio').map((a) => a.src)).toEqual([
    expect.stringContaining(audio('b').asset),
    expect.stringContaining(audio('e').asset),
  ])
  await page.click('沿用声音 A')
  expect([page.valueOf('配音台词'), page.valueOf('声音描述')]).toEqual(['回家吧。', '轻快'])
  await page.click('加入对白轨')
  expect(played().sounds).toMatchObject([{ source: { asset: audio('e').asset }, transcript: '等我。', track: 'dialogue' }])
  await page.click('对齐版本 B')
  expect(page.valueOf('对齐台词')).toBe('等我。')
})

it('replaces one dialogue line with a different take without changing its start or layering a second sound on it', async () => {
  const { page, played } = open()
  await page.type('时间线起点（秒）', '0.75')
  await page.click('加入对白轨')
  const existing = played().sounds[0]!
  await page.click('选用 B')
  await page.fire('change', '配音位置', {}, { value: existing.id })
  await page.click('替换对白')
  expect(played().sounds).toMatchObject([{ id: existing.id, start: 18, source: { asset: audio('b').asset }, transcript: '你看。' }])
})

it('carries a selected line and its pinned voice design into a fresh voice draft', async () => {
  const { page } = open(true)
  await page.click('第 3 词：了。')
  await page.click('选中整句')
  await page.click('重配选句')
  expect(page.valueOf('配音台词')).toBe('船来了。')
  expect(page.valueOf('声音描述')).toBe('明亮的女声')
})

it('keeps a disconnected visit from changing the film even after it reconnects', async () => {
  const { page, disconnect, connect, saves } = open()
  disconnect()
  connect()
  await page.click('加入对白轨')
  expect(page.text()).toContain('素材、剪辑或连接已更改')
  expect(saves).not.toHaveBeenCalled()
})

it('blocks a guessed stamp, seeks the words, then applies the corrected selection as a video cut with its captions in one save', async () => {
  const { page, played, saves } = open(true)
  await page.click('剪入并加字幕')
  expect(saves).not.toHaveBeenCalled()
  await page.fire('timeupdate', '对齐原视频', {}, { currentTime: 1.4 })
  const current = () => page.tagged('button').find((button) => String(button['aria-current']) === 'true')?.['aria-label']
  expect(current()).toBe('第 3 词：了。')
  await page.click('第 2 词：来')
  expect(current()).toBe('第 2 词：来')
  await page.type('开始时间（秒）', '0.25')
  await page.click('确认时间')
  expect(page.text()).toContain('请填写词语和有效的起止时间')
  await page.type('开始时间（秒）', '0.75')
  await page.type('词语', '到')
  await page.click('确认时间')
  await page.fire('click', '第 3 词：了。', { shiftKey: true })
  await page.click('剪入并加字幕')
  expect(saves).toHaveBeenCalledTimes(1)
  expect(played().clips.at(-1)).toMatchObject({ source: { asset: video.asset }, inFrame: 18, frames: 24 })
  expect(played().captions).toMatchObject([{ start: 72, frames: 24, text: '到了。' }])
  await page.click('重配选句')
  expect(page.valueOf('配音台词')).toBe('到了。')
})

it('will not append captions from a removed result after an incoming project edit', async () => {
  const { page, store, saves } = open(true)
  await page.click('第 1 词：船')
  const { doc } = store.state
  const { line: _removed, ...nodes } = doc.nodes
  await page.settle(() => store.set({ doc: { ...doc, nodes } }))
  await page.click('添加字幕')
  expect(saves).not.toHaveBeenCalled()
  expect(page.text()).toContain('素材、剪辑或连接已更改')
})
