import { randomUUID } from 'node:crypto'
import { mkdtemp, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { builtinCommands, CommandBus, type Invocation, type ProjectDocument } from '@picreation/core'
import { expect, it, onTestFinished } from 'vitest'
import { APP_NODE_TYPES } from '../appManifest'
import { appCommands } from '../commands'
import { card, file, setup, shot } from '../fakeFilm'
import { NodeTypes } from '../nodeTypes'
import { Project } from '../project'
import type { Secrets, Vault } from '../secrets'
import type { Session } from '../session'
import { emptyEpisode, filmEdit, filmPlace, readFilm, replaceEpisode, type Episode } from '../shared/film'
import { editCut } from '../shared/editCut'
import { IMAGE } from '../shared/image'
import { emptyCut, type Cut, type FilmSource } from '../shared/timeline'
import { CollaborationClient } from './client'
import { peerMedia, snapshot, writeItem } from './document'
import { PeerFiles } from './peerMedia'
import { projectKey } from './storage'
import { PeerSync } from './sync'

const project = '22222222-2222-4222-8222-222222222222'
const media = (n: string, name: string) => ({ asset: `${n.repeat(64)}.png`, kind: 'image' as const, name })
/** An episode whose script and cut say which it is. */
const episode = (id: string, name: string, n: string) => {
  const clip = {
    id: 'clip',
    name,
    source: media(n, name),
    inFrame: 0,
    frames: 24,
    speed: 1,
    fit: 'cover' as const,
    transitionFrames: 0,
    volume: 1,
  }
  return {
    ...emptyEpisode(id, name),
    story: { title: name, script: name, shots: [] },
    cuts: [{ ...emptyCut('cut-1', name), clips: [{ ...clip, transition: 'cut' as const }] }],
  }
}
const host = (bus: CommandBus) =>
  ({
    documentId: '11111111-1111-4111-8111-111111111111',
    project: { name: '潮汐来信' },
    bus,
    execute: (request: Invocation) => bus.execute({ ...request, actor: 'user:peer' }),
    written: () => Promise.resolve(),
  }) as unknown as Session
/** A film of two episodes on the real bus, with the records of `damaged` as its file held them, and these cards on the canvas. */
const session = (damaged: Record<string, Record<string, unknown>> = {}, cards: ProjectDocument['nodes'] = {}) => {
  const { film } = readFilm({})
  const episodes = [episode('episode-1', '海面', 'a'), episode('two', '灯塔', 'b')]
  const records = Object.fromEntries(filmEdit(film, { ...film, episodes }, {}, 1).put.map(({ id, params }) => [id, params]))
  const nodes = Object.fromEntries(
    Object.entries({ ...records, ...damaged }).map(([id, params]) => [
      id,
      { id, type: filmPlace(id)!.type, position: { x: 0, y: 0 }, params },
    ]),
  )
  const types = new NodeTypes(APP_NODE_TYPES)
  const bus = new CommandBus([...builtinCommands, ...appCommands(() => null)], {
    newId: () => 'unused',
    document: { nodes: { ...nodes, ...cards }, edges: {} },
    onListenerError: (error) => {
      throw error
    },
    check: (changes, document) => types.check(changes, document),
  })
  return host(bus)
}

it.each([
  ['the first', { cuts: {} }, 'episode-1', '海面', 'a'],
  ['the one opened there', { episode: 'two', cuts: {} }, 'two', '灯塔', 'b'],
])('shows of a series the episode open at the owner’s page, %s, and only named media', (_, opened, id, name, n) => {
  const value = snapshot(session(), project, opened)
  expect(value).toMatchObject({ episode: name, media: [media(n, name)] })
  expect(value.items.map((item) => [item.key, item.name])).toEqual([
    [`story:${id}`, name],
    [`cut:${id}/cut-1`, name],
  ])
  expect(JSON.stringify(value)).not.toContain('recipe')
  expect(peerMedia(session(), opened)).toEqual([media(n, name)])
})

it.each<[string, string, Partial<Episode>]>([
  ['script', '起风了。', { story: { title: '灯塔', script: '起风了。', shots: [] } }],
  // Emptied by hand it stays empty, and does not follow the storyboard again.
  ['cut', JSON.stringify(emptyCut('cut-1', '粗剪')), { cuts: [{ ...emptyCut('cut-1', '粗剪'), edited: true }] }],
])('writes a member’s %s into the episode they were shown, and nothing else', async (kind, value, change) => {
  const at = session()
  const { film } = readFilm(at.bus.document.nodes)
  const opened = { episode: 'two', cuts: {} }
  const item = snapshot(at, project, opened).items.find((item) => item.kind === kind)!
  await writeItem(at, 'bob', item, value, opened)
  expect(readFilm(at.bus.document.nodes).film).toEqual(replaceEpisode(film, { ...film.episodes[1]!, ...change }))
})

it('neither projects private creative preferences nor changes them when a peer writes the script', async () => {
  const params = { kind: 'character', text: '女主角穿红衣' }
  const pref = { id: 'preference/costume', type: 'preference', params, position: { x: 0, y: 0 } }
  const at = host(setup([pref], { shots: [] }).bus)
  const opened = { cuts: {} }
  const value = snapshot(at, project, opened)
  expect(value).toEqual(snapshot(host(setup([], { shots: [] }).bus), project, opened))
  await writeItem(at, 'bob', value.items[0]!, '开场。', opened)
  expect(readFilm(at.bus.document.nodes).film.preferences).toEqual([{ id: 'costume', ...params }])
})

it('shares the editable timeline without sending, replacing or counting private production data against the wire limit', async () => {
  const film = setup([], { shots: [shot('s1')] })
  const template = { id: 'private-link', source: 'private-episode', part: 'intro' as const }
  const production = {
    direction: 'private-note',
    memory: Array.from({ length: 60 }, (_, i) => ({ key: `private-${i}`, value: 'x'.repeat(1800) })),
    cast: [{ speaker: '林晚', model: 'private-model', voice: 'private-voice' }],
    templateLinks: [{ ...template, sourceCut: 'private-cut', items: ['s1'], stamp: 'x'.repeat(43) }],
  }
  const chapters = [{ id: 'bell', name: '铃声', start: 2, frames: 1, kind: 'marker' as const }]
  film.editCut((cut) => ({ ...cut, ...production, chapters, clips: [{ ...cut.clips[0]!, template }], locked: ['picture'] }))
  const at = host(film.bus)
  const opened = { cuts: {} }
  const view = snapshot(at, project, opened)
  expect(JSON.stringify(view)).not.toContain('private')
  const item = view.items.find(({ kind }) => kind === 'cut')!
  const cut = JSON.parse(item.value) as Cut
  expect(cut.chapters).toEqual(chapters)
  await writeItem(at, 'bob', item, JSON.stringify({ ...cut, name: '粗剪' }), opened)
  expect(film.cut()).toMatchObject({ ...production, clips: [{ template }], chapters, name: '粗剪' })
})

it('shows a peer what the shots play in a cut nobody has edited, and stores only their trim of it', async () => {
  const film = setup([card('picture', [file('1')])], { shots: [shot('s1'), shot('s2')] })
  const at = host(film.bus)
  const item = snapshot(at, project, { cuts: {} }).items.find((item) => item.kind === 'cut')!
  const shown = JSON.parse(item.value) as Cut
  expect(shown.clips).toMatchObject([{ id: 's1', source: { asset: file('1') }, frames: 72 }, { id: 's2' }])
  const trimmed = editCut(shown, { type: 'rippleTrim', clip: 's1', frames: 24 })
  await writeItem(at, 'bob', item, JSON.stringify(trimmed), { cuts: {} })
  expect(film.episode().cuts[0]!.clips[0]).toEqual({
    ...{ id: 's1', shotId: 's1', frames: 24, speed: 1, volume: 1 },
    ...{ fit: 'cover', transition: 'cut', transitionFrames: 0 },
  })
})

it('shares a source kept only by an overlay and takes back a member’s move without losing the layer', async () => {
  const film = setup([], { shots: [] })
  const source = media('3', '片头')
  const overlay = {
    ...{ id: 'logo', source, name: source.name, lane: 2, start: 12, inFrame: 0, frames: 48, speed: 1, volume: 0 },
    ...{ fit: 'contain' as const, transition: 'cut' as const, transitionFrames: 0 },
    keyframes: [{ frame: 0, opacity: 0.5 }],
    blend: 'multiply' as const,
    effects: [{ type: 'mosaic' as const, amount: 0.25 }],
  }
  const adjustments = [{ id: 'soft', start: 12, frames: 48, name: '柔光', effects: [{ type: 'blur' as const, amount: 0.4 }] }]
  const captions = [{ id: 't', text: '海面', lane: 1, start: 0, frames: 12, animation: { type: 'pop' as const } }]
  film.editCut((cut) => ({ ...cut, overlays: [overlay], adjustments, captions }))
  const at = host(film.bus)
  const opened = { cuts: {} }
  const view = snapshot(at, project, opened)
  expect(view.media).toEqual([source])
  const item = view.items.find(({ kind }) => kind === 'cut')!
  const cut = JSON.parse(item.value) as Cut
  const overlays = [{ ...cut.overlays![0]!, start: 36 }]
  await writeItem(at, 'bob', item, JSON.stringify({ ...cut, overlays }), opened)
  expect(film.episode().cuts[0]).toMatchObject({ overlays: [{ ...overlay, start: 36 }], adjustments, captions })
})

it('offers only the open cut’s sources for transfers and edits, alongside exports and shown canvas results', async () => {
  const film = setup([card('poster', [file('4')])], { shots: [] })
  const layer = {
    ...episode('opening', '片头', '3').cuts[0]!.clips[0]!,
    lane: 1,
    start: 12,
    excluded: true,
  }
  const other = { ...emptyCut('other'), overlays: [layer] }
  const still = media('5', '剧照')
  const video = { asset: file('6', 'mp4'), kind: 'video' as const, name: '样片' }
  const exported = {
    id: 'sample',
    cutId: other.id,
    created: 1,
    name: video.name,
    video,
    frames: 24,
    fps: 24,
    stills: [still, still, still],
    audio: false,
    black: [],
  }
  expect(film.edit({ cuts: [emptyCut('cut-1'), other], exports: [exported] })).toMatchObject({ ok: true })
  const at = host(film.bus)
  const opened = { cuts: {} }
  const view = snapshot(at, project, opened)
  expect(view.media?.map(({ asset }) => asset)).toEqual([video.asset, still.asset, file('4')])
  const files = new PeerFiles({ owner: { current: () => at, opened: () => opened } })
  const request = `media:${JSON.stringify({ type: 'request', asset: layer.source.asset, offset: 0 })}`
  await expect(files.receive(request)).rejects.toThrow('媒体未获批准')
  const item = view.items.find(({ kind }) => kind === 'cut')!
  await expect(writeItem(at, 'bob', item, JSON.stringify({ ...other, id: 'cut-1' }), opened)).rejects.toThrow('未共享素材')
  const alternate = { cuts: { 'episode-1': 'other' } }
  expect(peerMedia(at, alternate)).toContainEqual(layer.source)
  expect(snapshot(at, project, alternate).media).toContainEqual(layer.source)
})

function collaboration() {
  let state: Secrets = {}
  const vault: Vault = { read: () => state, change: async (update) => (state = update(state)) }
  const client = new CollaborationClient({ vault })
  function invite(at: Session, id: string) {
    const link = { serviceId: project, room: randomUUID(), generation: 1, permission: 'edit' as const }
    const source = { project: id, current: () => at, opened: () => ({ cuts: {} }) }
    const owner = new PeerSync(vault, client, { ...link, self: 'host', peer: 'bob' }, source)
    const member = new PeerSync(vault, client, { ...link, self: 'bob', peer: 'host' }, undefined, () => at)
    const refresh = async () => {
      for (const part of (await owner.poll()).outgoing) await member.receive(part)
      return member.poll()
    }
    return { member, refresh }
  }
  return { vault, invite }
}

it('recovers a draft on a new invitation but not for a new project at the same path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'picreation-peer-draft-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const dir = join(root, 'film')
  const first = await Project.open(dir, 'Film', '0.1.0')
  const { vault, invite } = collaboration()
  const connect = async () => invite(host(setup([], { shots: [] }).bus), await projectKey(vault, dir))
  const original = await connect()
  const script = (await original.refresh()).document!.items[0]!
  await original.member.draft(script.key, '落潮了。')
  await original.member.close()
  await first.save(first.document)
  const again = await connect()
  expect((await again.refresh()).draft).toEqual({ key: script.key, value: '落潮了。', status: 'draft' })
  await again.member.close()

  await rename(dir, join(root, 'trash'))
  await Project.open(dir, 'Film', '0.1.0')
  const next = await connect()
  expect((await next.refresh()).draft).toBeUndefined()
})

it('closes oversized text without sharing a prefix or blocking edits to another shot', async () => {
  const long = 'x'.repeat(100001)
  const card = { id: 'words', type: 'text', position: { x: 0, y: 0 }, params: { name: '旁白', text: long } }
  const shots = [shot('a', { action: long }), shot('b', { action: '落潮' })]
  const film = setup([card], { shots })
  expect(film.edit({ story: { title: '', script: long, shots } })).toMatchObject({ ok: true })
  const at = host(film.bus)
  const { member, refresh } = collaboration().invite(at, project)
  const { document } = await refresh()
  expect(JSON.stringify(document)).not.toContain('xxxxxxxx')
  const item = (key: string) => document!.items.find((entry) => entry.key === key)!
  for (const key of ['story:episode-1', 'shot:episode-1/a', 'text:words']) {
    expect(item(key)).toMatchObject({ value: '', closed: true })
    await expect(member.draft(key, 'partial')).rejects.toThrow('只读')
  }
  const other = item('shot:episode-1/b')
  expect(other.value).toBe('落潮')
  await writeItem(at, 'bob', other, '涨潮', { cuts: {} })
  expect(film.episode().story).toMatchObject({ script: long, shots: [{ action: long }, { action: '涨潮' }] })
  expect(at.bus.document.nodes['words']!.params).toEqual(card.params)
})

it('closes an oversized tracked cut without closing the script or accepting a partial replacement', async () => {
  const film = setup([], { shots: ['a', 'b', 'c', 'd'].map((id) => shot(id)) })
  const at = host(film.bus)
  const opened = { cuts: {} }
  const { member, refresh } = collaboration().invite(at, project)
  const small = (await refresh()).document!.items.find(({ kind }) => kind === 'cut')!
  const draft = JSON.stringify(emptyCut('cut-1'))
  await member.draft(small.key, draft)

  const keys = Array.from({ length: 64 }, (_, frame) => ({ frame, x: frame / 64, y: 0.5 }))
  const mask = { shape: 'ellipse' as const, x: 0.5, y: 0.5, width: 0.2, height: 0.2, keys }
  const effects = Array.from({ length: 16 }, () => ({ type: 'blur' as const, amount: 0.5, mask }))
  const source = media('3', '跟踪画面')
  film.editCut((cut) => ({ ...cut, clips: cut.clips.map(({ follows: _, ...clip }) => ({ ...clip, effects, source })) }))
  expect(film.episode().cuts[0]!.clips[0]!.source).toEqual(source)
  const update = await refresh()
  const { items, rev } = update.document!
  expect(update.document!.media).toEqual([])
  expect(peerMedia(at, opened)).toEqual([])
  const item = items.find(({ kind }) => kind === 'cut')!
  expect(item).toMatchObject({ closed: true, value: '' })
  expect(item.name).toContain('只读')
  expect(update.draft).toMatchObject({ status: 'conflict', value: draft })
  await expect(member.submit(true, rev)).rejects.toThrow('只读')
  await member.discard()
  await expect(member.draft(item.key, draft)).rejects.toThrow('只读')
  const before = film.episode().cuts
  await expect(writeItem(at, 'bob', item, draft, opened)).rejects.toThrow('只读')
  await writeItem(
    at,
    'bob',
    items.find(({ kind }) => kind === 'script')!,
    '海面上起雾了。',
    opened,
  )
  expect(film.episode().story.script).toBe('海面上起雾了。')
  expect(film.episode().cuts).toEqual(before)
})

it('has a comment stay where it was shown last as a peer deletes the clip it is on', async () => {
  const at = session()
  const { nodes } = at.bus.document
  const { film } = readFilm(nodes)
  const review = { id: 'note', cutId: 'cut-1', created: 1, text: '太暗', author: '导演', assignee: '', status: 'open' as const }
  const reviews = [{ ...review, time: 9, clip: { id: 'clip', time: 0.5 } }]
  const args = filmEdit(film, replaceEpisode(film, { ...film.episodes[0]!, reviews }), nodes, 1)
  at.bus.execute({ command: 'film.save', args, actor: 'user' })
  const item = snapshot(at, project, { cuts: {} }).items.find(({ kind }) => kind === 'cut')!
  await writeItem(at, 'bob', item, JSON.stringify({ ...JSON.parse(item.value), clips: [] }), { cuts: {} })
  expect(readFilm(at.bus.document.nodes).film.episodes[0]).toMatchObject({ cuts: [{ clips: [] }], reviews: [{ time: 0.5 }] })
})

/** A project with a video on the canvas, what a member is offered of it, and how they put a source into the cut. */
function withVideo() {
  const video = { kind: 'video', asset: `${'c'.repeat(64)}.mp4`, width: 640, height: 360, duration: 5, poster: `${'d'.repeat(64)}.png` }
  const params = { name: '浪花', recipe: null, results: [video], current: 0, size: 320 }
  const at = session({}, { waves: { id: 'waves', type: IMAGE, position: { x: 0, y: 0 }, params } })
  const opened = { cuts: {} }
  const offers = () => snapshot(at, project, opened).media!.filter((source) => source.asset === video.asset)
  const put = async (source: FilmSource) => {
    const item = snapshot(at, project, opened).items.find(({ kind }) => kind === 'cut')!
    const cut = JSON.parse(item.value) as Cut
    await writeItem(at, 'bob', item, JSON.stringify({ ...cut, clips: [{ ...cut.clips[0]!, source }] }), opened)
    return readFilm(at.bus.document.nodes).film.episodes[0]!.cuts[0]!.clips[0]!.source
  }
  return { offers, put }
}

it('lets a member put a video of the canvas into a cut as it was offered, which is offered once then', async () => {
  const { offers, put } = withVideo()
  const [offered] = offers()
  expect(offered).toMatchObject({ name: '浪花', duration: 5 })
  expect(await put(offered!)).toEqual(offered)
  expect(offers()).toEqual([offered])
})

it.each<[string, Partial<FilmSource>]>([
  ['another file', { asset: `${'e'.repeat(64)}.mp4` }],
  ['another length', { duration: 50 }],
  ['another poster', { poster: `${'e'.repeat(64)}.png` }],
])('refuses a video in a cut that was offered with %s', async (_, change) => {
  const { offers, put } = withVideo()
  await expect(put({ ...offers()[0]!, ...change })).rejects.toThrow('剪辑引用了未共享素材')
})

it.each<[string, string, Record<string, unknown>, string, string]>([
  ['script', 'story/episode-1', { script: 7 }, '「海面」的剧本', '起风了。'],
  ['cut', 'cut/episode-1/cut-1', { name: '粗剪' }, '剪辑「粗剪」', JSON.stringify(emptyCut('cut-1', '预告片'))],
])('shows a %s it cannot read as closed, not as empty, and writes nothing over it', async (kind, id, params, name, value) => {
  const at = session({ [id]: params })
  const item = snapshot(at, project, { cuts: {} }).items.find((item) => item.kind === kind)!
  expect(item).toMatchObject({ name, value: '', closed: true })
  await expect(writeItem(at, 'bob', item, value, { cuts: {} })).rejects.toThrow(`无法读取${name}`)
  expect(at.bus.document.nodes[id]?.params).toEqual(params)
})
