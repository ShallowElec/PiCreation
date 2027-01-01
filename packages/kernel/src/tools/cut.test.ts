import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { APP_NODE_TYPES } from '../appManifest'
import { KeptRuns } from '../keptRuns'
import { Ledger } from '../ledger'
import { NodeTypes } from '../nodeTypes'
import { Grants } from '../permissions'
import { Project } from '../project'
import { Session, type SessionBackends } from '../session'
import type { CutTarget } from '../shared/agent'
import { refOf } from '../shared/creationMedia'
import { filmEdit, readFilm, replaceEpisode, type Episode } from '../shared/film'
import { followCut } from '../shared/followCut'
import { IMAGE, NOTHING_OFFERED, readImage } from '../shared/image'
import { motionAt } from '../shared/motion'
import { filmChange } from '../shared/reviews'
import { emptyCut, filmLength, playedCut } from '../shared/timeline'
import { Views } from '../views'
import { registerCutTools } from './cut'
import { Dispatcher, MAX_TEXT } from './dispatcher'
import { ToolRegistry, type CallerContext } from './registry'

const unused = () => {
  throw new Error('This edit must not launch a job or spend.')
}
const backends: SessionBackends = {
  runner: () => ({ generate: unused }),
  current: () => undefined,
  starting: () => false,
  check: unused,
  listed: unused,
  unpriced: unused,
  priceable: unused,
  blocked: unused,
  keepPlace: () => undefined,
  offering: () => NOTHING_OFFERED,
  laneOf: unused,
  platforms: { platformOf: () => null, holds: unused, query: unused },
  running: unused,
  steps: { check: unused, run: unused, contribution: () => null, settingsProblem: () => null },
  task: unused,
  checkTask: unused,
  named: unused,
  quoted: unused,
  newRecipe: unused,
  provenance: unused,
  used: unused,
  pipeline: unused,
  embed: unused,
}

let dir: string
let session: Session
let dispatcher: Dispatcher
let views: Views
let firstCard: string
let secondCard: string
let video: string
let seen: CutTarget[]

const film = () => readFilm(session.bus.document.nodes).film
const episode = () => film().episodes[0]!
const current = () => followCut(session.bus.document, episode(), episode().cuts[0]!, NOTHING_OFFERED)
const target = () => ({ documentId: session.documentId, rev: session.bus.rev, episodeId: 'episode-1', cutId: 'cut-1' })

function save(change: Partial<Episode>) {
  const before = film()
  const args = filmEdit(before, replaceEpisode(before, { ...episode(), ...change }), session.bus.document.nodes, 10)
  const result = session.execute({ command: 'film.save', args }, undefined)
  if (!result.ok) throw new Error(result.message)
}

function open(cutId: string, client = 'tab') {
  views.report(client, {
    focused: true,
    selection: [],
    viewport: { x: 0, y: 0, width: 100, height: 100, zoom: 1 },
    film: { episode: 'episode-1', cuts: { 'episode-1': cutId } },
    cut: { cutId, episodeId: 'episode-1', selectedIds: ['a'], frame: 9, range: { start: 1, end: 24 }, box: [0.1, 0.2, 0.4, 0.8] },
  })
}

async function card(shotId: string, variant: number) {
  const asset = await session.project.putAsset(new Uint8Array([0x89, 0x50, 0x4e, 0x47, variant]))
  const results = [
    { asset, width: 32, height: 18 },
    { asset: video, kind: 'video', duration: 5, width: 320, height: 180 },
  ]
  const made = session.execute(
    {
      command: 'node.create',
      args: {
        type: IMAGE,
        position: { x: 0, y: 0 },
        params: { name: `Take ${variant}`, shotId, recipe: null, results, current: 0, size: 260 },
      },
    },
    undefined,
  )
  if (!made.ok) throw new Error(made.message)
  return (made.result as { id: string }).id
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-cut-tools-'))
  let ids = 0
  const newId = () => `id-${++ids}`
  const grants = new Grants()
  const fail = (error: unknown) => expect.fail(String(error))
  session = new Session(
    await Project.open(dir, 'Film', '0.1.0'),
    backends,
    {
      update: () => undefined,
      runs: () => undefined,
      spent: () => undefined,
      llmSpent: () => undefined,
      openRequests: () => undefined,
      save: () => undefined,
      error: fail,
    },
    newId,
    await KeptRuns.open(join(dir, 'runs.json'), fail),
    grants,
    new NodeTypes(APP_NODE_TYPES),
    await Ledger.open(join(dir, 'agent', 'ledger.jsonl'), fail),
  )
  const path = join(dir, 'take.mp4')
  await writeFile(path, Buffer.from('\x00\x00\x00\x18ftypisom'))
  video = await session.project.putFile(path)
  const shot = { people: '阿雨', scene: '港口', duration: '2s', held: true as const, references: '', source: '', imageIds: [] }
  save({
    story: {
      title: '归航',
      script: '',
      shots: [
        { ...shot, id: 'a', number: '1', action: '送别', sound: '阿雨：慢走。\n音效：雨声' },
        { ...shot, id: 'b', number: '2', action: '船开', sound: '' },
      ],
    },
  })
  firstCard = await card('a', 1)
  secondCard = await card('b', 2)
  const registry = new ToolRegistry()
  views = new Views({ present: () => true, emit: unused })
  open('cut-1')
  seen = []
  registerCutTools(registry, { newId, views, now: () => 100, catalog: () => NOTHING_OFFERED })
  dispatcher = new Dispatcher({
    registry,
    grants,
    session: () => session,
    turnCap: unused,
    missing: unused,
    spend: { run: unused, quote: unused },
    ask: unused,
    error: fail,
    newId,
  })
})

afterEach(async () => {
  await session.close()
  await rm(dir, { recursive: true, force: true })
})

function call(name: string, args: unknown, caller: Partial<CallerContext> = {}, tier: 'read' | 'edit' = 'edit') {
  const builtin = !caller.actor?.startsWith('external:')
  return dispatcher.call(
    name,
    args,
    {
      actor: 'agent:test',
      turn: 'cut-turn',
      turnLabel: 'Agent：剪片',
      signal: new AbortController().signal,
      ...(builtin && { client: 'tab' }),
      progress: (_text, position) => {
        if (position) seen.push(position)
      },
      ...caller,
    },
    { audience: builtin ? 'builtin' : 'mcp', tier },
  )
}

const edit = (operations: unknown[], caller?: Partial<CallerContext>) => call('edit_timeline', { ...target(), operations }, caller)
const expectEdit = async (operations: unknown[], caller?: Partial<CallerContext>) => {
  const result = await edit(operations, caller)
  expect(result.isError, result.text).toBeUndefined()
  return JSON.parse(result.text) as { rev: number; frames: number; created: string[] }
}

describe('live cut tools', () => {
  it('reads the calling page, its selected range, actual candidates and pinned settings without exposing media paths', async () => {
    const before = film()
    const story = { ...episode().story, shots: episode().story.shots.map((shot) => ({ ...shot, imageIds: [secondCard] })) }
    const to = replaceEpisode(before, {
      ...episode(),
      story,
      cuts: [emptyCut('cut-1'), emptyCut('other')],
      shots: [{ id: 'a', references: [{ entityId: 'person', revisionId: 'day' }] }],
    })
    const args = filmEdit(
      before,
      {
        ...to,
        preferences: [{ id: 'look', kind: 'look', text: '港口场景统一偏冷' }],
        entities: [
          {
            id: 'person',
            name: '阿雨',
            kind: 'character',
            current: 'night',
            revisions: [
              { id: 'day', created: 1, notes: '浅色雨衣', avoid: '帽子', references: [], variant: '' },
              { id: 'night', created: 2, notes: '黑衣', avoid: '', references: [], variant: '' },
            ],
          },
        ],
      },
      session.bus.document.nodes,
      20,
    )
    expect(session.execute({ command: 'film.save', args }, undefined).ok).toBe(true)
    open('other', 'another')
    const report = await call('read_cut', { range: { start: 0, end: 48 } })
    expect(report.isError, report.text).toBeUndefined()
    expect(JSON.parse(report.text)).toMatchObject({
      ...target(),
      frames: 96,
      selection: { selectedIds: ['a'], frame: 9, range: { start: 1, end: 24 }, box: [0.1, 0.2, 0.4, 0.8] },
      preferences: [{ id: 'look', kind: 'look', text: '港口场景统一偏冷' }],
      clips: [{ id: 'a', start: 0, frames: 48, source: { picture: 'p1', result: 0 } }],
      voiceCues: [{ speaker: '阿雨', text: '慢走。', start: 0, frames: 48 }],
      issues: [],
      shots: [
        {
          id: 'a',
          pictures: ['p2'],
          settings: [{ name: '阿雨', revisionId: 'day', notes: '浅色雨衣' }],
          versions: [
            { picture: 'p1', result: 0, available: true, inUse: true },
            { picture: 'p1', result: 1, ref: refOf(video), available: true, kind: 'video' },
          ],
        },
      ],
    })
    expect(report.text).not.toContain(video)
    expect(report.text).not.toContain(dir)
    expect(seen).toEqual([])
  })

  it('finds a shared audio-visual file by either generating card without sending the file or a path', async () => {
    await call('read_cut', {})
    const lookup = async (picture: string) => {
      const result = await call('search_cut_media', { ...target(), kind: 'video', picture })
      expect(result.text).not.toContain(video)
      expect(result.images).toBeUndefined()
      const { matches } = JSON.parse(result.text)
      expect(matches).toMatchObject([{ picture, result: 1, ref: expect.any(String) }])
      return matches[0].ref
    }
    expect(await lookup('p2')).toBe(await lookup('p1'))
  })

  it('pins a version only on its own shot, trims and splits in cut frames, and undoes the entire MCP task together', async () => {
    const caller = { actor: 'external:director' as const }
    await call('read_cut', {}, caller)
    expect((await edit([{ type: 'candidate', clip: 'a', picture: 'p2', result: 1 }], caller)).isError).toBe(true)
    const first = await expectEdit(
      [
        { type: 'candidate', clip: 'b', picture: 'p2', result: 1 },
        { type: 'trim', clip: 'b', edge: 'start', frames: 36 },
      ],
      caller,
    )
    expect(first.frames).toBe(84)
    expect(readImage(session.bus.document.nodes[secondCard])?.current).toBe(0)
    const { created } = await expectEdit([{ type: 'split', clip: 'b', at: 60 }], caller)
    expect(current().clips).toMatchObject([
      { id: 'a' },
      { id: 'b', frames: 12, inFrame: 12 },
      { id: created[0], frames: 24, inFrame: 24, source: { asset: video } },
    ])
    expect(seen.at(-1)).toMatchObject({ clip: created[0], frame: 60, rev: session.bus.rev })
    expect(session.bus.undoTurn('cut-turn', { actor: 'user' }).ok).toBe(true)
    expect(current().clips).toMatchObject([{ id: 'a' }, { id: 'b', frames: 48, follows: true, source: { kind: 'image' } }])
  })

  it('assembles missing shots and estimates reviewed dialogue without dropping an existing title, then applies editable motion and a portrait layout', async () => {
    save({ cuts: [{ ...emptyCut('cut-1'), captions: [{ id: 'name', lane: 1, text: '归航', frames: 24, start: 0 }] }] })
    await expectEdit([
      { type: 'assemble' },
      { type: 'pace', factor: 0.5 },
      { type: 'dialogue' },
      { type: 'layout', width: 1080, height: 1920 },
      { type: 'camera', preset: 'push' },
      { type: 'transition', clip: 'b', transition: 'push', frames: 6 },
      { type: 'style', caption: 'name', preset: 'title', style: { color: '#ffeeaa' } },
    ])
    const cut = playedCut(current())
    expect(cut).toMatchObject({
      width: 1080,
      height: 1920,
      clips: [
        { id: 'a', frames: 24 },
        { id: 'b', frames: 24, transition: 'push', transitionFrames: 6 },
      ],
      captions: [
        { id: 'name', lane: 1, style: { color: '#ffeeaa', font: 'serif' } },
        { text: '慢走。', start: 0, frames: 24, review: true },
      ],
    })
    expect(motionAt(cut.clips[0]!, 23).scale).toBeGreaterThan(motionAt(cut.clips[0]!, 0).scale)
    expect((await edit([{ type: 'dialogue' }])).isError).toBe(true)
    expect(episode().story.shots[0]?.duration).toBe('2s')
    const story = episode().story
    const shots = story.shots.map((s) => (s.id === 'a' ? { ...s, sound: '阿雨：等等。\n音效：雨声' } : s))
    const before = film()
    const revised = replaceEpisode(before, { ...episode(), story: { ...story, shots } })
    const args = filmChange(session.bus.document, before, revised, NOTHING_OFFERED, 101)
    expect(session.execute({ command: 'film.save', args }, undefined).ok).toBe(true)
    expect(current().captions.map((c) => c.text)).toEqual(['归航', '等等。'])
  })

  it('restores board order while retaining hand-edited durations and inserted pictures', async () => {
    await call('read_cut', {})
    await expectEdit([
      { type: 'move', ids: ['a'], delta: 48 },
      { type: 'trim', clip: 'a', edge: 'end', frames: 30 },
      { type: 'place', mode: 'bridge', clip: 'b', picture: 'p1', frames: 8 },
    ])
    expect(current().clips.map(({ shotId }) => shotId)).toEqual(['b', undefined, 'a'])
    await expectEdit([{ type: 'assemble' }])
    expect(current().clips.map(({ shotId, frames }) => [shotId, frames])).toEqual([
      ['a', 30],
      [undefined, 8],
      ['b', 48],
    ])
  })

  it('inserts a selected continuation and bridge, retaining neighbouring shots through a partial overwrite', async () => {
    await call('read_cut', {})
    const media = { type: 'place', picture: 'p1', result: 1, inFrame: 5, frames: 8 }
    await expectEdit([
      { ...media, mode: 'bridge', clip: 'a' },
      { ...media, mode: 'extend', clip: 'b' },
      { ...media, mode: 'overwrite', at: 60 },
      { ...media, mode: 'insert', at: 0 },
    ])
    const cut = playedCut(current())
    expect(filmLength(cut)).toBe(120)
    expect(cut.clips.map(({ shotId, frames }) => [shotId, frames])).toEqual([
      [undefined, 8],
      ['a', 48],
      [undefined, 8],
      ['b', 4],
      [undefined, 8],
      ['b', 36],
      [undefined, 8],
    ])
    expect(cut.clips[0]).toMatchObject({ source: { nodeId: firstCard }, inFrame: 5 })
  })

  it('moves grouped independent layers and edits gain and transform channels without erasing other keys', async () => {
    await call('read_cut', {})
    const media = { type: 'place', picture: 'p1', result: 1, at: 96, frames: 48 }
    await expectEdit([
      { ...media, mode: 'overlay', lane: 2 },
      { ...media, mode: 'audio', track: 'music', lane: 1 },
      { ...media, mode: 'audio', track: 'dialogue', at: 104, frames: 12 },
      { type: 'balance' },
      { type: 'title', text: '片尾', at: 100, frames: 24, lane: 3 },
    ])
    const original = current()
    const overlay = original.overlays![0]!.id
    const title = original.captions[0]!.id
    const music = original.sounds[0]!
    expect(motionAt(music, 10).volume).toBeLessThan(motionAt(music, 0).volume)
    await expectEdit([
      { type: 'group', ids: [overlay, title] },
      { type: 'move', ids: [overlay], delta: 12 },
      {
        type: 'keyframes',
        clip: overlay,
        keys: [
          { frame: 0, x: 0, opacity: 0 },
          { frame: 24, x: 1, opacity: 1 },
        ],
      },
      { type: 'transform', clip: overlay, values: { x: -0.15, scale: 0.5, rotation: 7 } },
      { type: 'camera', ids: [overlay], preset: 'still' },
      { type: 'mix', clip: music.id, fadeIn: 4, fadeOut: 6 },
    ])
    const cut = playedCut(current())
    expect(filmLength(cut)).toBe(156)
    expect(cut.overlays![0]).toMatchObject({ start: 108, volume: 0, lane: 2 })
    expect(cut.captions[0]).toMatchObject({ start: 112, text: '片尾', lane: 3 })
    expect(motionAt(cut.overlays![0]!, 12)).toMatchObject({ opacity: 0.5, x: -0.15, rotation: 7, scale: 0.5 })
    expect(cut.sounds[0]).toMatchObject({ fadeIn: 4, fadeOut: 6, keyframes: music.keyframes })
    const report = await call('read_cut', { itemId: title })
    expect(JSON.parse(report.text)).toMatchObject({ range: { start: 112, end: 136 }, clips: [], overlays: [{ id: overlay }] })
  })

  it('reads as selected what the question points at in this cut, whatever the page has selected since, and what was left out', async () => {
    const { documentId: _, rev: _rev, ...target } = JSON.parse((await call('read_cut', { range: { start: 0, end: 48 } })).text)
    const at = { episodeId: target.episodeId as string, cutId: target.cutId as string, fps: 24, frame: 7, selectedIds: ['asked'] }
    const leftOut = ['box' as const]
    const selection = async (cut: typeof at) => {
      const report = await call('read_cut', { range: { start: 0, end: 48 } }, { pointed: { page: 'edit', cut, leftOut } })
      return JSON.parse(report.text).selection
    }
    expect(await selection(at)).toEqual({ frame: 7, selectedIds: ['asked'], leftOut })
    expect(await selection({ ...at, episodeId: 'another' })).toEqual({ leftOut })
  })

  it('rejects stale projects, switched cuts, old revisions, cancellation, raw media and unapproved writes without partial edits', async () => {
    save({ cuts: [emptyCut('cut-1'), emptyCut('other')] })
    const operations = [{ type: 'layout', width: 1080, height: 1920 }]
    const prior = { ...target(), operations }
    expect((await call('edit_timeline', { ...prior, documentId: 'another-project' })).isError).toBe(true)
    open('other')
    expect((await call('edit_timeline', prior)).isError).toBe(true)
    open('cut-1')
    expect((await call('edit_timeline', prior, {}, 'read')).isError).toBe(true)
    expect((await edit(operations, { signal: AbortSignal.abort() })).isError).toBe(true)
    expect((await edit([{ type: 'place', mode: 'insert', at: 0, picture: firstCard }])).isError).toBe(true)
    await call('read_cut', {})
    expect((await edit([{ type: 'place', mode: 'insert', at: 0, picture: 'p1', asset: video }])).isError).toBe(true)
    expect(session.bus.rev).toBe(prior.rev)
    save({ name: '人工改名' })
    expect((await call('edit_timeline', prior)).isError).toBe(true)
    save({ cuts: [{ ...episode().cuts[0]!, locked: ['captions'] }, episode().cuts[1]!] })
    const rev = session.bus.rev
    expect((await edit([...operations, { type: 'title', at: 0, text: '未经许可', frames: 12 }])).isError).toBe(true)
    expect(session.bus.rev).toBe(rev)
    expect(episode().cuts[0]).toMatchObject({ width: 1920, height: 1080, captions: [], locked: ['captions'] })
  })

  it('keeps the active cut and its protected picture while making distinct pace alternatives as one undoable edit', async () => {
    const placed = current().clips.map(({ follows: _follows, ...clip }, i) => (i ? clip : { ...clip, protected: true as const }))
    save({ cuts: [{ ...emptyCut('cut-1'), clips: placed }] })
    const original = current()
    const request = {
      ...target(),
      variants: [
        { name: '留白', pace: 'calm' },
        { name: '追逐', pace: 'brisk' },
        { name: '广告', pace: 'commercial' },
      ],
    }
    expect((await call('create_cut_variants', request, {}, 'read')).isError).toBe(true)
    const result = await call('create_cut_variants', request)
    expect(result.isError, result.text).toBeUndefined()
    const cuts = episode().cuts
    expect(cuts.map((c) => c.name)).toEqual([original.name, '留白', '追逐', '广告'])
    expect(current()).toEqual(original)
    for (const c of cuts.slice(1)) expect(c.clips[0]).toEqual(cuts[0]!.clips[0])
    expect(cuts[1]!.clips[1]!.frames).toBeGreaterThan(cuts[2]!.clips[1]!.frames)
    expect((await call('create_cut_variants', request)).isError).toBe(true)
    expect(session.bus.undoTurn('cut-turn', { actor: 'user' })).toMatchObject({ ok: true })
    expect(episode().cuts).toEqual([cuts[0]])
  })

  it('refuses an entire grade batch when its last edit would move a protected shot by rippling an earlier one', async () => {
    const placed = current().clips.map(({ follows: _follows, ...clip }, i) => (i ? { ...clip, protected: true as const } : clip))
    save({ cuts: [{ ...emptyCut('cut-1'), clips: placed }] })
    const before = current()
    const grade = { exposure: -0.25, temperature: -0.1, saturation: 1, contrast: 1.2 }
    const failed = await edit([
      { type: 'grade', clip: 'a', grade },
      { type: 'trim', clip: 'a', edge: 'end', frames: 10 },
    ])
    expect(failed.isError).toBe(true)
    expect(current()).toEqual(before)
    await expectEdit([
      { type: 'grade', clip: 'a', grade },
      {
        type: 'keyframes',
        clip: 'a',
        keys: [
          { frame: 0, x: 0, ease: 'in' },
          { frame: 16, x: 1 },
        ],
      },
    ])
    expect(motionAt(current().clips[0]!, 8).x).toBeLessThan(0.5)
    expect(current().clips[0]!.grade).toEqual(grade)
  })

  it('delivers all long shot text in valid pages and rejects continuation after an edit', async () => {
    const source = '雨中\n"再见"'.repeat(Math.ceil(MAX_TEXT / 7)) + '夜/外'
    const { follows: _follows, shotId: _shot, ...clip } = current().clips[0]!
    const media = { ...clip.source!, name: 'C:\\private\\take.png' }
    save({
      name: '/private/episode',
      story: { ...episode().story, shots: [{ ...episode().story.shots[0]!, source }] },
      cuts: [
        {
          ...emptyCut('cut-1', 'token=private'),
          clips: [{ ...clip, name: '/private/clip', source: media }],
          overlays: [{ ...clip, id: 'overlay', name: '灯塔', source: media, lane: 1, start: 0 }],
          captions: [{ id: 'words', start: 0, frames: 24, text: '航程过了1/2' }],
          sounds: [
            {
              id: 'voice',
              track: 'dialogue',
              start: 0,
              frames: 24,
              inFrame: 0,
              source: { asset: video, kind: 'video', name: 'password=private' },
              volume: 1,
              fadeIn: 0,
              fadeOut: 0,
            },
          ],
        },
      ],
    })
    const first = JSON.parse((await call('read_cut', {})).text)
    const snapshot = target()
    views.forget('tab')
    let page = first
    let text = first.chunk
    while (page.nextOffset) {
      const report = await call('read_cut', { ...snapshot, offset: page.nextOffset })
      expect(report.text.length).toBeLessThanOrEqual(MAX_TEXT)
      page = JSON.parse(report.text)
      text += page.chunk
    }
    expect(text).not.toContain('private')
    expect(JSON.parse(text)).toMatchObject({
      shots: [{ source }],
      selection: { frame: 9 },
      overlays: [{ name: '灯塔', source: { ref: refOf(media.asset) } }],
      captions: [{ text: '航程过了1/2' }],
      sounds: [{ source: { ref: refOf(video) } }],
    })
    expect(seen).toEqual([])
    save({ name: '修改' })
    expect((await call('read_cut', { ...snapshot, offset: first.nextOffset })).isError).toBe(true)
  })
})
