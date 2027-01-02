import { expect, it } from 'vitest'
import { card, shot } from '../fakeFilm'
import { applyProduction } from '../shared/applyProduction'
import { activeCut, emptyEpisode, type Film } from '../shared/film'
import { followCut, storedCut } from '../shared/followCut'
import { NOTHING_OFFERED } from '../shared/image'
import { textStyle } from '../shared/motion'
import { resultOnNewTakes } from '../shared/takes'
import { templatesSchema, unlinkTemplates, type TemplatesOp } from '../shared/templates'
import { emptyCut, playedCut, storedCutSchema, type Cut, type FilmClip, type SoundClip } from '../shared/timeline'
import { templates } from './templates'

const doc = { nodes: {}, edges: {} }
const video = { asset: 'a'.repeat(64) + '.mp4', kind: 'video' as const, name: 'video', duration: 10 }
const audio = { asset: 'b'.repeat(64) + '.wav', kind: 'audio' as const, name: 'voice', duration: 10 }
const clip = (id: string, frames: number): FilmClip => ({
  id,
  name: id,
  source: video,
  frames,
  speed: 1,
  volume: 1,
  fit: 'contain',
  inFrame: 0,
  transition: 'cut',
  transitionFrames: 0,
})
const dialogue: SoundClip = {
  id: 'speak',
  track: 'dialogue',
  source: audio,
  inFrame: 2,
  start: ['body', 0],
  frames: 6,
  volume: 1,
  fadeIn: 0,
  fadeOut: 0,
}
const body = (): Cut => ({
  ...emptyCut('edit'),
  clips: [clip('body', 40)],
  sounds: [dialogue],
  captions: [{ id: 'line', soundId: 'speak', text: 'local', start: ['speak', 0], frames: 6 }],
  chapters: [{ id: 'm', name: 'beat', kind: 'marker', start: 4, frames: 1 }],
})
const opening = (frames = 10): Cut => ({
  ...emptyCut('master'),
  clips: [{ ...clip('open', frames), follows: true, shotId: 'board', from: 3 }, clip('middle', 24), clip('close', 10)],
  overlays: [{ ...clip('brand', 3), source: video, start: 1, lane: 2 }],
  sounds: [
    { id: 'voice', track: 'dialogue', start: ['open', 0, 'cut', 'own'], cutEnd: true, frames, volume: 1, fadeIn: 0, fadeOut: 0 },
    { ...dialogue, id: 'bed', track: 'music', start: 1, frames: 20 },
  ],
  captions: [
    { id: 'intro', text: 'welcome', start: ['voice', 1], soundId: 'voice', frames: 4 },
    { id: 'card', text: 'title', lane: 1, start: 18, frames: 5 },
  ],
  captionStyle: { color: '#FF0000' },
})

type Request = Omit<TemplatesOp, 'type' | 'targets'>
function project(source: Cut, targets: Cut[], op: Request) {
  const episode = emptyEpisode('source', 'source')
  const episodes = targets.map((target, i) => ({
    ...emptyEpisode(`target-${i}`, 'target'),
    activeCut: target.id,
    cuts: [storedCutSchema.parse(storedCut(target))],
  }))
  const film: Film = { episodes: [episode, ...episodes], entities: [], materials: [] }
  const action = templatesSchema.parse({
    ...op,
    type: 'templates',
    targets: episodes.map(({ id, activeCut }) => ({ episodeId: id, cutId: activeCut })),
  })
  let sequence = 0
  const input = {
    episode,
    cut: source,
    film,
    doc,
    offering: NOTHING_OFFERED,
    signal: new AbortController().signal,
    newId: () => `${op.part}-${++sequence}`,
    resolve: async (id: string) => id,
  }
  return { input, action }
}
async function sync(source: Cut, targets: Cut[], op: Request) {
  const { input, action } = project(source, targets, op)
  const result = await templates(input, action)
  const saved = applyProduction(input.film, input.episode, source, result, doc, NOTHING_OFFERED, input.newId, 10)
  return { result, cuts: saved.episodes.slice(1).map((ep) => followCut(doc, ep, activeCut(ep), NOTHING_OFFERED)) }
}
const intro: Request = { action: 'apply', part: 'intro', items: ['open'] }
const update: Request = { action: 'update', part: 'intro' }

it('inserts a self-contained intro into selected episodes, then replaces only the linked copies once across a save and reopen', async () => {
  const source = opening()
  const targets = [body(), { ...body(), id: 'other' }]
  const { cuts, result } = await sync(source, targets, intro)
  expect(result.cut).toBeUndefined()
  expect(result.notices.join('')).toContain('跨出')
  expect(cuts.map((cut) => cut.id)).toEqual(['edit', 'other'])
  for (const cut of cuts) {
    const played = playedCut(cut)
    expect(played.clips).toMatchObject([
      { start: 0, frames: 10, volume: 0, source: video, template: { part: 'intro' } },
      { start: 10, id: 'body' },
    ])
    expect(played.clips[0]).not.toHaveProperty('shotId')
    expect(played.sounds).toMatchObject([
      { start: 10, source: audio },
      { start: 0, source: video },
    ])
    expect(played.captions).toMatchObject([
      { start: 10, text: 'local' },
      { start: 1, soundId: played.sounds[1]!.id, style: { color: '#FF0000' } },
    ])
    expect(played.overlays).toMatchObject([{ start: 1, lane: 2 }])
    expect(cut.chapters?.[0]?.start).toBe(14)
  }
  expect(source).toEqual(opening())
  expect(targets[0]).toEqual(body())
  await expect(sync(source, cuts, intro)).rejects.toThrow(/已链接/u)
  expect((await sync(source, cuts, update)).result.otherCuts).toBeUndefined()
  const updated = await sync(opening(13), cuts, update)
  expect(updated.cuts.map((cut, i) => [cut.clips[0]?.id === cuts[i]!.clips[0]?.id, cut.clips.length, cut.chapters?.[0]?.start])).toEqual([
    [true, 2, 17],
    [true, 2, 17],
  ])
  expect(playedCut(updated.cuts[1]!).sounds).toMatchObject([{ start: 13 }, { frames: 13 }])
})

it('detects a deleted or edited target and refuses the whole update; unlink preserves the local edit', async () => {
  const {
    cuts: [target],
  } = await sync(opening(), [body()], intro)
  const local = { ...target!, clips: target!.clips.map((item) => (item.template ? { ...item, volume: 0.5 } : item)) }
  await expect(sync(opening(13), [target!, local], update)).rejects.toThrow(/本地/u)
  expect(target!.clips[0]!.frames).toBe(10)
  await expect(sync(opening(), [{ ...body(), templateLinks: target!.templateLinks }], update)).rejects.toThrow(/本地/u)
  const {
    cuts: [free],
  } = await sync(opening(), [local], { action: 'unlink', part: 'intro' })
  expect(free!.clips[0]!.volume).toBe(0.5)
  expect(free!.templateLinks).toBeUndefined()
  expect(free!.overlays![0]!.template).toBeUndefined()
  expect(local.clips[0]!.template).toBeDefined()
  await expect(sync(opening(), [free!], intro)).rejects.toThrow(/重复应用/u)
})

it('keeps other templates aligned with the body through a linked intro resize, including sound, titles and an outro', async () => {
  const source = opening()
  let targets = [body()]
  for (const op of [
    intro,
    { action: 'apply', part: 'titles', items: ['card'] },
    { action: 'apply', part: 'sound', items: ['bed'] },
    { action: 'apply', part: 'outro', items: ['close'] },
  ] satisfies Request[]) {
    targets = (await sync(source, targets, op)).cuts
  }
  const { cuts } = await sync(opening(12), targets, update)
  const played = playedCut(cuts[0]!)
  expect(played.clips.map((item) => item.start)).toEqual([0, 12, 52])
  expect(played.sounds.find((item) => item.track === 'music')?.start).toBe(13)
  expect(played.captions.find((item) => item.lane)?.start).toBe(30)
  for (const part of ['titles', 'sound', 'outro'] as const)
    expect((await sync(source, cuts, { action: 'update', part })).result.otherCuts).toBeUndefined()
  const unlinked = await sync(source, cuts, { action: 'unlink', part: 'intro' })
  const renamed = { ...source, captions: source.captions.map((cue) => ({ ...cue, text: 'revised' })) }
  const retitled = await sync(renamed, unlinked.cuts, { action: 'update', part: 'titles' })
  expect(playedCut(retitled.cuts[0]!).captions.find((item) => item.lane)).toMatchObject({ text: 'revised', start: 30 })
  const free = unlinkTemplates(cuts[0]!)
  expect(free.templateLinks).toBeUndefined()
  expect(free.sounds.every((item) => !item.template)).toBe(true)
  expect(cuts[0]!.templateLinks).toHaveLength(4)
})

it('updates only managed speakers and never replaces a different local voice', async () => {
  const lead = { speaker: 'lead', model: 'speech', voice: 'one', speed: 1.1, pauseMs: 40 }
  const extra = { speaker: 'extra', model: 'speech', voice: 'two' }
  const source = { ...opening(), cast: [lead] }
  const applyCast: Request = { action: 'apply', part: 'cast' }
  const { cuts } = await sync(source, [{ ...body(), fps: 30, cast: [extra] }], applyCast)
  const changed = { ...lead, emotion: 'relieved', voice: 'three' }
  const updateCast: Request = { action: 'update', part: 'cast' }
  const updated = await sync({ ...source, cast: [changed] }, cuts, updateCast)
  expect(updated.cuts[0]!.cast).toEqual([extra, changed])
  await expect(sync(source, [{ ...body(), cast: [changed] }], applyCast)).rejects.toThrow(/不同/u)
  await expect(sync(source, [{ ...cuts[0]!, cast: [extra] }], updateCast)).rejects.toThrow(/本地/u)
})

it('links sampled subtitle style without replacing target text or overriding individual cue styles', async () => {
  const source = opening()
  const local = body()
  local.captions.push({ id: 'other', start: 11, frames: 2, text: 'keep', style: { color: '#00FF00' } })
  const { cuts } = await sync(source, [local], { action: 'apply', part: 'subtitles', items: ['intro'] })
  const target = cuts[0]!
  expect(textStyle(target, target.captions[0]!).color).toBe('#FF0000')
  expect(textStyle(target, target.captions[1]!).color).toBe('#00FF00')
  expect(target.captions.map((item) => item.text)).toEqual(['local', 'keep'])
  const style: Request = { action: 'update', part: 'subtitles' }
  expect((await sync({ ...source, captionStyle: { size: 7 } }, cuts, style)).cuts[0]?.captionStyle?.size).toBe(7)
  await expect(sync(source, [{ ...target, captionStyle: { size: 8 } }], style)).rejects.toThrow(/本地/u)
})

it('guards protected shots, wrong source, missing media, lane conflicts and invalid edge selections', async () => {
  const source = opening()
  const locked = { ...body(), clips: [{ ...clip('body', 40), protected: true as const }] }
  await expect(sync(source, [locked], intro)).rejects.toThrow(/保护/u)
  await expect(sync(source, [body()], { ...intro, items: ['middle'] })).rejects.toThrow(/连续/u)
  await expect(sync(source, [body()], { action: 'apply', part: 'titles', items: ['intro'] })).rejects.toThrow(/重叠/u)
  const { cuts } = await sync(source, [body()], intro)
  await expect(sync({ ...source, id: 'other-master' }, cuts, update)).rejects.toThrow(/未链接/u)
  const { input, action } = project(source, [body()], intro)
  await expect(templates({ ...input, resolve: async () => undefined }, action)).rejects.toThrow(/缺少素材/u)
})

it('keeps the source intro and its layers when the target switches away from a shared take during preview', async () => {
  const target = body()
  target.clips = [{ ...target.clips[0]!, follows: true, shotId: 'local' }]
  const { input, action } = project(opening(), [target], intro)
  const showing = (asset: string) => ({ ...input, doc: { nodes: { main: card('main', [asset], 'local') }, edges: {} } })
  const then = showing(video.asset)
  const replacement = `${'c'.repeat(64)}.mp4`
  const result = await templates(then, action)
  const laid = resultOnNewTakes(then, showing(replacement), result, action).otherCuts![0]!.cut
  expect(laid.clips.map((item) => item.source?.asset)).toEqual([video.asset, replacement])
  expect(laid.overlays![0]!.source?.asset).toBe(video.asset)
  expect(laid.sounds.find((item) => item.template)?.source?.asset).toBe(video.asset)
  expect((await sync(opening(), [laid], update)).result.otherCuts).toBeUndefined()
})

it('never carries a picture into another episode that its shot no longer shows', async () => {
  const source = opening()
  const { input, action } = project(source, [body()], intro)
  const episode = { ...input.episode, story: { ...input.episode.story, shots: [shot('board')] } }
  const result = await templates({ ...input, episode }, action)
  expect(result.otherCuts![0]!.cut.clips[0]!.source?.asset).toBe(video.asset)
  const { film, offering } = input
  const then = { doc, film, episode, cut: source, offering }
  const anew = {
    ...source,
    clips: source.clips.map((clip, i) => (i ? clip : { ...clip, source: { ...video, asset: `${'c'.repeat(64)}.mp4` } })),
  }
  expect(() => resultOnNewTakes(then, { ...then, cut: anew }, result, action)).toThrow('镜头 1 的画面已更新，请重新运行')
  expect(resultOnNewTakes(then, then, result, action)).toEqual(result)
})
