import type { NodeRecord, ProjectDocument } from '@picreation/core'
import { expect, it } from 'vitest'
import { creationMedia, searchMedia } from './creationMedia'
import { emptyEpisode, readFilm, type Film } from './film'
import { defaultRecipe, IMAGE, NOTHING_OFFERED } from './image'
import { emptyCut, type FilmSource, type StoredClip } from './timeline'

const asset = (n: number, ext = 'mp4') => `${String(n).padStart(64, 'a')}.${ext}`
const video: FilmSource = { asset: asset(1), name: '栈桥', kind: 'video', duration: 20 }
const audio: FilmSource = { asset: asset(1, 'wav'), name: '旁白', kind: 'audio', duration: 15 }
const clip = {
  id: 'take',
  source: video,
  inFrame: 24,
  frames: 96,
  speed: 2,
  fit: 'cover',
  volume: 1,
  transition: 'cut',
  transitionFrames: 0,
} satisfies StoredClip
const doc: ProjectDocument = { nodes: {}, edges: {} }
const film: Film = { episodes: [], materials: [], entities: [] }
const card = (id: string, fields: NodeRecord['params']): NodeRecord => ({
  id,
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: { name: id, recipe: null, size: 100, current: 0, ...fields },
})
const material = (source: FilmSource, ...tags: string[]) => ({
  id: source.name,
  source,
  tags,
  collection: '外景',
  origin: '/home/private/archive',
  created: 1,
})

it('browses each real file once and keeps refs across card order, edits and matching digest prefixes and formats', () => {
  const take = { asset: video.asset, kind: video.kind, width: 1280, height: 720, duration: 20 }
  const call = { kind: 'local.clip:crop', version: 1, settings: {} }
  const edited = { ...take, asset: asset(2), made: { input: video.asset, step: call } }
  const crop = card('crop', { results: [take], steps: [{ id: 'edit', on: true, ...call }], outputs: { edit: edited } })
  const dub = card('dub', { results: [{ ...take, asset: audio.asset, kind: 'audio' }] })
  const project = { ...film, materials: [material({ ...video, nodeId: 'gone' }, '码头')] }
  const before = creationMedia({ ...doc, nodes: { crop, dub } }, project, NOTHING_OFFERED)
  const episode = { ...emptyEpisode('e', '甲'), cuts: [{ ...emptyCut('rough'), clips: [{ ...clip, inFrame: 42 }] }] }
  const after = creationMedia({ ...doc, nodes: { dub, crop } }, { ...film, episodes: [episode] }, NOTHING_OFFERED)
  const refs = before.map(({ ref }) => ref)
  expect(new Set(refs).size).toBe(3)
  expect(searchMedia(before, '  ').map(({ ref }) => ref)).toEqual(refs)
  for (const { ref, source } of before) {
    expect(ref).not.toContain(source.asset)
    expect(after.find((row) => row.source.asset === source.asset)?.ref).toBe(ref)
    expect(source.nodeId).toBe(source.kind === 'audio' ? 'dub' : 'crop')
  }
})

it('retains an audio-only MP4 voice take as audio rather than treating its container as a visual', () => {
  const dub = card('dub', { results: [{ asset: asset(6), kind: 'audio', width: 1024, height: 256, duration: 2 }] })
  const index = creationMedia({ ...doc, nodes: { dub } }, film, NOTHING_OFFERED)
  expect(index.map(({ source }) => source)).toMatchObject([{ kind: 'audio', duration: 2, nodeId: 'dub' }])
})

it('finds the current and earlier finished voice takes by their own words, never unsent edits or private metadata', () => {
  const recipe = defaultRecipe({ model: 'voice', tier: 'high', width: 512, height: 512, count: 1 }, NOTHING_OFFERED)
  const draft = { ...recipe, output: 'audio', prompt: 'private unsent draft', negative: 'private note' }
  const results = ['cross the bridge', 'the last train'].map((prompt, i) => ({
    kind: 'audio',
    asset: asset(i, 'wav'),
    width: 400,
    height: 80,
    duration: 3,
    made: { recipe: { ...draft, prompt }, inputs: [], note: 'private log' },
  }))
  const dub = card('dub', { name: '英配', recipe: draft, results, current: 1, startedBy: { account: 'private', name: 'private' } })
  const project = {
    ...film,
    materials: [material({ ...audio, name: 'C:\\private\\voice.wav' }, 'https://private.example', 'token=private')],
  }
  const entries = creationMedia({ ...doc, nodes: { dub } }, project, NOTHING_OFFERED)
  const [current] = searchMedia(entries, 'show me the LAST TRAIN')
  expect(entries.find(({ ref }) => ref === current?.ref)?.source).toMatchObject({ asset: results[1]!.asset, nodeId: 'dub' })
  expect(searchMedia(entries, 'crossing a bridge')).toMatchObject([{ reason: expect.stringContaining('cross the bridge') }])
  expect(searchMedia(entries, 'rain')).toEqual([])
  expect(JSON.stringify(entries)).not.toContain('private')
})

it('ranks a followed shot by its pinned setting, action and speaker, and also finds its reference card and earlier versions', () => {
  const shot = {
    id: 'pier',
    number: '3',
    people: '林晚',
    action: '挥手告别',
    scene: '栈桥',
    sound: '林晚：开船了',
    source: '远处的雾笛',
    duration: '',
    references: '',
    imageIds: ['board'],
  }
  const story = {
    id: 'story/episode-1',
    type: 'story',
    position: { x: 0, y: 0 },
    params: { title: '归途', script: 'private', shots: [shot] },
  }
  const take = { asset: video.asset, kind: 'video', width: 800, height: 400, duration: 10 }
  const pier = card('pier', { shotId: 'pier', results: [take, { ...take, asset: asset(2) }] })
  const board = card('board', { results: [{ asset: asset(3, 'png'), width: 100, height: 50 }] })
  const project = { ...doc, nodes: { [story.id]: story, pier, board } }
  const episode = readFilm(project.nodes).film.episodes[0]!
  const photo: FilmSource = { asset: asset(4, 'png'), kind: 'image', name: '试装' }
  const revisions = ['黄色雨衣', '红色风衣'].map((notes, i) => ({
    id: String(i),
    variant: '',
    created: i,
    notes,
    avoid: 'private',
    references: i ? [] : [photo],
  }))
  const entries = creationMedia(
    project,
    {
      materials: [material({ ...video, asset: asset(5) }, '挥手')],
      entities: [{ id: 'coat', name: '外套', kind: 'prop', current: '1', revisions }],
      episodes: [{ ...episode, shots: [{ id: shot.id, references: [{ entityId: 'coat', revisionId: '0' }] }] }],
    },
    NOTHING_OFFERED,
  )
  const [match] = searchMedia(entries, '帮我找林晚穿黄色雨衣在栈桥挥手的镜头')
  expect(entries.find(({ ref }) => ref === match?.ref)?.source.asset).toBe(video.asset)
  expect(match?.reason).toContain('黄色雨衣')
  const spoken = searchMedia(entries, '林晚：开船了')
  expect(new Set(spoken.map((hit) => entries.find((entry) => entry.ref === hit.ref)?.source.asset))).toEqual(
    new Set([asset(1), asset(2), asset(3, 'png'), photo.asset]),
  )
  expect(searchMedia(entries, '红色风衣')).toEqual([])
  expect(JSON.stringify(entries)).not.toContain('private')
})

it('does not automatically choose B-roll on a pronoun or shot number alone', () => {
  const entries = creationMedia(doc, { ...film, materials: [material(video, '她', 'he', '3', '鹭鸟')] }, NOTHING_OFFERED)
  for (const query of ['', '她的镜头 3', 'he is in shot 3', '她的背影']) {
    expect(searchMedia(entries, query, { focused: true })).toEqual([])
  }
  expect(searchMedia(entries, '她在看鹭鸟', { focused: true })).toMatchObject([{ ref: entries[0]!.ref }])
})

it('locates caption words in the original file after trimming, speed, a lead and linked starts in another cut', () => {
  const episode = emptyEpisode('e', '首集')
  episode.cuts.push({
    ...emptyCut('other'),
    fps: 24,
    clips: [{ ...clip, id: 'intro', frames: 48, source: undefined }, clip],
    overlays: [{ ...clip, name: '羽毛', id: 'layer', lane: 1, start: 60, source: { ...video, asset: asset(4) } }],
    sounds: [
      {
        id: 'dub',
        track: 'dialogue',
        start: ['take', 6],
        frames: 60,
        source: audio,
        inFrame: 48,
        speed: 0.5,
        volume: 1,
        fadeIn: 0,
        fadeOut: 0,
        transcript: '潮汐退去，夜幕降临',
      },
    ],
    captions: [
      { id: 'asr', start: ['dub', 24], lead: 6, frames: 12, soundId: 'dub', text: '夜幕降临' },
      { id: 'title', start: 60, lane: 1, frames: 10, text: '冬日序章' },
    ],
  })
  const entries = creationMedia(doc, { ...film, episodes: [episode] }, NOTHING_OFFERED)
  const voice = entries.find(({ source }) => source.kind === 'audio')!
  expect(searchMedia(entries, '夜幕降临')).toMatchObject([{ ref: voice.ref, second: 2.5, reason: expect.stringContaining('夜幕降临') }])
  expect(voice.uses).toContainEqual(expect.objectContaining({ cutId: 'other', item: 'asr', frame: 78, second: 2.5 }))
  expect(searchMedia(entries, '潮汐退去')).toMatchObject([{ ref: voice.ref, second: 2 }])
  expect(searchMedia(entries, '冬日序章')).toMatchObject([{ second: 2 }])
  expect(searchMedia(entries, '羽毛')).toMatchObject([{ second: 1 }])
})
