import { emptyEpisode, filmEdit, filmPlace, readFilm, type Film } from '@picreation/kernel/shared/film'
import { storedCut } from '@picreation/kernel/shared/followCut'
import { emptyCut, type FilmClip } from '@picreation/kernel/shared/timeline'
import type { BackendInfo } from '@picreation/kernel/shared/api'
import { expect, it } from 'vitest'
import { clashName, clashValue } from './names'

const shot = (id: string, number = '') => {
  return { id, number, action: '', source: '', people: '', scene: '', sound: '', duration: '', references: '', imageIds: [] }
}
const source = { asset: `${'a'.repeat(64)}.mp4`, kind: 'video' as const, name: '海面', frames: 100, fps: 24 }
const clip: FilmClip = {
  id: 'c1',
  name: '海面',
  source,
  inFrame: 0,
  frames: 48,
  speed: 1,
  fit: 'cover',
  transition: 'cut',
  transitionFrames: 0,
  volume: 1,
}
const { source: _, ...ofShot } = clip
const { film } = readFilm({})
const backend = { models: [{ id: 'm', name: 'SDXL' }] } as unknown as BackendInfo
const episode = {
  ...emptyEpisode('episode-1', '第 1 集'),
  story: { title: '', script: '海面很静。', shots: [shot('s1'), shot('s2', '7')] },
  cuts: [
    storedCut({
      ...emptyCut('cut-1', '预告片'),
      clips: [clip, { ...ofShot, id: 'c2', shotId: 's2', follows: true }],
      overlays: [{ ...clip, source, id: 'top', start: 10, lane: 1 }],
      captions: [{ id: 'k1', start: 0, frames: 12, text: '雾来了' }],
    }),
  ],
}
const nodesOf = (stored: Film) =>
  Object.fromEntries(filmEdit(film, stored, {}, 1).put.map(({ id, params }) => [id, { id, type: filmPlace(id)!.type, params }]))
const nodes = { ...nodesOf({ ...film, episodes: [episode] }), p: { id: 'p', type: 'image', params: { name: '海边' } } }
const [story, cut] = ['story/episode-1', 'cut/episode-1/cut-1']

it.each<[string, path: string[], mine: unknown, theirs: unknown, [name: string, mine: string, theirs: string], base?: unknown]>([
  [story, ['script'], '海面起雾。', '', ['剧本', '海面起雾。', '空']],
  [story, ['title'], '码头', '灯塔', ['场景名称', '码头', '灯塔']],
  [story, ['shots', 's1', 'action'], '潮水退去', '潮水上涨', ['镜头 1 的画面', '潮水退去', '潮水上涨']],
  [story, ['shots', 's2'], undefined, { ...shot('s2'), action: '渡轮靠岸' }, ['镜头 7', '已删除', '渡轮靠岸']],
  [story, ['shots'], ['s2', 's1'], ['s1', 's2'], ['镜头顺序', '2、1', '1、2'], ['s1', 's2']],
  [story, ['shots', 's1', 'imageIds'], ['a', 'b'], [], ['镜头 1 的参考图', '2 张', '0 张']],
  [cut, ['name'], '粗剪', '精剪', ['剪辑「预告片」的名称', '粗剪', '精剪']],
  [cut, ['clips', 'c1', 'frames'], 24, 36, ['剪辑「预告片」的片段「海面」的时长', '24 帧', '36 帧']],
  [cut, ['clips', 'c2', 'trims', source.asset], 12, 30, ['剪辑「预告片」的片段「镜头 7」的源入', '12 帧', '30 帧']],
  [cut, ['clips', 'c1', 'volume'], 0.5, 0, ['剪辑「预告片」的片段「海面」的音量', '50%', '0%']],
  [cut, ['clips', 'c1', 'transition'], 'fade', 'dissolve', ['剪辑「预告片」的片段「海面」的转场', '淡入淡出', '叠化']],
  [cut, ['overlays', 'top', 'transform', 'opacity'], 0.25, 1, ['剪辑「预告片」的叠加画面「海面」的不透明度', '25%', '100%']],
  [cut, ['captions', 'k1', 'start'], ['c1', 5], ['c1', 9], ['剪辑「预告片」的字幕「雾来了」的开始', '5 帧', '9 帧']],
  [cut, ['muted'], ['dialogue', 'music'], [], ['剪辑「预告片」的轨道静音', '对白、音乐', '空']],
  ['p#recipe', ['recipe', 'prompt'], '海面起雾', '', ['「海边」的提示词', '海面起雾', '空']],
  ['p#recipe', ['recipe', 'model'], 'm', '', ['「海边」的模型', 'SDXL', '空']],
  ['p#rest', ['text'], '水彩', '油画', ['「海边」的文字', '水彩', '油画']],
  [
    'p#steps',
    ['steps', 'd'],
    { settings: { mask: 'm', instruction: '换成夜晚' } },
    { settings: { mask: 'm' } },
    ['「海边」的编辑步骤', '换成夜晚', '已修改'],
  ],
  ['p#steps', ['steps', 'd', 'settings', 'mask'], `${'a'.repeat(64)}.png`, null, ['「海边」的编辑步骤', '已修改', '无']],
])('says of %s %j what both changed and to what', (id, path, mine, theirs, said, base) => {
  const asked = { id, clash: { path, field: path.filter((_, i) => i % 2 === 0).join('.'), base, mine, theirs } }
  expect([clashName(nodes, asked), clashValue(nodes, asked, 'mine', backend), clashValue(nodes, asked, 'theirs', backend)]).toEqual(said)
})

it('says the episode too where there are several', () => {
  const asked = { id: story, clash: { path: ['script'], field: 'script', base: '', mine: '甲', theirs: '乙' } }
  expect(clashName(nodesOf({ ...film, episodes: [episode, emptyEpisode('two', '第 2 集')] }), asked)).toBe('「第 1 集」的剧本')
})
