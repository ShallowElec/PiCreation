import { expect, it } from 'vitest'
import { card, file, recipe, result, setup, shot } from '../fakeFilm'
import { applyProduction } from '../shared/applyProduction'
import { refOf } from '../shared/creationMedia'
import { editCut } from '../shared/editCut'
import { readFilm, replaceEpisode, type FilmExport } from '../shared/film'
import { syncDialogue } from '../shared/filmDependencies'
import { storedCut } from '../shared/followCut'
import { NOTHING_OFFERED } from '../shared/image'
import { reviewPlace } from '../shared/reviews'
import { reworkReport, reworkSchema } from '../shared/rework'
import { playedCut, type Caption, type Cut, type FilmSource } from '../shared/timeline'
import type { ProductionInput } from './productionInput'
import { rework } from './rework'

const first = '阿树：回家。'
const second = '小羽：再见。'
const script = `${first}\n${second}`
const spoken = (id: string, line: string) => shot(id, { action: line, source: line, sound: line })
const audio: FilmSource = { name: '录音', kind: 'audio', asset: file('d', 'wav'), duration: 3 }
const old: Caption = { id: 'board:words', text: '回家。', start: 0, frames: 72, review: true }
const aligned: Caption = { ...old, timings: [{ from: 0, to: 2, start: 6, end: 25 }] }
const next: Caption = { id: 'board:bye', text: '再见。', start: 72, frames: 72, review: true }

function project() {
  const film = setup([card('takes', [file('1'), file('2')]), card('other', [file('3')], 's2')], { shots: [] })
  film.edit({ story: { title: '', script, shots: [] } })
  film.run('shot.replace', { episode: 'episode-1', shots: [spoken('s1', first), spoken('s2', second)] })
  return film
}

function job(project: ReturnType<typeof setup>): ProductionInput {
  let serial = 0
  const unexpected = () => {
    throw new Error('Unrequested work')
  }
  const doc = project.bus.document
  return {
    doc,
    film: readFilm(doc.nodes).film,
    episode: project.episode(),
    cut: project.cut(),
    offering: NOTHING_OFFERED,
    signal: new AbortController().signal,
    dir: '',
    local: true,
    models: '',
    newId: () => `caption-${++serial}`,
    media: unexpected,
    resolve: unexpected,
    runtime: unexpected,
    put: unexpected,
    deliver: unexpected,
    room: unexpected,
    generate: unexpected,
    progress: () => {},
  }
}

it('projects and saves one exact dialogue change together, retaining the recording, the second line and manual artwork', async () => {
  const film = project()
  film.editCut((cut) => ({
    ...cut,
    captions: [{ ...old, soundId: 'take', style: { size: 6 } }, next],
    sounds: [
      {
        id: 'take',
        start: 0,
        frames: 72,
        track: 'dialogue',
        source: audio,
        inFrame: 0,
        transcript: old.text,
        volume: 0.7,
        fadeIn: 2,
        fadeOut: 4,
      },
    ],
  }))
  const original = job(film)
  const line = '阿树：明天回家。'
  const story = { ...original.episode.story, script: `${line}\n${second}` }
  const proposed = replaceEpisode(original.film, { ...original.episode, story })
  const projection = syncDialogue(original.doc, original.film, proposed, original.offering)
  expect(film.edit({ story }).ok).toBe(true)
  const updated = job(film)
  expect(updated.episode).toEqual(projection.episodes[0])
  expect(updated.episode.story.shots).toMatchObject([
    { action: line, source: line, sound: line, anchor: { start: 0, end: line.length } },
    { source: second, sound: second, anchor: { start: line.length + 1, end: story.script.length } },
  ])
  const [changed, kept] = updated.cut.captions
  expect(changed).toMatchObject({ text: '明天回家。', review: true, start: ['take', 0], style: { size: 6 } })
  expect(changed?.timings).toBeUndefined()
  expect(kept).toEqual(original.cut.captions[1])
  expect(updated.cut.sounds).toEqual(original.cut.sounds)
  expect(updated.doc.nodes['takes']).toEqual(original.doc.nodes['takes'])
  const inspected = await rework(updated, { type: 'rework', action: 'inspect', root: { passage: { start: 0, end: line.length } } })
  expect(inspected.cut).toBeUndefined()
  expect(inspected.dependencies?.targets).toEqual(
    expect.arrayContaining([expect.objectContaining({ kind: 'voice', id: 'take', status: 'stale' })]),
  )
  expect(inspected.dependencies?.targets.some(({ shot }) => shot === 's2')).toBe(false)
  expect(inspected.dependencies?.cues).toMatchObject([{ id: old.id, text: '明天回家。' }])
  expect(inspected.points.find(({ item }) => item === 'take')?.label).toContain('保留录音')
  film.undo()
  expect(job(film).episode).toEqual(original.episode)
})

it('updates only unchecked, explicitly linked dialogue across versions, skipping protected, checked, timed-only and ambiguous copies', () => {
  const film = project()
  const cut = film.cut()
  const copy = (id: string, fields: Partial<Cut> = {}) => storedCut({ ...cut, id, captions: [old], ...fields })
  const cuts = [
    copy(cut.id),
    copy('translation', { captions: [{ ...old, text: 'Go home.' }] }),
    copy('aligned', { captions: [aligned] }),
    copy('imported', { captions: [{ ...old, id: 'imported' }] }),
    copy('checked', { captions: [{ ...old, review: false }] }),
    copy('locked', { locked: ['captions'] }),
    copy('timed', { sync: [] }),
    copy('protected', { clips: cut.clips.map((clip) => ({ ...clip, protected: true })) }),
    copy('ambiguous', { captions: [old, { ...old, id: 'second-copy' }] }),
    copy('titles', { captions: [{ ...old, lane: 1 }] }),
    copy('other-edit'),
  ]
  expect(film.edit({ cuts }).ok).toBe(true)
  const before = film.episode()
  const shots = before.story.shots.map((s, i) => (i ? s : { ...s, sound: '阿树：先走。' }))
  expect(film.edit({ story: { ...before.story, shots } }).ok).toBe(true)
  const now = film.episode()
  expect(now.cuts.slice(1, -1)).toEqual(before.cuts.slice(1, -1))
  expect([now.cuts[0], now.cuts.at(-1)].map((cut) => cut?.captions[0]?.text)).toEqual(['先走。', '先走。'])
  expect(now.story.script).toBe(script)
  const report = reworkReport(film.bus.document, now, film.cut(), NOTHING_OFFERED, { shot: 's1' })
  expect(report.targets.find((t) => t.kind === 'caption' && t.cutId === 'locked')?.status).toBe('locked')
  expect(report.targets.find((t) => t.kind === 'caption' && t.cutId === 'translation')?.status).toBe('check')
})

it.each(['【轻声】', '[耳语]', '（低声）'])('preserves word timing when only the performance note %s changes', (note) => {
  const film = project()
  film.editCut((cut) => ({ ...cut, captions: [aligned] }))
  const before = film.cut().captions
  const changed = script.replace('回家。', `${note}回家。`)
  film.edit({ story: { ...film.episode().story, script: changed } })
  const { doc, episode, cut, offering } = job(film)
  expect(episode.story.shots[0]!.sound).toBe(`阿树：${note}回家。`)
  expect(cut.captions).toEqual(before)
  const report = reworkReport(doc, episode, cut, offering, { shot: 's1', line: 0 })
  expect(report.cues).toMatchObject([{ speaker: '阿树', text: '回家。', emotion: note.slice(1, -1) }])
})

it('updates the generated words of a previously directed line without copying a performance note', () => {
  const film = project()
  film.edit({ story: { ...film.episode().story, script: script.replace('回家。', '[耳语]回家。') } })
  film.editCut((cut) => ({ ...cut, captions: [old] }))
  film.edit({ story: { ...film.episode().story, script: script.replace('回家。', '【轻声】先走。') } })
  const [caption] = film.cut().captions
  expect(caption?.text).toBe('先走。')
  expect(caption?.timings).toBeUndefined()
})

it('keeps hand-written dialogue and unverified source quotes even when the same words recur in the script', () => {
  const film = project()
  const story = film.episode().story
  const duplicate = spoken('duplicate', first)
  const manual = { ...story.shots[0]!, action: '手绘动作', sound: '阿树：自己的改写。' }
  film.edit({ story: { ...story, script: `${script}\n${first}`, shots: [manual, story.shots[1]!, duplicate] } })
  const before = film.episode().story
  const edited = before.script.replace(first, '阿树：回来！')
  film.edit({ story: { ...before, script: edited } })
  expect(film.episode().story.shots[0]).toMatchObject({ action: manual.action, sound: manual.sound, source: '阿树：回来！' })
  expect(film.episode().story.shots[2]).toEqual(duplicate)
})

it('does not guess which of two shots quoting the same passage should say the revised line', () => {
  const film = project()
  const story = film.episode().story
  const shots = [story.shots[0]!, { ...story.shots[0]!, id: 'alternate' }]
  film.edit({ story: { ...story, shots } })
  film.edit({ story: { ...film.episode().story, script: script.replace('回家', '回来') } })
  expect(film.episode().story.shots).toEqual(shots)
  const { doc, cut, episode, offering } = job(film)
  expect(reworkReport(doc, episode, cut, offering, { shot: 's1' }).targets.find((target) => target.kind === 'script')?.status).toBe('stale')
  const ambiguous = reworkReport(doc, episode, cut, offering, { passage: { start: 0, end: first.length } })
  expect([ambiguous.captions, ambiguous.cues, ambiguous.replacements]).toEqual([[], [], []])
})

it('can re-estimate a changed pair of adjacent generated subtitles together without covering an unselected neighbour', async () => {
  const film = project()
  const source = { ...spoken('s1', script), anchor: { start: 0, end: script.length } }
  film.edit({ story: { title: '', script, shots: [source] } })
  film.editCut((cut) => ({
    ...cut,
    captions: [
      { ...old, frames: 36 },
      { ...next, start: 36, frames: 36 },
    ],
  }))
  film.edit({ story: { ...film.episode().story, script: script.replace('回家', '明天回家') } })
  const input = job(film)
  expect(input.cut.captions.map(({ text }) => text)).toEqual(['明天回家。', '再见。'])
  const request = { type: 'rework', root: { shot: 's1' }, action: 'captions' } as const
  await expect(rework(input, { ...request, ids: [old.id] })).rejects.toThrow('重叠')
  const proposal = await rework(input, { ...request, ids: [old.id, next.id] })
  expect(playedCut(proposal.cut!).captions).toMatchObject([
    { id: old.id, start: 0, frames: 45 },
    { id: next.id, start: 45, frames: 27 },
  ])
  expect(input.cut.captions[0]?.frames).toBe(36)
})

it('scopes manual review and export evidence to the selected dialogue, including a different export frame rate', async () => {
  const film = project()
  const shot = { ...spoken('s1', script), anchor: { start: 0, end: script.length } }
  film.edit({ story: { title: '', script, shots: [shot] } })
  const cut = film.cut()
  const still = cut.clips[0]!.source!
  const record = (id: string, start: number): FilmExport => ({
    id,
    name: id,
    cutId: cut.id,
    created: 1,
    range: { start, end: start + 10 },
    frames: 10,
    fps: 48,
    video: { name: id, kind: 'video', asset: file('b', 'mp4') },
    stills: [still, still, still],
    audio: true,
    black: [],
  })
  const review = (id: string, frame: number) => ({
    id,
    cutId: cut.id,
    created: 1,
    ...reviewPlace(cut, frame),
    text: id,
    author: '',
    assignee: '',
    status: 'approved' as const,
  })
  film.edit({
    cuts: [
      storedCut({
        ...cut,
        captions: [
          { ...old, frames: 36 },
          { ...next, start: 36, frames: 36 },
        ],
      }),
    ],
    reviews: [review('early', 5), review('late', 50)],
    exports: [record('head', 0), record('tail', 94)],
  })
  const input = job(film)
  const result = await rework(input, { type: 'rework', action: 'inspect', root: { shot: 's1', line: 1 } })
  const ids = result.dependencies!.targets.filter(({ kind }) => ['review', 'export', 'caption'].includes(kind)).map(({ id }) => id)
  expect(ids).toEqual([next.id, 'late', 'tail'])
  expect(result.dependencies!.cues.map(({ id }) => id)).toEqual([next.id])
  expect(result.findings).toBeUndefined()
})

it('fills only a chosen gap and prepares only that spoken line without a model, media read or unrelated edit', async () => {
  const film = project()
  film.editCut((cut) => ({ ...cut, captions: [next] }))
  const input = job(film)
  const root = { shot: 's1' }
  const report = reworkReport(input.doc, input.episode, input.cut, input.offering, root)
  const ids = report.captions.map(({ id }) => id)
  const proposal = await rework(input, { type: 'rework', action: 'captions', root, ids })
  const after = applyProduction(input.film, input.episode, input.cut, proposal, input.doc, input.offering, input.newId, 1)
  expect(after.episodes[0]!.cuts[0]!.captions).toEqual([
    input.cut.captions[0],
    { id: 'board:caption-1', text: old.text, start: ['s1', 0], frames: 72, review: true },
  ])
  const voice = await rework(input, { type: 'rework', action: 'voice', root, ids })
  expect(voice.cut).toBeUndefined()
  expect(voice.points).toMatchObject([{ frame: 0, end: 72, label: expect.stringContaining('回家。') }])
  await expect(rework(input, { type: 'rework', action: 'voice', root, ids: [next.id] })).rejects.toMatchObject({ code: 'conflict' })
  input.cut.locked = ['captions']
  await expect(rework(input, { type: 'rework', action: 'captions', root, ids })).rejects.toMatchObject({ code: 'conflict' })
})

it('tracks the exact result through derivative cards, not a later choice on the original card', () => {
  const parent = card('original', [file('a'), file('b')], 's1')
  const child = card('derived', [file('c')], 's2')
  child.params = {
    ...child.params,
    results: [{ ...result(file('c')), made: { recipe, inputs: [{ node: parent.id, role: 'first', asset: file('a') }] } }],
  }
  const film = setup([parent, child])
  const uses = (digit: string) =>
    reworkReport(film.bus.document, film.episode(), film.cut(), NOTHING_OFFERED, { card: parent.id, ref: refOf(file(digit)) })
      .targets.filter(({ kind }) => kind === 'clip')
      .map(({ id }) => id)
  expect(uses('a')).toEqual(['s2'])
  expect(uses('b')).toEqual(['s1'])
  const impact = reworkReport(film.bus.document, film.episode(), film.cut(), NOTHING_OFFERED, { shot: 's1' })
  expect(impact.targets.find((target) => target.kind === 'clip' && target.id === 's2')?.status).toBe('check')
  expect(impact.replacements.map(({ id }) => id)).toEqual(['s1'])
})

it('pins only the chosen existing take after scope and asset checks, never a different shot, a missing file or a locked version', async () => {
  const film = project()
  const input = job(film)
  const operation = { type: 'rework', action: 'replace', root: { item: 's1' }, picks: [{ id: 's1', ref: refOf(file('1')) }] } as const
  const op = reworkSchema.parse(operation)
  await expect(rework(input, { ...operation, picks: [{ id: 's1', ref: refOf(file('3')) }] })).rejects.toMatchObject({ code: 'conflict' })
  input.resolve = async () => undefined
  await expect(rework(input, op)).rejects.toMatchObject({ code: 'not-found' })
  input.resolve = async (asset) => (asset === file('1') ? asset : undefined)
  const proposal = await rework(input, op)
  expect(playedCut(proposal.cut!).clips.map(({ source, start, frames }) => [source?.asset, start, frames])).toEqual([
    [file('1'), 0, 72],
    [file('3'), 72, 72],
  ])
  expect(proposal.cut!.clips[0]!.follows).toBeUndefined()
  expect(film.shows()?.source.asset).toBe(file('2'))
  input.cut = editCut(input.cut, { type: 'lockVersion', clip: 's1' })
  await expect(rework(input, op)).rejects.toMatchObject({ code: 'conflict' })
  expect(reworkSchema.safeParse({ ...operation, picks: [...operation.picks, ...operation.picks] }).success).toBe(false)
  expect(reworkSchema.safeParse({ ...operation, picks: [{ id: 's1', ref: '/outside.mp4' }] }).success).toBe(false)
})
