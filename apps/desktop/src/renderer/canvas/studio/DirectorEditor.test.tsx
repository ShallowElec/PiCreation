import type { NodeRecord } from '@picreation/core'
import type { Session } from '@picreation/kernel/shared/api'
import { filmEdit, filmPlace, readFilm } from '@picreation/kernel/shared/film'
import { IMAGE, NOTHING_OFFERED } from '@picreation/kernel/shared/image'
import { newSetting, withReference } from '@picreation/kernel/shared/settingPictures'
import { storyShot } from '@picreation/kernel/shared/shotTable'
import { directorFrames, studioDefault, studioProblem, type Studio, type StudioMedia } from '@picreation/kernel/shared/studio'
import type { StudioSpec, StudioTool } from '@picreation/plugin-api'
import { useState } from 'react'
import { expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import { storyOf } from '../../storyboard/fakeStory'
import { DirectorEditor } from './DirectorEditor'
import { ReferenceEditor } from './ReferenceEditor'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const image = (key: string) => ({ kind: 'image' as const, asset: `${key.repeat(64)}.png`, width: 640, height: 480 })
const audio: StudioMedia = { kind: 'audio', asset: `${'f'.repeat(64)}.wav`, duration: 9, width: 320, height: 60 }
const video: StudioMedia = { kind: 'video', asset: `${'e'.repeat(64)}.mp4`, width: 640, height: 480, duration: 8, fps: 24 }
const [a, b, c] = [image('a'), image('b'), image('c')] as const
const card = (id: string, item: StudioMedia, shotId?: string): NodeRecord => ({
  id,
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: { name: id, shotId, recipe: null, results: [item], current: 0, size: 320 },
})

function open(studio: Studio, tool: StudioTool, nodes: Record<string, NodeRecord> = {}, prompt = '') {
  const session = {
    documentId: 'test',
    document: { nodes, edges: {} },
    project: { name: '渡口', dir: '/projects/river' },
    principal: { scopes: ['edit', 'view'] },
    backend: NOTHING_OFFERED,
    runs: [],
    rev: 0,
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  let current = { ...studio, prompt }
  function Editor() {
    const [draft, save] = useState(current)
    const set = (spec: StudioSpec, media = draft.media, text = draft.prompt) => {
      current = { spec, media, prompt: text }
      save(current)
    }
    const props = {
      store,
      tool,
      set,
      media: draft.media,
      prompt: draft.prompt,
      setPrompt: (text: string) => set(draft.spec, draft.media, text),
    }
    if (draft.spec.kind === 'direct') return <DirectorEditor {...props} spec={draft.spec} />
    if (draft.spec.kind === 'reference') return <ReferenceEditor {...props} spec={draft.spec} />
  }
  return {
    ...mount(<Editor />),
    draft: () => current,
    problem: () => studioProblem({ spec: current.spec, media: current.media }, tool, 'video'),
  }
}

it('orders the board by shots rather than canvas insertion, counts a shared boundary once and keeps audio last through moves and removal', async () => {
  const story = storyOf('first', '等船')
  story['story/episode-1']!.params.shots = [
    { ...storyShot('first', { action: '等船', duration: '1s', camera: '推进' }), held: true },
    { ...storyShot('middle', { action: '抬头', duration: '1.5s' }), held: true, imageIds: ['岸'] },
    storyShot('end', { action: '挥手', sound: '林夏：上船吧！' }),
  ]
  const page = open(
    { spec: { kind: 'direct', audio: true, segments: [] }, media: [a, audio] },
    { kind: 'direct', audio: true },
    { ...story, 船: card('船', c, 'end'), 岸: card('岸', b), 人: card('人', a, 'first') },
  )
  await page.click('用分镜图和台词替换序列')
  expect(page.draft().media).toEqual([a, b, c, audio])
  expect(page.valueOf('第 1 段提示词')).toContain('推进')
  expect(page.valueOf('第 2 段提示词')).toContain('林夏：上船吧！')
  expect(page.text()).toContain('成片 2.5 秒')
  expect(page.text()).toContain('还可用 1380 帧')
  await page.click('关键帧 2')
  await page.click('后移关键帧 2')
  expect(page.draft().media).toEqual([a, c, b, audio])
  await page.click('移除关键帧 3')
  expect(page.text()).toContain('成片 0.917 秒')
  expect(page.draft().media).toEqual([a, c, audio])
  expect(page.problem()).toBeNull()
})

it('applies long text-only shots within the one-minute budget without discarding a segment', async () => {
  const story = storyOf('first', '')
  story['story/episode-1']!.params.shots = Array.from({ length: 6 }, (_, i) =>
    storyShot(`s${i}`, { action: `向前走 ${i} 步`, duration: '20秒' }),
  )
  const page = open(
    { spec: { kind: 'direct', segments: Array.from({ length: 6 }, () => ({ frames: 22, prompt: '' })) }, media: [a, b, c, a, b, c, a] },
    { kind: 'direct', maxInputs: 7 },
    story,
  )
  await page.click('只套用时长和提示词')
  const { spec } = page.draft()
  if (spec.kind !== 'direct') throw new Error('Expected a directed sequence')
  expect(directorFrames(spec)).toBeLessThanOrEqual(1440)
  expect(page.valueOf('第 6 段提示词')).toContain('向前走 5 步')
  expect(page.said()).not.toContain('添加关键帧')
  expect(page.problem()).toBeNull()
})

it('inserts a bound portrait before video and audio, splits replies, and never gives a removed speaker’s line to the next portrait', async () => {
  const nodes = storyOf('s', '船靠岸', { camera: '跟拍', sound: '林夏：来啦！\n周宁：当心。\n旁白：起风了。', duration: '6s', held: true })
  const { film } = readFilm(nodes)
  const actor = withReference(newSetting('lin', 'character', '林夏', 'v1', 0), { ...b, name: '林夏' }, true)
  const episode = { ...film.episodes[0]!, shots: [{ id: 's', references: [{ entityId: 'lin', revisionId: 'v1' }] }] }
  const { put } = filmEdit(film, { ...film, episodes: [episode], entities: [actor] }, nodes, 1)
  for (const { id, params } of put) nodes[id] = { id, type: filmPlace(id)!.type, params, position: { x: 0, y: 0 } }
  const page = open(
    {
      spec: {
        kind: 'reference',
        subjects: ['周宁', '动作', '音色'].map((role, index) => ({ index, role })),
        seconds: 5,
        shots: [{ start: 0, end: 5, camera: '固定', action: '' }],
      },
      media: [a, video, audio],
    },
    { kind: 'reference', video: true, audio: true },
    nodes,
  )
  await page.click('连同 1 张角色图导入')
  expect(page.draft()).toMatchObject({
    media: [a, b, video, audio],
    prompt: '船靠岸',
    spec: {
      seconds: 6,
      shots: [
        { start: 0, end: 2, camera: '跟拍', speaker: 1, dialogue: '来啦！' },
        { start: 2, end: 4, speaker: 0, dialogue: '当心。' },
        { start: 4, end: 6, dialogue: '旁白：起风了。' },
      ],
    },
  })
  await page.click('移除图片 1')
  expect(page.draft()).toMatchObject({
    media: [b, video, audio],
    spec: {
      subjects: [
        { index: 0, role: '林夏' },
        { index: 1, role: '动作' },
        { index: 2, role: '音色' },
      ],
    },
  })
  const { spec } = page.draft()
  if (spec.kind !== 'reference') throw new Error('Expected reference shots')
  expect(spec.shots[0]!.speaker).toBe(0)
  expect(spec.shots[1]!.speaker).toBeUndefined()
  expect(page.valueOf('镜头 2 台词')).toBe('周宁：当心。')
  expect(page.problem()).toBeNull()
})

it('flags overlaps at the edited shot, accepts a gap, and offers only installed reference modes', async () => {
  const page = open(studioDefault('reference', a), { kind: 'reference' }, {}, '傍晚')
  expect(page.said()).not.toContain('添加声音参考')
  expect(page.said()).not.toContain('添加视频参考')
  await page.type('镜头 1 动作', '开门')
  await page.click('添加镜头')
  await page.type('镜头 2 动作', '转身')
  await page.type('镜头 2 开始秒数', '4.5')
  expect(page.text()).toContain('与上镜重叠')
  expect(page.problem()).toContain('重叠')
  await page.type('镜头 2 开始秒数', '5.5')
  await page.fire('change', '镜头 2 运镜预设', {}, { value: '环绕主体' })
  expect(page.valueOf('镜头 2 运镜')).toBe('环绕主体')
  expect(page.problem()).toBeNull()
})

it('can add and replace real canvas frames without losing the draft directions', async () => {
  const page = open(studioDefault('direct', a), { kind: 'direct' }, { 桥: card('桥', b), 月: card('月', c) })
  await page.click('添加关键帧')
  await page.click('选择素材：桥')
  await page.type('第 1 段提示词', '向右横移')
  await page.click('更换关键帧 2')
  await page.click('选择素材：月')
  expect(page.draft().media).toEqual([a, c])
  expect(page.valueOf('第 1 段提示词')).toBe('向右横移')
  expect(page.problem()).toBeNull()
})
