import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fauxAgentModels, fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from '@picreation/agent/testing'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Components } from '../components'
import { shot as boardShot } from '../fakeFilm'
import { FilmJobs } from '../film/jobs'
import { produce } from '../film/production'
import { createKernel, type Kernel } from '../kernel'
import { loadSharp } from '../loadSharp'
import type { Principal } from '../shared/auth'
import type { CutDesk } from '../shared/cutDesk'
import { refOf } from '../shared/creationMedia'
import { exportIntentKey } from '../shared/exportIntent'
import { filmEdit, readFilm, replaceEpisode } from '../shared/film'
import { followCut, storedCut } from '../shared/followCut'
import { defaultRecipe, IMAGE, NOTHING_OFFERED } from '../shared/image'
import type { CallContext } from '../shared/rpc'
import type { TalkTurn } from '../shared/talk'
import type { WorkedOn } from '../shared/takes'
import { emptyCut, type Cut, type FilmClip, type FilmSource } from '../shared/timeline'

vi.mock(import('../film/production'), { spy: true })

const owner: Principal = {
  id: 'owner',
  kind: 'owner',
  name: 'Owner',
  createdAt: 0,
  expiresAt: null,
  scopes: ['view', 'edit', 'run', 'own'],
}
let root: string
let kernel: Kernel
type ToolArgs = NonNullable<Parameters<typeof fauxToolCall>[1]>
let request: { name: string; args: ToolArgs; readFirst?: boolean }
let reply: { text: string; images: number; isError: boolean }

// Script only the model's request. The actual agent, page authority, dispatcher, routes and project do the work.
const answer: FauxResponseStep = ({ messages }) => {
  const last = messages.at(-1)
  if (last?.role !== 'toolResult' && request.readFirst)
    return fauxAssistantMessage(fauxToolCall('read_film', {}), { stopReason: 'toolUse' })
  if (last?.role !== 'toolResult' || last.toolName === 'read_film')
    return fauxAssistantMessage(fauxToolCall(request.name, request.args), { stopReason: 'toolUse' })
  reply = {
    text: last.content.flatMap((block) => (block.type === 'text' ? block.text : [])).join(''),
    images: last.content.filter((block) => block.type === 'image').length,
    isError: last.isError,
  }
  return fauxAssistantMessage('完成')
}

const start = (steps: FauxResponseStep[] = Array.from({ length: 12 }, () => answer)) =>
  createKernel({
    projectsDir: join(root, 'projects'),
    dataDir: join(root, 'data'),
    version: '1.0',
    fakeBackend: true,
    agentModels: () => fauxAgentModels(steps),
  })

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'picreation-cut-delivery-'))
  kernel = await start()
})

afterEach(async () => {
  await kernel.close()
  await rm(root, { recursive: true, force: true })
})

const saved = async () => readFilm((await kernel.session()).document.nodes).film.episodes[0]!
const value = () => ({ ...emptyCut('cut-1'), width: 64, height: 36 })
async function save(cut: Cut, ...versions: Cut[]) {
  const { nodes } = (await kernel.session()).document
  const { film } = readFilm(nodes)
  const next = replaceEpisode(film, { ...film.episodes[0]!, cuts: [cut, ...versions].map((item) => storedCut(item)) })
  const result = await kernel.execute({ command: 'film.save', args: filmEdit(film, next, nodes, 1) })
  if (!result.ok) throw new Error(result.message)
}

async function call(name: string, args: ToolArgs, ctx: CallContext = { principal: owner }, review?: 'unverified', prompt = '剪辑') {
  const { documentId, rev } = await kernel.session()
  request = { name, args: { documentId, rev, episodeId: 'episode-1', cutId: 'cut-1', ...args } }
  const { turn } = (await kernel.dispatch('agentPrompt', [prompt], ctx)) as { turn: string }
  const receipt = async () => (await kernel.agentState()).receipts.find((r) => r.turn === turn)
  await expect.poll(receipt, { timeout: 8000 }).toMatchObject({ reply: '完成' })
  const ended = (await receipt())!
  expect(ended.outcome, ended.message).toBe(review ?? (reply.isError ? 'error' : 'done'))
  return { ...reply, receipt: ended }
}

async function dialogue(): Promise<Cut> {
  const bytes = Buffer.alloc(44 + 3 * 8000 * 2)
  bytes.write('RIFF')
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(8000, 24)
  bytes.writeUInt32LE(16000, 28)
  bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36)
  bytes.writeUInt32LE(bytes.length - 44, 40)
  const asset = await kernel.importMedia(
    (async function* () {
      yield bytes
    })(),
  )
  const source: FilmSource = { asset, name: '台词', kind: 'audio', duration: 3 }
  return {
    ...value(),
    sounds: [{ id: 'voice', start: 6, inFrame: 24, frames: 48, speed: 0.5, source, track: 'dialogue', volume: 1, fadeIn: 0, fadeOut: 0 }],
  }
}

const clip = (id: string, source: FilmSource): FilmClip => ({
  id,
  source,
  name: id,
  inFrame: 0,
  frames: 12,
  speed: 1,
  fit: 'cover',
  volume: 1,
  transition: 'cut',
  transitionFrames: 0,
})

const page = { client: 'editing', principal: owner }
async function decide(action: 'accept' | 'decline') {
  await expect.poll(async () => (await kernel.session()).asks.length).toBe(1)
  const [ask] = (await kernel.session()).asks
  await kernel.dispatch('answerAsk', [ask!.id, action === 'accept' ? { action, values: {} } : { action }], page)
  return ask!
}

const scene: FilmSource = { asset: 'a'.repeat(64) + '.png', kind: 'image', name: '海边' }
const couple = () => ({ ...value(), clips: [clip('alpha', scene), clip('beta', scene)] })
const framing = (clip: string, scale: number) => ({ type: 'transform', clip, values: { scale } })

it('holds an actual edit_timeline at review, writes only the chosen framing and reports its target', async () => {
  kernel.connect(page.client, owner)
  await save(couple())
  const { documentId, rev } = await kernel.session()
  request = {
    name: 'edit_timeline',
    args: {
      documentId,
      rev,
      episodeId: 'episode-1',
      cutId: 'cut-1',
      operations: [framing('alpha', 1.15), framing('beta', 1.25)],
      reason: '突出海浪',
    },
  }
  const { turn } = (await kernel.dispatch('agentPrompt', ['剪辑', null, true], page)) as { turn: string }
  await expect.poll(async () => (await kernel.agentState()).running.find((r) => r.turn === turn)?.desk?.pending).toBe(true)
  const original = await saved()
  expect((await kernel.session()).rev).toBe(rev)
  const desk = (await kernel.dispatch('agentCutDesk', [documentId, turn], page)) as CutDesk
  const visit = desk.visits[0]!
  expect(visit.reason).toBe('突出海浪')
  const group = visit.groups.find((g) => g.marks[0]?.item === 'alpha')!
  await kernel.dispatch(
    'agentCutDecide',
    [{ documentId, turn, version: desk.version, visit: visit.id, rev, action: 'accept', groups: [group.id] }],
    page,
  )
  await expect
    .poll(async () => (await kernel.agentState()).receipts.find((r) => r.turn === turn))
    .toMatchObject({ outcome: 'done', step: { clip: 'alpha' } })
  expect(JSON.parse(reply.text)).toMatchObject({ applied: 1, skipped: 1 })
  const changed = (await saved()).cuts[0]!.clips
  expect(changed[0]).toMatchObject({ transform: { scale: 1.15 } })
  expect(changed[1]).toEqual(original.cuts[0]!.clips[1])
  expect((await kernel.undoTurn(turn)).ok).toBe(true)
  expect(await saved()).toEqual(original)
})

async function pendingBatch(name: string, args: ToolArgs) {
  kernel.connect(page.client, owner)
  await save(couple())
  const original = await saved()
  const { documentId, rev } = await kernel.session()
  request = { name, args, readFirst: true }
  const { turn } = (await kernel.dispatch('agentPrompt', ['改剪辑', null, true], page)) as { turn: string }
  await expect.poll(async () => (await kernel.agentState()).running.find((r) => r.turn === turn)?.desk?.pending).toBe(true)
  const desk = (await kernel.dispatch('agentCutDesk', [documentId, turn], page)) as CutDesk
  const visit = desk.visits[0]!
  expect(await saved()).toEqual(original)
  expect((await kernel.session()).rev).toBe(rev)
  const groups = visit.groups.map((group) => group.id)
  const action = { documentId, turn, version: desk.version, visit: visit.id, rev, action: 'accept' }
  return { original, groups, action, visit, turn }
}

/** The two shots of the first cut, which nobody has edited: they show what their cards do. */
async function board() {
  const { nodes } = (await kernel.session()).document
  const { film } = readFilm(nodes)
  const [episode] = film.episodes
  const story = { ...episode!.story, shots: ['one', 'two'].map((id) => ({ ...boardShot(id), duration: '2 秒' })) }
  await kernel.execute({ command: 'film.save', args: filmEdit(film, replaceEpisode(film, { ...episode!, story }), nodes, 1) })
}
/** A card of shot `shotId` that has finished `asset`. */
async function finished(shotId: string, asset: string, more: object = {}) {
  const results = [{ asset, width: 64, height: 36, ...more }]
  const recipe = defaultRecipe({ model: 'moss', tier: 'high', width: 64, height: 64, count: 1 }, NOTHING_OFFERED)
  const params = { name: shotId, shotId, recipe, results, current: 0, size: 256 }
  const made = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
  expect(made).toMatchObject({ ok: true })
  return (made as { result: { id: string } }).result.id
}
const played = async () => {
  const { document } = await kernel.session()
  const [episode] = readFilm(document.nodes).film.episodes
  return followCut(document, episode!, episode!.cuts[0]!, NOTHING_OFFERED).clips
}

/** The card of shot `shotId` that was made last. */
const newest = async (shotId: string) =>
  Object.values((await kernel.session()).document.nodes)
    .filter(({ params }) => (params as { shotId?: string }).shotId === shotId)
    .at(-1)!.id

/** A step of 小派, `name` with `args`, that waits for the person, who takes all of it by `accept`. */
async function waits(name: string, args: ToolArgs) {
  kernel.connect(page.client, owner)
  const { documentId, rev } = await kernel.session()
  request = { name, args: { documentId, rev, episodeId: 'episode-1', cutId: 'cut-1', ...args } }
  const { turn } = (await kernel.dispatch('agentPrompt', ['剪短开头', null, true], page)) as { turn: string }
  const pending = async () => (await kernel.agentState()).running.find((r) => r.turn === turn)?.desk?.pending
  // As long as `call` gives a turn.
  await expect.poll(pending, { timeout: 8000 }).toBe(true)
  const { version, visits } = (await kernel.dispatch('agentCutDesk', [documentId, turn], page)) as CutDesk
  const [visit] = visits
  const accept = async (groups = visit!.groups.map((group) => group.id), pictures?: Record<string, string>) =>
    kernel.dispatch(
      'agentCutDecide',
      [
        {
          documentId,
          turn,
          version,
          visit: visit!.id,
          rev: (await kernel.session()).rev,
          action: 'accept',
          groups,
          ...(pictures && { pictures }),
        },
      ],
      page,
    )
  return { accept, visit: visit! }
}

/** 小派's trim of the first shot, which waits for the person while each shot comes to show one of `files`. */
async function trimWaits(files: string[], more: object = {}) {
  await board()
  const [clip] = await played()
  const { accept } = await waits('edit_timeline', { operations: [{ type: 'trim', clip: clip!.id, edge: 'end', frames: 24 }] })
  for (const [i, asset] of files.entries()) await finished(['one', 'two'][i]!, asset, more)
  return accept
}

it('lays a waiting proposal on the pictures that a batch filled its shots with', async () => {
  const files = ['1', '2'].map((digit) => `${digit.repeat(64)}.png`)
  const accept = await trimWaits(files)
  await accept()
  const clips = await played()
  expect(clips.map(({ source }) => source?.asset)).toEqual(files)
  expect(clips.map(({ frames }) => frames)).toEqual([24, 48])
})

it('keeps the version somebody chose for a shot while a proposal waited', async () => {
  const [first, other] = ['1', '3'].map((digit) => `${digit.repeat(64)}.png`)
  await finished('one', first!)
  const card = await finished('one', other!)
  const accept = await trimWaits([])
  expect(await kernel.execute({ command: 'shot.use', args: { shot: 'one', card, asset: other! } })).toMatchObject({ ok: true })
  await accept()
  expect((await saved()).shots).toMatchObject([{ id: 'one', card }])
  expect((await played())[0]).toMatchObject({ frames: 24, source: { asset: other } })
})

it('refuses a waiting trim of a video that the shot shows a longer one in place of, and says why', async () => {
  await board()
  const [short, long] = ['1', '3'].map((digit) => `${digit.repeat(64)}.mp4`)
  await finished('one', short!, { kind: 'video', duration: 5 })
  const card = await finished('one', long!, { kind: 'video', duration: 9 })
  const { source: _, ...own } = clip('own', scene)
  await save({ ...value(), edited: true, clips: [{ ...own, shotId: 'one', follows: true, frames: 48 }] })
  const accept = await trimWaits([])
  expect(await kernel.execute({ command: 'shot.use', args: { shot: 'one', card, asset: long! } })).toMatchObject({ ok: true })
  await expect(accept()).rejects.toThrow('镜头 1 的新画面时长不同')
  expect((await played())[0]!.frames).toBe(48)
})

it('refuses a waiting proposal once a shot shows a video that changes how long the cut runs', async () => {
  const accept = await trimWaits([`${'1'.repeat(64)}.mp4`], { kind: 'video', duration: 1 })
  await expect(accept()).rejects.toThrow('已变更')
  expect((await saved()).cuts[0]!.edited).toBeUndefined()
})

const copyWithNote = { copy: '副本', operations: [{ op: 'review', at: 3, text: '保留' }] }

it('refuses to accept a copy without its review note', async () => {
  const { original, groups, action, visit } = await pendingBatch('edit_cut', copyWithNote)
  expect(JSON.stringify(visit.groups)).toContain('保留')
  await expect(kernel.dispatch('agentCutDecide', [{ ...action, groups: groups.slice(0, 1) }], page)).rejects.toThrow('整组')
  expect(await saved()).toEqual(original)
  await kernel.dispatch('agentCutDecide', [{ ...action, groups: [] }], page)
})

it.each<{ name: string; args: ToolArgs; accept: boolean }>([
  { name: 'edit_cut', args: { operations: [{ op: 'rename', name: '海浪' }] }, accept: true },
  { name: 'edit_captions_and_sound', args: { operations: [{ op: 'caption', start: 0, frames: 6, text: '潮声' }] }, accept: false },
  { name: 'edit_cut', args: copyWithNote, accept: false },
])('holds the whole $name batch for a cut decision (accept: $accept)', async ({ name, args, accept }) => {
  const { original, groups, action, turn } = await pendingBatch(name, args)
  await kernel.dispatch('agentCutDecide', [{ ...action, groups: accept ? groups : [] }], page)
  await expect.poll(async () => (await kernel.agentState()).receipts.find((r) => r.turn === turn)).toMatchObject({ wrote: accept })
  expect(JSON.parse(reply.text)).toMatchObject({ changed: accept, applied: accept ? groups.length : 0 })
  const updated = await saved()
  expect(accept ? updated.cuts[0]!.name : updated).toEqual(accept ? '海浪' : original)
})

it('still returns usable version handles and writes immediately when the person did not request cut review', async () => {
  kernel.connect(page.client, owner)
  await save(couple())
  request = {
    name: 'edit_captions_and_sound',
    args: { copy: '字幕版', operations: [{ op: 'caption', start: 0, frames: 6, text: '潮声' }] },
    readFirst: true,
  }
  const { turn } = (await kernel.dispatch('agentPrompt', ['另存字幕版'], page)) as { turn: string }
  await expect.poll(async () => (await kernel.agentState()).receipts.find((r) => r.turn === turn)).toMatchObject({ wrote: true })
  expect(JSON.parse(reply.text)).toMatchObject({ copiedFrom: 'c1', cut: 'c2' })
  expect((await saved()).cuts).toMatchObject([{ captions: [] }, { name: '字幕版', captions: [{ text: '潮声' }] }])
})

it('can restore a complete directing decision without discarding a later manual change', async () => {
  kernel.connect(page.client, owner)
  const input = couple()
  await save(input)
  const result = await call(
    'produce_cut',
    {
      operation: {
        type: 'directionPlan',
        intent: '先给反应，再揭晓真相',
        roles: [
          { id: 'alpha', role: 'reveal' },
          { id: 'beta', role: 'reaction' },
        ],
      },
      apply: true,
    },
    page,
  )
  expect(result.isError, result.text).toBe(false)
  const moved = (await saved()).cuts[0]!
  expect(moved.clips.map((c) => c.id)).toEqual(['beta', 'alpha'])
  const { turn } = (await kernel.agentState()).receipts[0]!
  await save({ ...input, clips: input.clips.toReversed(), name: '人改过的片名' })
  const { documentId, rev } = await kernel.session()
  const desk = (await kernel.dispatch('agentCutDesk', [documentId, turn], page)) as CutDesk
  const visit = desk.visits[0]!
  expect(visit.groups).toHaveLength(1)
  await kernel.dispatch(
    'agentCutDecide',
    [{ documentId, turn, version: desk.version, visit: visit.id, rev, action: 'restore', groups: [visit.groups[0]!.id] }],
    page,
  )
  expect((await saved()).cuts[0]).toMatchObject({ name: '人改过的片名', clips: [{ id: 'alpha' }, { id: 'beta' }] })
  await kernel.undo()
  expect((await saved()).cuts[0]).toMatchObject({ name: '人改过的片名', clips: [{ id: 'beta' }, { id: 'alpha' }] })
})

it.each(['accept', 'decline'] as const)(
  'shows the exact line and respects %s without rewriting reviewed captions, locked versions or recordings',
  async (action) => {
    kernel.connect(page.client, owner)
    const before = '甲：开门。',
      after = '甲：先等一下。'
    const source = `风吹进来。\n${before}`
    const { nodes } = (await kernel.session()).document
    const { film } = readFilm(nodes)
    const episode = film.episodes[0]!
    const shot = boardShot('sea', { source, sound: before, anchor: { start: 0, end: source.length } })
    const cut: Cut = {
      ...value(),
      clips: [{ ...clip('one', scene), shotId: 'sea', frames: 72 }],
      sync: ['captions'],
      captions: [
        { id: 'board:auto', start: ['one', 0], frames: 36, text: '开门。', review: true },
        { id: 'manual', start: ['one', 36], frames: 36, text: '我改过的。' },
      ],
    }
    const next = replaceEpisode(film, {
      ...episode,
      story: { ...episode.story, script: source, shots: [shot] },
      cuts: [storedCut(cut), storedCut({ ...cut, id: 'backup', locked: ['captions'] })],
    })
    const saveResult = await kernel.execute({ command: 'film.save', args: filmEdit(film, next, nodes, 1) })
    if (!saveResult.ok) throw new Error(saveResult.message)
    const original = await saved()
    const inspect = await call('produce_cut', { operation: { type: 'rework', root: { shot: 'sea' }, action: 'inspect' } }, page)
    expect(inspect.isError, inspect.text).toBe(false)
    expect(JSON.parse(inspect.text)).toMatchObject({
      changed: false,
      rework: {
        targets: expect.arrayContaining([
          expect.objectContaining({ kind: 'caption', item: 'board:auto', cutId: cut.id, status: 'linked' }),
          expect.objectContaining({ kind: 'caption', item: 'manual', cutId: cut.id, status: 'check' }),
          expect.objectContaining({ kind: 'caption', item: 'board:auto', cutId: 'backup', status: 'locked' }),
        ]),
      },
    })
    expect(inspect.text).not.toContain(scene.asset)
    expect(inspect.text).not.toContain('风吹进来')
    const pending = call('revise_story_line', { shotId: shot.id, before, after }, page)
    expect((await decide(action)).details).toContainEqual({ type: 'diff', before, after })
    const edit = await pending
    const accepted = action === 'accept'
    expect(edit.isError, edit.text).toBe(!accepted)
    const expected = { accept: expect.objectContaining({ synced: 1, generated: false }), decline: expect.stringContaining('未确认') }
    expect(accepted ? JSON.parse(edit.text) : edit.text).toEqual(expected[action])
    const revised = await saved()
    expect(revised.story.script).toBe(accepted ? `风吹进来。\n${after}` : source)
    expect(revised.story.shots[0]!.sound).toBe(accepted ? after : before)
    expect(revised.cuts[0]!.captions.map((c) => c.text)).toEqual([accepted ? '先等一下。' : '开门。', '我改过的。'])
    expect(revised.cuts[1]).toEqual(original.cuts[1])
    if (accepted) await kernel.undoTurn(edit.receipt.turn)
    expect((await kernel.session()).runs).toEqual([])
    expect(await saved()).toEqual(original)
  },
)

it.each(['accept', 'decline'] as const)('keeps a local audit separate from its full repair plan, then respects %s', async (action) => {
  kernel.connect(page.client, owner)
  const captions = [
    { id: 'one', start: 0, frames: 12, text: '归航', style: { x: 1, y: 92 } },
    { id: 'two', start: 12, frames: 12, text: '起雾', style: { x: 99, y: 92 } },
  ]
  await save({ ...value(), captions })
  const audit = await call('finish_cut', { operation: { type: 'audit' } }, page)
  expect(audit.isError, audit.text).toBe(false)
  expect(audit.images).toBe(0)
  const before = await saved()
  const ids = before.reviews.filter((r) => r.finding?.code === 'caption').map((r) => r.id)
  expect(ids).toHaveLength(2)
  const work = call('finish_cut', { operation: { type: 'repair', ids } }, page)
  await expect.poll(async () => (await kernel.session()).asks.length).toBe(1)
  expect(await saved()).toEqual(before)
  const plan = await decide(action)
  expect(plan.details?.filter((detail) => detail.type === 'fact')).toHaveLength(2)
  const result = await work
  const accepted = action === 'accept'
  expect(result.isError, result.text).toBe(!accepted)
  const after = await saved()
  const safe = after.cuts[0]!.captions.map(({ style }) => style!.x! > 5 && style!.x! < 95)
  expect(safe).toEqual([accepted, accepted])
  expect(after.reviews.filter((r) => ids.includes(r.id)).map((r) => r.status)).toEqual(ids.map(() => (accepted ? 'changed' : 'open')))
  if (accepted) await kernel.undoTurn(result.receipt.turn)
  expect(await saved()).toEqual(before)
})

it('applies the original production preview once, with the same marker identity, then undoes the edit', async () => {
  await save(await dialogue())
  const operation = { type: 'chapters', action: 'add', name: '对白转折', kind: 'marker', start: 8, frames: 1 }
  const proposed = await call('produce_cut', { operation })
  expect(proposed.isError, proposed.text).toBe(false)
  const { preview, points } = JSON.parse(proposed.text) as { preview: string; points: { item: string }[] }
  expect((await saved()).cuts[0]!.chapters).toBeUndefined()
  const result = await call('apply_cut_production', { preview })
  expect(result.isError, result.text).toBe(false)
  expect((await saved()).cuts[0]!.chapters).toEqual([{ id: points[0]!.item, name: '对白转折', kind: 'marker', start: 8, frames: 1 }])
  expect((await call('apply_cut_production', { preview })).isError).toBe(true)
  expect((await kernel.undoTurn(result.receipt.turn)).ok).toBe(true)
  expect((await saved()).cuts[0]!.chapters).toBeUndefined()
})

it('applies a production preview to the pictures its shots came to show since', async () => {
  await board()
  const proposed = await call('produce_cut', {
    operation: { type: 'chapters', action: 'add', name: '涨潮', kind: 'marker', start: 8, frames: 1 },
  })
  expect(proposed.isError, proposed.text).toBe(false)
  const { preview } = JSON.parse(proposed.text) as { preview: string }
  const files = ['1', '2'].map((digit) => `${digit.repeat(64)}.png`)
  await finished('one', files[0]!)
  await finished('two', files[1]!)
  const result = await call('apply_cut_production', { preview })
  expect(result.isError, result.text).toBe(false)
  expect((await saved()).cuts[0]!.chapters).toMatchObject([{ name: '涨潮' }])
  expect((await played()).map(({ source }) => source?.asset)).toEqual(files)
})

/** Has the next tool put a picture of its own in the place of the first clip's: worked out of that, or a `candidate` made anew. */
function puts(candidate?: string, meanwhile?: () => Promise<unknown>, more: object = {}) {
  vi.mocked(produce).mockImplementationOnce(async ({ cut, dir, put }) => {
    const [first, ...rest] = cut.clips
    const { follows: _, ...own } = first!
    // In two steps, the second worked out of what the first made.
    const step = async (color: string, from: string) => {
      const file = join(dir, `${color}.png`)
      await writeFile(file, await blank(color))
      return put(file, [from])
    }
    const asset = candidate ?? (await step('green', await step('blue', first!.source!.asset)))
    await meanwhile?.()
    return {
      ...more,
      points: [],
      notices: [],
      cut: { ...cut, clips: [{ ...own, source: { asset, kind: 'image', name: '候选' } }, ...rest] },
    }
  })
}
const blank = async (background: string) =>
  (await loadSharp())({ create: { width: 64, height: 36, channels: 3, background } })
    .png()
    .toBuffer()
const file = (digit: string) => `${digit.repeat(64)}.png`
const picks = { type: 'selectTakes', action: 'select' } as const

it.each([
  ['one', '镜头 1 的画面已更新，请重新运行'],
  ['two', ''],
])('applies a file made of the picture of shot one unless a new one came: to shot %s', async (shot, refusal) => {
  await board()
  await finished('one', file('1'))
  const [first] = await played()
  puts()
  const { preview } = JSON.parse((await call('produce_cut', { operation: { ...picks, id: first!.id } })).text) as { preview: string }
  await finished(shot, file('2'))
  await kernel.execute({ command: 'shot.use', args: { shot, card: await newest(shot), asset: file('2') } })
  const result = await call('apply_cut_production', { preview })
  expect([result.isError, result.text.includes(refusal)]).toEqual([!!refusal, true])
  expect((await played())[0]!.source?.asset === file('2')).toBe(!!refusal)
})

it.each<
  [string, (at: Pick<Parameters<Kernel['finishFilm']>[0], 'documentId' | 'rev' | 'episodeId' | 'cut'>) => Promise<{ workedOn?: WorkedOn }>]
>([
  [
    '制作',
    (at) => (puts(file('9')), kernel.produceFilm({ ...at, operation: { type: 'selectTakes', action: 'select', id: 'one' } }, 'job')),
  ],
  ['质检', (at) => kernel.finishFilm({ ...at, operation: { type: 'audit' } }, 'job')],
  ['创作', (at) => kernel.composeFilm({ ...at, operation: { type: 'pacing', optimize: false } }, 'job')],
])('says with the answer of %s which pictures it is of, where one came after the page last heard', async (_, ask) => {
  await board()
  await finished('one', file('1'))
  const { documentId, rev, document } = await kernel.session()
  const episode = readFilm(document.nodes).film.episodes[0]!
  await finished('one', file('2'))
  await kernel.execute({ command: 'shot.use', args: { shot: 'one', card: await newest('one'), asset: file('2') } })
  const { workedOn } = await ask({ documentId, rev, episodeId: episode.id, cut: episode.cuts[0]! })
  expect(workedOn!.rev).toBeGreaterThan(rev)
  expect(workedOn!.cut.clips).toEqual(await played())
})

it('says with an answer that changes another version what that played, too', async () => {
  await board()
  await finished('one', file('1'))
  const [first] = await played()
  const other = { ...value(), id: 'other', clips: [{ ...first!, frames: 24 }] }
  const { film } = readFilm((await kernel.session()).document.nodes)
  const [episode] = film.episodes
  const cuts = [...episode!.cuts, storedCut(other)]
  const { nodes } = (await kernel.session()).document
  await kernel.execute({ command: 'film.save', args: filmEdit(film, replaceEpisode(film, { ...episode!, cuts }), nodes, 1) })
  const changed = { ...other, clips: other.clips.map((clip) => ({ ...clip, volume: 0 })) }
  vi.mocked(produce).mockResolvedValueOnce({ points: [], notices: [], otherCuts: [{ episodeId: episode!.id, cut: changed }] })
  const { documentId, rev } = await kernel.session()
  const at = { documentId, rev, episodeId: episode!.id, cut: (await saved()).cuts[0]! }
  const { workedOn } = await kernel.produceFilm({ ...at, operation: { type: 'selectTakes', action: 'select', id: first!.id } }, 'job')
  expect(workedOn!.others).toMatchObject([{ episodeId: episode!.id, cut: { id: 'other', clips: other.clips } }])
})

it('asks before a candidate takes the place of a picture that came since, and again of one that comes meanwhile', async () => {
  kernel.connect(page.client, owner)
  await board()
  await finished('one', file('1'))
  const [first] = await played()
  puts(file('9'))
  const { preview } = JSON.parse((await call('produce_cut', { operation: { ...picks, id: first!.id } }, page)).text) as { preview: string }
  const land = async (digit: string) => {
    await finished('one', file(digit))
    await kernel.execute({ command: 'shot.use', args: { shot: 'one', card: await newest('one'), asset: file(digit) } })
  }
  await land('2')
  const applying = call('apply_cut_production', { preview }, page)
  await expect.poll(async () => (await kernel.session()).asks.length).toBe(1)
  await land('3')
  const note = { type: 'text', text: '按镜头 1 之前的画面制作，应用后会替换新画面' }
  const asked = await decide('accept')
  expect(asked.details).toContainEqual(note)
  await expect.poll(async () => (await kernel.session()).asks.filter(({ id }) => id !== asked.id).length).toBe(1)
  expect((await played())[0]!.source?.asset).toBe(file('3'))
  expect((await decide('accept')).details).toContainEqual(note)
  expect((await applying).isError).toBe(false)
  expect((await played())[0]!.source?.asset).toBe(file('9'))
})

it('applies at once nothing that would replace a picture that came at work, unless a candidate is agreed to', async () => {
  kernel.connect(page.client, owner)
  await board()
  await finished('one', file('1'))
  const [first] = await played()
  const land = (digit: string) => async () => {
    await finished('one', file(digit))
    await kernel.execute({ command: 'shot.use', args: { shot: 'one', card: await newest('one'), asset: file(digit) } })
  }
  const args = { operation: { ...picks, id: first!.id }, apply: true }
  puts(undefined, land('2'))
  const refused = await call('produce_cut', args, page)
  expect([refused.isError, refused.text.includes('镜头 1 的画面已更新，请重新运行')]).toEqual([true, true])
  puts(file('9'), land('3'))
  const applying = call('produce_cut', args, page)
  const asked = await decide('decline')
  expect(asked.details).toContainEqual({ type: 'text', text: '按镜头 1 之前的画面制作，应用后会替换新画面' })
  await applying.catch(() => undefined)
  expect((await played())[0]!.source?.asset).toBe(file('3'))
})

it('puts a waiting candidate only over the picture that the person was told of', async () => {
  await board()
  await finished('one', file('1'))
  const [first] = await played()
  const { id } = first!
  puts(file('9'))
  const { accept, visit } = await waits('produce_cut', { operation: { ...picks, id }, apply: true })
  expect(visit.pictures).toEqual({ [id]: file('1') })
  const land = async (digit: string) => {
    await finished('one', file(digit))
    await kernel.execute({ command: 'shot.use', args: { shot: 'one', card: await newest('one'), asset: file(digit) } })
  }
  await land('2')
  await expect(accept()).rejects.toThrow('按镜头 1 之前的画面制作，应用后会替换新画面。请确认后再接受')
  await land('3')
  await expect(accept(undefined, { [id]: file('2') })).rejects.toThrow('按镜头 1 之前的画面制作，应用后会替换新画面。请确认后再接受')
  expect((await played())[0]!.source?.asset).toBe(file('3'))
  await accept(undefined, { [id]: file('3') })
  expect((await played())[0]!.source?.asset).toBe(file('9'))
})

it('takes no version that was picked for a shot before another picture came to it', async () => {
  await board()
  await finished('one', file('1'))
  const [first] = await played()
  const { rev } = await kernel.session()
  await finished('one', file('2'))
  await kernel.execute({ command: 'shot.use', args: { shot: 'one', card: await newest('one'), asset: file('2') } })
  const operation = { type: 'rework', action: 'replace', root: { shot: 'one' }, picks: [{ id: first!.id, ref: refOf(file('1')) }] }
  expect((await call('produce_cut', { operation, rev })).text).toContain('请重新查看当前剪辑')
  puts(file('1'))
  expect((await call('produce_cut', { operation })).isError).toBe(false)
})

it.each([
  ['lays a waiting picture over a whole clip only where the person was told of what that plays by now', true],
  ['takes a clip away whatever that plays by now', false],
])('%s', async (_, over) => {
  await board()
  await finished('one', file('1'))
  const [first] = await played()
  vi.mocked(produce).mockImplementationOnce(async ({ cut }) => {
    const { shotId: _shot, follows: _follows, ...own } = first!
    const placed = { ...own, id: 'over', source: { asset: file('9'), kind: 'image' as const, name: '候选' } }
    return { points: [], notices: [], cut: { ...cut, clips: [...(over ? [placed] : []), ...cut.clips.slice(1)] } }
  })
  const { accept } = await waits('produce_cut', { operation: { ...picks, id: first!.id }, apply: true })
  await finished('one', file('2'))
  await kernel.execute({ command: 'shot.use', args: { shot: 'one', card: await newest('one'), asset: file('2') } })
  const refused = await accept().then(
    () => '',
    (error: Error) => error.message,
  )
  expect(refused).toBe(over ? '按镜头 1 之前的画面制作，应用后会替换新画面。请确认后再接受' : '')
  if (over) await accept(undefined, { [first!.id]: file('2') })
  expect((await played()).map(({ source }) => source?.asset)).not.toContain(file('2'))
})

it.each([
  ['', undefined, '镜头 1 的画面已更新，请重新运行'],
  [' of a repair that was paid for', 1, '镜头 1 的画面已更新，修复未应用。已生成的候选保留在画布上，可直接选用'],
])(
  'tells the page which clips a waiting step%s worked into a file, and gives that up once one shows another picture',
  async (_, basedOn, refusal) => {
    await board()
    await finished('one', file('1'))
    const [first] = await played()
    puts(undefined, undefined, { ...(basedOn && { basedOn }) })
    const { accept, visit } = await waits('produce_cut', { operation: { ...picks, id: first!.id }, apply: true })
    expect([visit.made, visit.paid]).toEqual([[first!.id], basedOn && true])
    await finished('one', file('2'))
    await kernel.execute({ command: 'shot.use', args: { shot: 'one', card: await newest('one'), asset: file('2') } })
    await expect(accept()).rejects.toThrow(refusal)
    await accept([])
    expect((await played())[0]!.source?.asset).toBe(file('2'))
  },
)

it('keeps production instructions out of the cut when the owner declines the exact proposed memory', async () => {
  kernel.connect(page.client, owner)
  await save(await dialogue())
  const planned = call(
    'produce_cut',
    { operation: { type: 'director', action: 'remember', entries: [{ key: '灯塔', value: '深蓝色' }] }, apply: true },
    page,
  )
  expect((await decide('decline')).details).toContainEqual({ type: 'diff', before: '', after: '灯塔：深蓝色' })
  expect((await planned).isError).toBe(true)
  expect((await saved()).cuts[0]!.memory).toBeUndefined()
})

it('shows the selected words and exact span before an agent can send a single picture for review', async () => {
  kernel.connect(page.client, owner)
  const shot = clip('dawn', { asset: 'a'.repeat(64) + '.png', kind: 'image', name: '清晨' })
  await save({
    ...value(),
    clips: [shot, clip('evening', shot.source!)],
    captions: [
      { id: 'first', start: 0, frames: 10, text: '开场' },
      { id: 'last', start: 12, frames: 10, text: '秘密结局' },
    ],
  })
  const work = call('review_direction', { range: { start: 0, end: 12 }, script: true, apply: true }, page)
  await expect.poll(async () => (await kernel.session()).asks.length).toBe(1)
  const [pending] = (await kernel.session()).asks
  const others: Principal[] = [
    { ...owner, id: 'other' },
    { ...owner, scopes: ['view', 'edit', 'run'] },
    { ...owner, scopes: ['view', 'edit', 'own'] },
    { ...owner, device: { id: 'phone', name: 'Phone', kind: 'browser' } },
  ]
  for (const principal of others) {
    const other = { client: page.client, principal }
    await expect(kernel.dispatch('session', [], other)).resolves.toMatchObject({ asks: [] })
    await expect(kernel.dispatch('answerAsk', [pending!.id, { action: 'accept', values: {} }], other)).rejects.toMatchObject({
      code: 'refused',
    })
  }
  const ask = await decide('decline')
  expect(JSON.stringify(ask.details)).toContain('开场')
  expect(JSON.stringify(ask.details)).not.toContain('秘密结局')
  expect(await work).toMatchObject({ isError: true, images: 0 })
  expect((await saved()).reviews).toEqual([])
})

it('does not wait for direction approval when only a different principal is connected under the tab id', async () => {
  kernel.connect(page.client, { ...owner, id: 'other' })
  await save(couple())
  const result = await call('review_direction', { range: { start: 0, end: 12 } }, page)
  expect(result).toMatchObject({ isError: true, images: 0, text: expect.stringContaining('未确认') })
  expect((await kernel.session()).asks).toEqual([])
})

it('presents every selected repair and stops before rendering when the owner declines', async () => {
  kernel.connect(page.client, owner)
  await save({ ...value(), captions: [{ id: 'one', start: 0, frames: 12, text: '出发', style: { x: 1, y: 92 } }] })
  const audit = await call('finish_cut', { operation: { type: 'audit' } }, page)
  expect(audit.isError, audit.text).toBe(false)
  const before = await saved()
  const ids = before.reviews.filter((r) => r.finding?.code === 'caption').map((r) => r.id)
  const job = call('repair_cut', { operation: { type: 'repairLoop', ids, rounds: 2 } }, page)
  const plan = await decide('decline')
  expect(JSON.stringify(plan.details)).toContain('横向')
  expect(JSON.stringify(plan.details)).toContain('2 轮')
  expect((await job).isError).toBe(true)
  expect(await saved()).toEqual(before)
})

it('shares the ordered effects and title animation of an agent edit with the live cut and undoes them together', async () => {
  kernel.connect(page.client, owner)
  const source: FilmSource = { name: '镜头', asset: 'a'.repeat(64) + '.mp4', kind: 'video', duration: 2 }
  const captions = [{ id: 'title', lane: 1, start: 0, frames: 12, text: '灯塔' }]
  await save({ ...value(), clips: [clip('one', source), clip('two', source)], captions })
  const before = await saved()
  const effects: ToolArgs[] = [{ type: 'flipX' }, { type: 'grain', amount: 0.3, disabled: true }]
  const edits: ToolArgs[] = [
    { action: 'set', ids: ['one', 'two'], effects },
    { action: 'animate', ids: ['title'], animation: { type: 'rise', frames: 3 } },
  ]
  const result = await call('edit_timeline', { operations: edits.map((edit) => ({ type: 'effects', edit })) }, page)
  expect(result.isError, result.text).toBe(false)
  expect((await saved()).cuts[0]).toMatchObject({
    clips: [{ effects }, { effects }],
    captions: [{ animation: { type: 'rise', frames: 3 } }],
  })
  expect((await kernel.undoTurn(result.receipt.turn)).ok).toBe(true)
  expect(await saved()).toEqual(before)
})

it('only offers an editable handoff after explicit approval and keeps the download address out of model context', async () => {
  kernel.connect(page.client, owner)
  const asset = await kernel.importImage(
    await (
      await loadSharp()
    )({ create: { width: 64, height: 36, channels: 3, background: 'blue' } })
      .png()
      .toBuffer(),
  )
  await save({ ...value(), clips: [clip('a', { kind: 'image', name: '雨', asset })] })
  const links: string[] = []
  kernel.on('handoff', ({ download }) => links.push(download))
  const pack = () => call('handoff_cut', { options: { otio: true }, package: true }, page)
  const refused = pack()
  expect(JSON.stringify((await decide('decline')).details)).toContain('完整原片')
  await refused
  expect(links).toEqual([])
  const pending = pack()
  await decide('accept')
  const reply = await pending
  expect(reply.isError, reply.text).toBe(false)
  expect(links).toHaveLength(1)
  expect(kernel.download(links[0]!.split('/export/')[1]!.split('/')[0]!)?.type).toBe('application/zip')
  expect(reply.text).not.toContain(links[0]!)
  expect(JSON.parse(reply.text)).toMatchObject({ readyForSave: true })
})

it('previews a dialogue deletion without writing, shows the exact words, then removes the picture interval and allows undo', async () => {
  kernel.connect(page.client, owner)
  const asset = await kernel.importImage(
    await (
      await loadSharp()
    )({ create: { width: 64, height: 36, channels: 3, background: 'blue' } })
      .png()
      .toBuffer(),
  )
  const picture = clip('sea', { asset, name: '海', kind: 'image' })
  await save({
    ...value(),
    clips: [{ ...picture, frames: 48 }],
    captions: [
      { id: 'drop', start: 6, frames: 12, text: '再说一遍' },
      { id: 'keep', start: 24, frames: 12, text: '出发' },
    ],
  })
  const before = await saved()
  const operation = { type: 'transcript', action: 'delete', ids: ['drop'] }
  const preview = await call('compose_cut', { operation }, page)
  expect(preview.isError, preview.text).toBe(false)
  expect(JSON.parse(preview.text)).toMatchObject({ changed: false, frames: 36 })
  expect(await saved()).toEqual(before)
  const apply = () => call('compose_cut', { operation, apply: true }, page)
  const no = apply()
  expect((await decide('decline')).details).toContainEqual({ type: 'fact', label: '第 7 至 18 帧', value: '再说一遍' })
  expect((await no).isError).toBe(true)
  expect(await saved()).toEqual(before)
  const yes = apply()
  await decide('accept')
  const result = await yes
  expect(result.isError).toBe(false)
  const [after] = (await saved()).cuts
  expect(after!.clips.reduce((frames, item) => frames + item.frames, 0)).toBe(36)
  expect(after!.captions.map((cue) => cue.text)).toEqual(['出发'])
  expect((await kernel.undoTurn(result.receipt.turn)).ok).toBe(true)
  expect(await saved()).toEqual(before)
})

it('creates a bounded trailer as a separate cut without leaking footage past the chosen spoiler boundary', async () => {
  const sharp = await loadSharp()
  const clips = await Promise.all(
    ['red', 'green', 'blue', 'yellow'].map(async (background, index) => {
      const asset = await kernel.importImage(
        await sharp({ create: { width: 64, height: 36, channels: 3, background } })
          .png()
          .toBuffer(),
      )
      return { ...clip(`镜头 ${index}`, { asset, name: `画面 ${index}`, kind: 'image' }), frames: 72 }
    }),
  )
  await save({ ...value(), clips })
  const [before] = (await saved()).cuts
  const result = await call('compose_cut', {
    apply: true,
    operation: {
      type: 'trailer',
      frames: 120,
      spoilerFrom: 216,
      name: '先导预告',
      picks: ['镜头 0', '镜头 1', '镜头 2'],
    },
  })
  expect(result.isError, result.text).toBe(false)
  const { created } = JSON.parse(result.text)
  const episode = await saved()
  expect(episode.activeCut).toBe(before!.id)
  expect(episode.cuts[0]).toEqual(before)
  const trailer = episode.cuts[1]!
  expect(created).toEqual({ id: trailer.id, name: '先导预告' })
  expect(trailer.clips.map((c) => c.source?.asset)).not.toContain(clips[3]!.source!.asset)
  const duration = trailer.clips.reduce((sum, c) => sum + c.frames, 0)
  expect(duration).toBeGreaterThan(0)
  expect(duration).toBeLessThanOrEqual(120)
  expect((await kernel.undoTurn(result.receipt.turn)).ok).toBe(true)
  expect((await saved()).cuts).toEqual([before])
})

it('asks once for all eight source thumbnails and identifies the receiving model and each local frame', async () => {
  kernel.connect(page.client, owner)
  const cut = await seaAtNight(12)
  await save(cut)
  const frames = Array.from({ length: 8 }, (_, frame) => ({ clip: frame % 2 ? 'sea' : 'night', frame }))
  const reading = call('inspect_cut_frames', { frames }, page)
  const question = await decide('accept')
  expect(question.details).toContainEqual({ type: 'fact', label: '本轮接收模型', value: 'faux · faux-opus' })
  expect(question.details?.slice(-8)).toEqual(
    frames.map(({ clip, frame }) => ({ type: 'fact', label: clip === 'sea' ? '#396d9b' : '#000000', value: `第 ${frame + 1} 帧` })),
  )
  expect(await reading).toMatchObject({ images: 8, isError: false })
})

it.each(['accept', 'decline'] as const)('does not replace a source-only review with instructions to export after %s', async (action) => {
  kernel.connect(page.client, owner)
  await save(await seaAtNight(12))
  const { documentId, rev } = await kernel.session()
  request = { name: 'inspect_cut_frames', args: { documentId, rev, episodeId: 'episode-1', cutId: 'cut-1', frames: [{ clip: 'sea' }] } }
  const { turn } = (await kernel.dispatch('agentPrompt', ['只检查短片的素材中间帧，比较镜头，不看成片。'], page)) as { turn: string }
  await decide(action)
  const receipt = async () => (await kernel.agentState()).receipts.find((r) => r.turn === turn)
  await expect.poll(receipt).toMatchObject(action === 'accept' ? { outcome: 'done', reply: '完成' } : { outcome: 'aborted' })
  expect((await kernel.agentState()).creation).toBeUndefined()
})

it('sends no thumbnails if a clip is replaced while the batch is awaiting consent', async () => {
  kernel.connect(page.client, owner)
  const cut = await seaAtNight(12)
  await save(cut)
  const reading = call('inspect_cut_frames', { frames: [{ clip: 'sea' }, { clip: 'night' }] }, page)
  await expect.poll(async () => (await kernel.session()).asks.length).toBe(1)
  await save({ ...cut, clips: [clip('sea', cut.clips[1]!.source!), cut.clips[1]!] })
  await decide('accept')
  expect(await reading).toMatchObject({ images: 0, isError: true })
})

it('never sends a requested source frame from a local inspection after the user declines', async () => {
  kernel.connect(page.client, owner)
  const sharp = await loadSharp()
  const asset = await kernel.importImage(
    await sharp({ create: { width: 64, height: 36, channels: 3, background: 'blue' } })
      .png()
      .toBuffer(),
  )
  await save({ ...value(), clips: [clip('sea', { asset, name: '海边', kind: 'image' })] })
  const reading = call('inspect_cut_frames', { frames: [{ clip: 'sea', frame: 'first' }] }, page)
  const question = await decide('decline')
  expect(question.details).toContainEqual({ type: 'fact', label: '海边', value: '首帧' })
  expect(await reading).toMatchObject({ images: 0, isError: true })
})

it('keeps a project preference only after the author agrees to its exact text, never acting on the note as a command', async () => {
  kernel.connect(page.client, owner)
  const preference = { kind: 'sound', text: '旁白要清晰，不覆盖对白' }
  const writing = call('set_cut_preference', { preference }, page)
  const question = await decide('accept')
  expect(question.details).toContainEqual({ type: 'diff', before: '', after: preference.text })
  expect((await writing).isError).toBe(false)
  const read = async () => readFilm((await kernel.session()).document.nodes).film.preferences
  const [note] = (await read())!
  expect(note).toMatchObject(preference)
  const removing = call('set_cut_preference', { id: note!.id, preference: null }, page)
  await decide('decline')
  expect((await removing).isError).toBe(true)
  expect(await read()).toEqual([note])
})

it('maps source cues through a slow trim with no main picture, skips duplicates and undoes the captions as one step', async () => {
  await save(await dialogue())
  const args = { soundId: 'voice', timings: '1\n00:00:01,250 --> 00:00:01,750\n回家\n\n2\n00:00:01,750 --> 00:00:02,500\n去吧' }
  const result = await call('align_cut_captions', args)
  expect(result.isError, result.text).toBe(false)
  expect(JSON.parse(result.text)).toMatchObject({
    changed: 2,
    findings: [
      { start: 18, frames: 24 },
      { start: 42, frames: 12 },
    ],
  })
  expect((await saved()).cuts[0]!.captions).toMatchObject([
    { text: '回家', start: ['voice', 12], soundId: 'voice', review: true },
    { text: '去吧', start: ['voice', 36], soundId: 'voice', review: true },
  ])
  expect(JSON.parse((await call('align_cut_captions', args)).text)).toMatchObject({ changed: 0, duplicates: 2 })
  expect((await kernel.undoTurn(result.receipt.turn)).ok).toBe(true)
  expect((await saved()).cuts[0]!.captions).toEqual([])
})

it('keeps authored words, style and IDs when aligning them to externally supplied speech timings', async () => {
  const caption = { id: 'one', start: 10, frames: 2, text: '保留的字', style: { color: '#FFF0BE' } }
  await save({ ...(await dialogue()), captions: [caption] })
  const result = await call('align_cut_captions', {
    soundId: 'voice',
    captionIds: ['one'],
    clock: 'trim',
    timings: '1\n00:00:00,500 --> 00:00:01,000\n其他文字',
  })
  expect(result.isError, result.text).toBe(false)
  expect((await saved()).cuts[0]!.captions).toEqual([{ ...caption, frames: 24, start: ['voice', 24], soundId: 'voice', review: true }])
})

it('honors the page’s real ownership, run scope and remote flag and does not invent subtitles when Whisper is missing', async () => {
  await save(await dialogue())
  const transcribe = (ctx?: CallContext) => call('transcribe_cut', { soundId: 'voice' }, ctx)
  expect(await transcribe({ principal: { ...owner, kind: 'person', scopes: ['view', 'edit', 'run'] } })).toMatchObject({
    isError: true,
    text: expect.stringContaining('所有者'),
  })
  expect(await transcribe({ principal: { ...owner, scopes: ['view', 'edit', 'own'] } })).toMatchObject({
    isError: true,
    text: expect.stringContaining('starts runs'),
  })
  expect(await transcribe({ principal: owner, remote: true })).toMatchObject({ isError: true, text: expect.stringContaining('本机') })
  expect(await transcribe()).toMatchObject({ isError: true, text: expect.stringContaining('ggml-base.bin') })
  expect((await saved()).cuts[0]!.captions).toEqual([])
})

it('completes a read-only export check with an actionable blocker instead of reporting a failed delivery', async () => {
  const { documentId, rev } = await kernel.session()
  request = { name: 'audit_cut', args: { documentId, rev, episodeId: 'episode-1', cutId: 'cut-1' } }
  const { turn } = await kernel.agentPrompt('只检查短片《白帆》能不能导出 MP4，只用本机 GPU，不要下载。')
  await expect
    .poll(async () => (await kernel.agentState()).receipts[0])
    .toMatchObject({
      turn,
      outcome: 'done',
      reply: '完成',
      notes: ['时间线没有画面', '下一步：添加分镜或放入已有画面'],
    })
  expect((await kernel.agentState()).creation).toMatchObject({ state: 'blocked', checksOnly: true, reason: '时间线没有画面' })
  expect((await kernel.activity({})).entries.find((entry) => entry.turn === turn && entry.kind === 'end')).toMatchObject({
    outcome: 'done',
  })
  expect((await kernel.session()).rev).toBe(rev)
})

it('keeps a missing FFmpeg and its remedy ahead of a duration mismatch, including after reopening', async () => {
  await save(await seaAtNight(12))
  const { documentId, rev } = await kernel.session()
  request = { name: 'audit_cut', args: { documentId, rev, episodeId: 'episode-1', cutId: 'cut-1' } }
  const present = vi.spyOn(Components.prototype, 'present').mockResolvedValue(null)
  const reason = '导出预检未通过：没有可用的 FFmpeg'
  const next = '安装或修复 FFmpeg 后重新检查'
  const creation = { state: 'blocked', checksOnly: true, title: expect.stringContaining('30 秒'), reason, next }
  try {
    const { turn } = await kernel.agentPrompt('只检查 30 秒短片能否导出 MP4。')
    await expect
      .poll(async () => (await kernel.agentState()).receipts[0])
      .toMatchObject({
        turn,
        outcome: 'unverified',
        message: reason,
        reply: '完成',
      })
    expect((await kernel.agentState()).creation).toMatchObject(creation)
    expect((await kernel.activity({})).entries.find((entry) => entry.turn === turn && entry.kind === 'end')).toMatchObject({
      reason,
      creation,
    })
  } finally {
    present.mockRestore()
  }
  await kernel.close()
  kernel = await start()
  expect((await kernel.agentState()).creation).toMatchObject(creation)
})

it('pinpoints a shared-file clock slip and uncovered tail without claiming to have decoded missing media', async () => {
  const source: FilmSource = { asset: 'a'.repeat(64) + '.mp4', name: '画面', kind: 'video', duration: 3 }
  const cut: Cut = {
    ...value(),
    clips: [clip('film', source)],
    sync: [],
    sounds: [
      {
        id: 'voice',
        start: ['film', 0, 'cut'],
        frames: 12,
        inFrame: 2,
        speed: 1.5,
        track: 'dialogue',
        source,
        volume: 1,
        fadeIn: 0,
        fadeOut: 0,
      },
    ],
    captions: [{ id: 'later', start: 18, frames: 6, text: '台词', soundId: 'voice' }],
  }
  await save(cut)
  const result = await call('audit_cut', { range: { start: 4, end: 24 } }, { principal: owner }, 'unverified', '只检查成片能否导出')
  expect(result.isError, result.text).toBe(false)
  expect(result.images).toBe(0)
  expect(JSON.parse(result.text)).toMatchObject({
    findings: expect.arrayContaining([
      expect.objectContaining({ code: 'missing-media', blocking: true }),
      expect.objectContaining({ code: 'source-sync-drift', start: 4, end: 12, sourceFramesAhead: { first: 4, last: 7.5 } }),
      { code: 'black-background', start: 12, end: 24 },
      expect.objectContaining({ code: 'disjoint-caption', item: 'later' }),
    ]),
  })
})

it('delivers the requested language and length of each version without switching the open edit', async () => {
  kernel.connect(page.client, owner)
  const sharp = await loadSharp()
  const picture = async (background: string) =>
    kernel.importImage(
      await sharp({ create: { width: 64, height: 36, channels: 3, background } })
        .png()
        .toBuffer(),
    )
  const asset = await picture('#396d9b')
  const scene = clip('boat', { kind: 'image', name: '船', asset })
  const first = { ...value(), language: 'zh', clips: [scene], captions: [{ id: 'line', start: 0, frames: 10, text: '小船' }] }
  const other = {
    ...first,
    id: 'english',
    language: 'en',
    name: '译制',
    clips: [{ ...scene, source: { ...scene.source!, asset: await picture('black') }, frames: 16 }],
    captions: [{ id: 'line', start: 0, frames: 12, text: 'Boat' }],
  }
  await save(first, other)
  const result = await call(
    'export_cut',
    {
      outputs: [
        { name: '英文', format: 'webm', versionId: 'english', captions: 'srt' },
        { name: '中文', format: 'webm', captions: 'srt' },
      ],
    },
    page,
    'unverified',
  )
  expect(result.isError, result.text).toBe(false)
  const episode = await saved()
  expect(result.receipt.exportId).toBe(episode.exports.find((e) => e.cutId === other.id)!.id)
  expect(episode.exports).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ cutId: 'english', name: '英文', frames: 16, subtitles: expect.stringContaining('Boat') }),
      expect.objectContaining({ cutId: first.id, name: '中文', frames: 12, subtitles: expect.stringContaining('小船') }),
    ]),
  )
  expect(episode.activeCut).toBe(first.id)
})

async function seaAtNight(frames: number, night = '#000000') {
  const sharp = await loadSharp()
  const picture = async (background: string): Promise<FilmSource> => ({
    kind: 'image',
    name: background,
    asset: await kernel.importImage(
      await sharp({ create: { width: 64, height: 36, channels: 3, background } })
        .png()
        .toBuffer(),
    ),
  })
  return { ...value(), clips: [clip('sea', await picture('#396d9b')), { ...clip('night', await picture(night)), frames }] }
}

const useTool = (name: string, args: ToolArgs = {}) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' })

const exportCopy =
  (outputs: (copy: string) => ToolArgs[]): FauxResponseStep =>
  async () => {
    const { documentId, rev } = await kernel.session()
    const { id: episodeId, cuts } = await saved()
    return useTool('export_cut', { documentId, rev, episodeId, cutId: 'cut-1', outputs: outputs(cuts.at(-1)!.id) })
  }
const queueCopy = useTool('export_film', { cut: 'c3' })

it('keeps a queued export on the receipt through a later timeline check without crediting it again', async () => {
  const wait = useTool('wait_for_run', { runs: ['j1'] })
  const audit = async () => {
    const { documentId, rev } = await kernel.session()
    return useTool('audit_cut', { documentId, rev, episodeId: 'episode-1', cutId: 'cut-1', format: 'webm' })
  }
  const reply = fauxAssistantMessage('已导出 [短片]。')
  await kernel.close()
  kernel = await start([useTool('read_film'), useTool('export_film', { format: 'webm' }), wait, audit, reply, wait, audit, reply])
  kernel.connect(page.client, owner)
  const source = await seaAtNight(12)
  await save({ ...source, clips: source.clips.slice(0, 1) })
  const ask = async (text: string) => {
    const { turn } = (await kernel.dispatch('agentPrompt', [text], page)) as { turn: string }
    await expect.poll(async () => (await kernel.agentState()).receipts[0]?.turn, { timeout: 8000 }).toBe(turn)
    return (await kernel.agentState()).receipts[0]!
  }
  const first = await ask('导出短片 WebM，再检查剪辑。')
  const [record] = (await saved()).exports
  expect(first).toMatchObject({ outcome: 'done', exportId: record!.id })
  const second = await ask('查一下之前的导出记录。')
  expect(second.outcome).toBe('unverified')
  expect(second.exportId).toBeUndefined()
}, 15_000)

async function copyAndExport(
  prompt: string,
  steps: FauxResponseStep[],
  {
    review,
    instruction,
    name = '灯下回信版',
    fade,
  }: { review?: 'accept' | 'skip' | undefined; instruction?: string; name?: string | undefined; fade?: boolean } = {},
) {
  await kernel.close()
  kernel = await start([
    useTool('read_film'),
    useTool(review ? 'edit_cut' : 'edit_captions_and_sound', { copy: name }),
    ...steps,
    useTool('read_film', { cut: review === 'skip' ? 'c1' : 'c3', parts: ['cut'] }),
    ({ messages }) => {
      const result = messages.at(-1)
      if (result?.role !== 'toolResult' || result.content[0]?.type !== 'text' || result.isError) return fauxAssistantMessage('没有副本')
      return fauxAssistantMessage(JSON.parse(result.content[0].text).acceptance.delivered ? '已核验副本' : '未核验副本')
    },
  ])
  kernel.connect(page.client, owner)
  const sea = await seaAtNight(6)
  const source = { ...sea, name: '归途慢推版', clips: fade ? sea.clips : sea.clips.slice(0, 1) }
  await save(source, { ...source, id: 'old', name: '灯下回信版' })
  const original = (await saved()).cuts[0]!
  const { documentId, rev } = await kernel.session()
  const { turn } = (await kernel.dispatch('agentPrompt', [prompt, null, !!review], page)) as { turn: string }
  if (review) {
    await expect.poll(async () => (await kernel.agentState()).running[0]?.desk?.pending).toBe(true)
    const desk = (await kernel.dispatch('agentCutDesk', [documentId, turn], page)) as CutDesk
    const visit = desk.visits[0]!
    const groups = review === 'accept' ? visit.groups.map((group) => group.id) : []
    await kernel.dispatch(
      'agentCutDecide',
      [{ documentId, turn, version: desk.version, visit: visit.id, rev, action: 'accept', groups, instruction }],
      page,
    )
  }
  await expect.poll(async () => (await kernel.agentState()).receipts[0]?.turn, { timeout: 8000 }).toBe(turn)
  const { entries } = await kernel.activity({})
  const checkpoint = entries.find((e) => e.tool === 'canvas_view')?.brief?.goal
  return { ...(await kernel.agentState()), checkpoint, episode: await saved(), original }
}

const requestCopy = '把「归途慢推版」另存为「灯下回信版」，只改副本，导出新版本 WebM。'
const wholeCopy = (versionId: string) => [{ format: 'webm', versionId }]

it.each([
  { prompt: requestCopy, review: undefined, steps: [exportCopy(wholeCopy)] },
  {
    prompt: 'Save “归途慢推版” as “灯下回信版”, then export the copy as WebM.',
    review: 'accept' as const,
    steps: [queueCopy, useTool('wait_for_run', { runs: ['j1'] })],
  },
  {
    prompt: '把「归途慢推版」另存为「灯下回信版」，导出副本 WebM。',
    review: 'accept' as const,
    instruction: '继续导出完整 WebM。',
    steps: [exportCopy((versionId) => [{ format: 'webm', versionId, range: { start: 0, end: 12 } }])],
  },
])('verifies and restores the exported copy without switching the open version: $prompt', async (test) => {
  const { creation, receipts, checkpoint, episode } = await copyAndExport(test.prompt, test.steps, test)
  const copy = episode.cuts[2]!
  expect(episode.activeCut).toBe('cut-1')
  expect(episode.exports[0]).toMatchObject({ cutId: copy.id, frames: 12 })
  expect(receipts[0]).toMatchObject({ outcome: 'done', reply: '已核验副本' })
  expect(creation).toMatchObject({ state: 'delivered', seconds: 0.5 })
  const delivery = {
    label: '验收成片',
    delivery: { episodeId: episode.id, exportId: episode.exports[0]!.id, asset: episode.exports[0]!.video.asset },
  }
  expect(creation?.steps).toContainEqual(expect.objectContaining(delivery))
  expect(checkpoint).toMatchObject({ cut: copy.id, format: 'webm' })
  await kernel.close()
  kernel = await start()
  const restored = (await kernel.agentState()).creation
  expect(restored).toMatchObject({ state: 'delivered', turn: creation!.turn })
  expect(restored?.steps).toContainEqual(expect.objectContaining(delivery))
})

it.each([
  { reason: 'the old version of the same name', outputs: () => wholeCopy('old') },
  { reason: 'a different copy', outputs: wholeCopy, name: '其他版本' },
  { reason: 'a one-frame-short preview', outputs: (versionId: string) => [{ format: 'webm', versionId, range: { start: 1, end: 12 } }] },
  { reason: 'two versions', outputs: (id: string) => [...wholeCopy(id), ...wholeCopy('cut-1')] },
  { reason: 'a rejected edit followed by an export of the original', outputs: () => wholeCopy('cut-1'), review: 'skip' as const },
])('does not deliver a requested copy on the strength of $reason', async (test) => {
  const { creation, checkpoint, episode } = await copyAndExport(requestCopy, [exportCopy(test.outputs)], test)
  expect(episode.exports[0]?.frames).toBeGreaterThan(0)
  expect(checkpoint?.cut).toBe('cut-1')
  expect(creation?.state).toBe('partial')
  expect(creation?.steps.some((step) => step.delivery)).toBe(false)
})

it('allows a separate corrected export after exporting the original by mistake', async () => {
  const { creation, episode, original } = await copyAndExport(requestCopy, [exportCopy(() => wholeCopy('cut-1')), exportCopy(wholeCopy)])
  expect(episode.exports.map((r) => r.cutId)).toEqual(expect.arrayContaining([original.id, episode.cuts[2]!.id]))
  expect(creation).toMatchObject({ state: 'delivered' })
})

it('does not present a delivered copy as the original after the person switches back', async () => {
  const { creation } = await copyAndExport('另存为「灯下回信版」，导出副本 WebM。', [
    exportCopy(wholeCopy),
    fauxAssistantMessage('已导出副本。'),
    fauxAssistantMessage('尚未导出原版。'),
  ])
  expect(creation?.state).toBe('delivered')
  const { turn } = (await kernel.dispatch('agentPrompt', ['导出原版 WebM。'], page)) as { turn: string }
  await expect.poll(async () => (await kernel.agentState()).creation).toMatchObject({ turn, state: 'partial' })
})

// Four turns, a kernel restart and up to four real encodes share this deadline.
it.each([false, true])('checks the named copy after exporting the original (exported: %s)', { timeout: 15_000 }, async (exported) => {
  const { creation, episode, original } = await copyAndExport(
    '把「归途慢推版」另存为「潮声寄远版」，只改副本，分成两段并导出 WebM。',
    [
      useTool('edit_cut', { cut: 'c3', operations: [{ op: 'split', item: 'i1', at: 6 }] }),
      exportCopy(wholeCopy),
      fauxAssistantMessage('已导出副本。'),
      exportCopy(() => wholeCopy('cut-1')),
      fauxAssistantMessage('已导出原版。'),
      useTool('read_film'),
      useTool('read_film', { cut: 'c3' }),
      useTool('edit_cut', { cut: 'c3', operations: [{ op: 'transition', item: 'i2', transition: 'dissolve', frames: 6 }] }),
      ...(exported ? [exportCopy(wholeCopy)] : []),
    ],
    { name: '潮声寄远版' },
  )
  expect(creation?.state).toBe('delivered')
  const copy = episode.cuts[2]!
  const ask = async (prompt: string) => {
    const { turn } = (await kernel.dispatch('agentPrompt', [prompt], page)) as { turn: string }
    await expect.poll(async () => (await kernel.agentState()).receipts[0]?.turn, { timeout: 8000 }).toBe(turn)
    return kernel.agentState()
  }
  expect((await ask('重新导出原版「归途慢推版」完整 WebM。')).creation?.state).toBe('delivered')
  const next = await ask('继续修改已有的「潮声寄远版」，把硬切改为 6 帧叠化。不要另存，保持总时长 0.5 秒。导出「潮声寄远版」完整 WebM。')
  const after = await saved()
  expect(after.cuts).toHaveLength(3)
  expect(after.cuts[0]).toEqual(original)
  expect(after.cuts[2]?.clips[1]).toMatchObject({ transition: 'dissolve', transitionFrames: 6 })
  expect(after.exports.map((e) => e.cutId)).toEqual(exported ? [copy.id, original.id, copy.id] : [original.id, copy.id])
  expect(next.receipts[0]?.reply).toBe(exported ? '已核验副本' : '未核验副本')
  expect(next.creation?.state).toBe(exported ? 'delivered' : 'blocked')
  await kernel.close()
  kernel = await start([exportCopy(() => wholeCopy('cut-1')), fauxAssistantMessage('已导出原版。')])
  expect((await kernel.agentState()).creation).toMatchObject({ turn: next.creation!.turn, state: next.creation!.state })
  const back = await ask(exported ? '导出原版 WebM。' : '导出原版「归途慢推版」完整 WebM。')
  expect(back.creation?.state).toBe('delivered')
  const { entries } = await kernel.activity({})
  expect(entries.find((e) => e.turn === back.creation!.turn && e.brief)?.brief?.goal.cut).toBe(original.id)
})

it.each(['灯下回信版', '未保存版'])('blocks an ambiguous or missing cut without losing the original: %s', async (name) => {
  const { creation } = await copyAndExport(requestCopy, [exportCopy(wholeCopy), fauxAssistantMessage('已导出副本。'), useTool('read_film')])
  expect(creation?.state).toBe('delivered')
  const { turn } = (await kernel.dispatch('agentPrompt', [`导出「${name}」完整 WebM。`], page)) as { turn: string }
  await expect.poll(async () => (await kernel.agentState()).receipts[0]).toMatchObject({ turn, reply: '未核验副本' })
  await kernel.close()
  kernel = await start([exportCopy(() => wholeCopy('cut-1')), fauxAssistantMessage('已导出原版。')])
  expect((await kernel.agentState()).creation).toMatchObject({ turn, state: 'blocked', reason: expect.stringContaining('唯一') })
  const resumed = (await kernel.dispatch('agentPrompt', ['导出原版 WebM。'], page)) as { turn: string }
  await expect
    .poll(async () => (await kernel.agentState()).creation, { timeout: 8000 })
    .toMatchObject({ turn: resumed.turn, state: 'delivered' })
  expect((await saved()).exports[0]?.cutId).toBe('cut-1')
})

it('keeps the original protected while finishing an already saved copy by name', async () => {
  const { episode } = await copyAndExport(
    '把「归途慢推版」另存为「潮声寄远版」，只改副本，导出 WebM。',
    [
      useTool('edit_cut', { operations: [{ op: 'trim', item: 'i1', frames: 6 }] }),
      fauxAssistantMessage('[partial] 已保存副本，尚未导出。'),
      useTool('read_film'),
      exportCopy(wholeCopy),
    ],
    { name: '潮声寄远版' },
  )
  expect(episode.exports).toEqual([])
  const { turn } = (await kernel.dispatch('agentPrompt', ['不要另存，继续导出「潮声寄远版」完整 WebM。'], page)) as { turn: string }
  await expect.poll(async () => (await kernel.agentState()).receipts[0]?.turn, { timeout: 8000 }).toBe(turn)
  expect((await saved()).exports[0]?.cutId).toBe(episode.cuts[2]!.id)
  expect((await kernel.agentState()).creation).toMatchObject({ turn, state: 'blocked', reason: expect.stringContaining('原版') })
})

it('blocks delivery after a trim to the original until the original is restored', async () => {
  const { creation, episode, original } = await copyAndExport(requestCopy, [
    useTool('edit_cut', { operations: [{ op: 'trim', item: 'i1', frames: 6 }] }),
    exportCopy(wholeCopy),
  ])
  expect(episode.exports[0]).toMatchObject({ cutId: episode.cuts[2]!.id, frames: 12 })
  expect(creation).toMatchObject({ state: 'blocked', reason: expect.stringContaining('原版') })
  const { nodes } = (await kernel.session()).document
  const { film } = readFilm(nodes)
  const next = replaceEpisode(film, { ...episode, cuts: [original, ...episode.cuts.slice(1)] })
  expect((await kernel.execute({ command: 'film.save', args: filmEdit(film, next, nodes, 2) })).ok).toBe(true)
  expect((await kernel.agentState()).creation?.state).toBe('delivered')
  await kernel.close()
  kernel = await start()
  expect((await kernel.agentState()).creation?.state).toBe('delivered')
})

it('can abandon a pending copy and deliver the original on explicit request', async () => {
  const { original } = await copyAndExport(requestCopy, [
    fauxAssistantMessage('[partial] 已保存副本，尚未导出。'),
    exportCopy(() => wholeCopy('cut-1')),
    fauxAssistantMessage('已导出原版。'),
  ])
  const { turn } = (await kernel.dispatch('agentPrompt', ['不要副本了，导出原版 WebM。'], page)) as { turn: string }
  await expect.poll(async () => (await kernel.agentState()).creation, { timeout: 8000 }).toMatchObject({ turn, state: 'delivered' })
  expect((await saved()).exports.map((r) => r.cutId)).toEqual([original.id])
})

it('resumes after saving a copy and delivers that version without copying it again', async () => {
  const { episode } = await copyAndExport(requestCopy, [
    fauxAssistantMessage('[partial] 已保存副本，尚未导出。'),
    useTool('read_film'),
    exportCopy(wholeCopy),
  ])
  const { documentId } = await kernel.session()
  const [task] = await kernel.agentRecoveries(documentId)
  const { turn } = await kernel.agentResume(documentId, task!.id)
  await expect.poll(async () => (await kernel.agentState()).creation, { timeout: 8000 }).toMatchObject({ turn, state: 'delivered' })
  expect((await saved()).exports[0]?.cutId).toBe(episode.cuts[2]!.id)
})

it.each([
  { after: 'the agent’s reply', wait: '' },
  { after: 'a request to keep waiting', wait: '继续等导出完成。' },
])('restores the copy when the queued export finishes after $after', async ({ wait }) => {
  const release = Promise.withResolvers<void>()
  const batch = FilmJobs.prototype.batch
  // Hold the renderer's queue slot until the requested turn is active, independent of encoder speed.
  const queued = vi.spyOn(FilmJobs.prototype, 'batch').mockImplementationOnce(function (this: FilmJobs, entries) {
    return batch.call(
      this,
      entries.map((entry) => ({ ...entry, turn: () => release.promise })),
    )
  })
  let turn: string
  try {
    const { receipts } = await copyAndExport(requestCopy, [queueCopy, fauxAssistantMessage('已加入导出队列')])
    turn = wait ? ((await kernel.dispatch('agentPrompt', [wait], page)) as { turn: string }).turn : receipts[0]!.turn
  } finally {
    queued.mockRestore()
    release.resolve()
  }
  await expect.poll(async () => (await kernel.agentState()).creation, { timeout: 8000 }).toMatchObject({ turn, state: 'delivered' })
  await kernel.close()
  kernel = await start()
  expect((await kernel.agentState()).creation).toMatchObject({ state: 'delivered', turn })
})

const inspectEvents = (range?: { start: number; end: number }) => async () => {
  const { documentId, rev } = await kernel.session()
  return useTool('review_edit_events', { documentId, rev, episodeId: 'episode-1', cutId: 'cut-1', ...(range && { range }) })
}
const renderCaptions = exportCopy(() => [{ format: 'webm', versionId: 'cut-1', captions: 'burn' }])
async function deliverCaptions() {
  kernel.connect(page.client, owner)
  const { turn } = (await kernel.dispatch('agentPrompt', ['核对字幕，导出完整短片 WebM，烧录字幕。'], page)) as { turn: string }
  await expect.poll(async () => (await kernel.agentState()).receipts[0]?.turn, { timeout: 8000 }).toBe(turn)
  return kernel.agentState()
}

it('opens the saved movie for review without claiming a flagged caption passed, even after a restart', async () => {
  await kernel.close()
  kernel = await start([inspectEvents(), renderCaptions, fauxAssistantMessage('已导出')])
  const source = await seaAtNight(12)
  const cut = { ...source, clips: source.clips.slice(0, 1) }
  // These tests render real glyphs; the CI image need not have a CJK font.
  const flagged = { ...cut, captions: [{ id: 'line', start: 0, frames: 12, text: 'Sea', style: { x: 1, y: 50 } }] }
  await save(flagged)
  const state = await deliverCaptions()
  expect(state.receipts[0]).toMatchObject({ outcome: 'unverified', message: expect.stringContaining('安全区') })
  const record = (await saved()).exports[0]!
  const pending = { state: 'partial', reason: expect.stringContaining('安全区') }
  expect(state.creation).toMatchObject(pending)
  expect(state.creation?.steps.at(-1)).toMatchObject({
    done: false,
    delivery: { exportId: record.id, reviewPoints: [{ frame: 0, reason: expect.stringContaining('安全区') }] },
  })
  await save({ ...flagged, name: '重新命名，字幕没改' })
  expect((await kernel.agentState()).creation).toMatchObject(pending)
  await kernel.close()
  kernel = await start([
    useTool('read_film'),
    fauxAssistantMessage('只读了工程。'),
    inspectEvents(),
    renderCaptions,
    fauxAssistantMessage('已导出'),
  ])
  expect((await kernel.agentState()).creation).toMatchObject(pending)
  const { turn } = await kernel.agentPrompt('继续上次的创作，保留我的修改。')
  await expect.poll(async () => (await kernel.agentState()).receipts[0]?.turn).toBe(turn)
  expect((await kernel.agentState()).creation).toMatchObject(pending)
  await save({ ...cut, captions: [{ id: 'line', start: 0, frames: 12, text: 'Sea', style: { x: 50, y: 50 } }] })
  expect((await deliverCaptions()).creation).toMatchObject({ state: 'delivered' })
}, 15_000)

it('keeps a distant caption on the saved movie when only the first warning is fixed and rechecked', async () => {
  const source = await seaAtNight(12)
  const cut = { ...source, clips: [{ ...source.clips[0]!, frames: 24 }] }
  const first = { id: 'early', start: 1, frames: 8, text: 'Sea', style: { x: 1, y: 50 } }
  const last = { id: 'late-private-cue', start: 13, frames: 8, text: 'Home', style: { x: 99, y: 50 } }
  await save({ ...cut, captions: [first, last] })
  await kernel.close()
  kernel = await start([inspectEvents(), renderCaptions, fauxAssistantMessage('已导出')])
  const initial = await deliverCaptions()
  expect(initial.creation?.steps.at(-1)?.delivery?.reviewPoints, initial.creation?.reason).toMatchObject([{ frame: 1 }, { frame: 13 }])
  await kernel.close()
  let prompt = ''
  kernel = await start([
    ({ messages }) => {
      prompt = JSON.stringify(messages)
      return inspectEvents({ start: 0, end: 10 })()
    },
    renderCaptions,
    fauxAssistantMessage('已导出'),
  ])
  await save({ ...cut, captions: [{ ...first, style: { x: 50, y: 50 } }, last] })
  const state = await deliverCaptions()
  expect(prompt).toContain('Film:')
  expect(prompt).not.toContain(last.id)
  expect(state.receipts[0]).toMatchObject({ outcome: 'unverified', message: expect.stringContaining('第 14 帧') })
  const delivery = { exportId: (await saved()).exports[0]!.id, reviewPoints: [{ frame: 13, reason: expect.stringContaining('安全区') }] }
  expect(state.creation?.steps.at(-1)).toMatchObject({ done: false, delivery })
  await kernel.close()
  kernel = await start()
  expect((await kernel.agentState()).creation?.steps.at(-1)).toMatchObject({ done: false, delivery })
}, 15_000)

it.each(['same', 'previous'])(
  'locates a visible title, not omitted dialogue, after a review in the %s turn',
  async (when) => {
    const source = await seaAtNight(12)
    const positions = [
      { id: 'line', start: 0, frames: 5, text: 'Welcome', style: { x: 1, y: 50 } },
      { id: 'title', start: 6, frames: 5, text: 'Wind', lane: 1, style: { x: 99, y: 50 } },
    ]
    await save({ ...source, clips: source.clips.slice(0, 1), captions: positions })
    await kernel.close()
    kernel = await start([
      inspectEvents(),
      ...(when === 'previous' ? [fauxAssistantMessage('已检查')] : []),
      exportCopy(() => [{ format: 'webm', versionId: 'cut-1', captions: 'none' }]),
      fauxAssistantMessage('已导出'),
    ])
    kernel.connect(page.client, owner)
    const ask = async (prompt: string) => {
      const { turn } = (await kernel.dispatch('agentPrompt', [prompt], page)) as { turn: string }
      await expect.poll(async () => (await kernel.agentState()).receipts[0]?.turn, { timeout: 8000 }).toBe(turn)
    }
    if (when === 'previous') await ask('请核对短片的字幕和标题。')
    await ask('复查剪辑后，导出无字幕短片 WebM。')
    const { creation, receipts } = await kernel.agentState()
    expect(creation?.steps.at(-1)?.delivery?.reviewPoints, creation?.reason).toMatchObject([{ frame: 6 }])
    expect(creation?.reason).toContain('第 7 帧')
    expect(receipts[0]).toMatchObject({
      outcome: 'unverified',
      message: creation?.reason,
      exportId: creation?.steps.at(-1)?.delivery?.exportId,
    })
  },
  15_000,
)

it('clears an earlier range finding after a clean review of the updated programme', async () => {
  const source = await seaAtNight(12)
  const cut = { ...source, clips: source.clips.slice(0, 1) }
  await save({ ...cut, captions: [{ id: 'line', start: 0, frames: 12, text: 'Sea', style: { x: 1, y: 50 } }] })
  await kernel.close()
  kernel = await start([
    inspectEvents({ start: 0, end: 12 }),
    async () => {
      await save({ ...cut, captions: [{ id: 'line', start: 0, frames: 12, text: 'Sea', style: { x: 50, y: 50 } }] })
      return inspectEvents()()
    },
    fauxAssistantMessage('已重新核对。'),
  ])
  kernel.connect(page.client, owner)
  const { turn } = (await kernel.dispatch('agentPrompt', ['复查剪辑字幕'], page)) as { turn: string }
  await expect.poll(async () => (await kernel.agentState()).receipts[0], { timeout: 8000 }).toMatchObject({ turn, outcome: 'done' })
}, 15_000)

it('keeps a hard colour cut and its export receipt in sync through confirmation, revocation and restart', async () => {
  await kernel.close()
  kernel = await start([inspectEvents(), () => useTool(request.name, request.args), answer])
  kernel.connect(page.client, owner)
  // Swap red and blue at the cut without introducing a second warning for brightness.
  const cut = await seaAtNight(12, '#9b6d39')
  await save(cut)
  const output = await call('export_cut', { outputs: wholeCopy('cut-1') }, page, 'unverified', '复查剪辑后，导出完整短片 WebM。')
  const { turn } = output.receipt
  const { id: episodeId, exports } = await saved()
  const { id: exportId, video } = exports[0]!
  const issue = expect.stringContaining('色彩变化')
  const pending = { turn, state: 'partial', reason: issue }
  const warning = { turn, exportId, outcome: 'unverified', message: issue }
  expect(JSON.parse(output.text)).toMatchObject({ exports: [{ exportId, needsReview: issue }] })
  expect(output.receipt).toMatchObject(warning)
  const { creation } = await kernel.agentState()
  expect(creation).toMatchObject(pending)
  const step = creation!.steps.at(-1)!
  expect(step).toMatchObject({
    done: false,
    delivery: { episodeId, exportId, asset: video.asset, reviewPoints: [{ frame: 12, reason: issue, intentKey: expect.any(String) }] },
  })
  const key = step.delivery!.reviewPoints![0]!.intentKey!
  const mark = async (intentional: boolean, intentKey = key) => {
    const { documentId, rev } = await kernel.session()
    return kernel.dispatch('agentExportDecision', [{ documentId, rev, episodeId, exportId, key: intentKey, intentional }], page)
  }
  await expect(mark(true, key + 'other')).rejects.toMatchObject({ code: 'conflict' })
  await mark(true)
  const accepted = await kernel.agentState()
  expect(accepted.creation).toMatchObject({ turn, state: 'delivered' })
  expect(accepted.creation?.steps.at(-1)).toMatchObject({ done: true, delivery: step.delivery })
  expect(accepted.receipts[0]).toMatchObject({ turn, exportId, outcome: 'done' })
  expect(accepted.receipts[0]?.message).toBeUndefined()
  await mark(false)
  const revoked = await kernel.agentState()
  expect(revoked.creation).toMatchObject(pending)
  expect(revoked.creation?.steps.at(-1)).toEqual(step)
  expect(revoked.receipts[0]).toMatchObject(warning)

  await mark(true)
  await kernel.close()
  kernel = await start()
  kernel.connect(page.client, owner)
  const restored = await kernel.agentState()
  expect(restored.exportIntents).toContain(key)
  const { documentId } = await kernel.session()
  const talk = (await kernel.dispatch('agentTalk', [documentId], page)) as TalkTurn[]
  expect(talk.find((t) => t.turn === turn)?.ended).toEqual(expect.not.objectContaining({ message: issue }))
  expect(talk.find((t) => t.turn === turn)?.ended).toMatchObject({ outcome: 'done', exportId })
  expect(restored.creation).toMatchObject({ turn, state: 'delivered' })
  expect(restored.creation?.steps.at(-1)).toMatchObject({ done: true, delivery: step.delivery })
  const audit = (review?: 'unverified') => call('audit_cut', { exportId }, page, review, '检查已导出的短片。')
  const checked = await audit()
  expect(checked.receipt.exportId).toBe(exportId)
  expect(JSON.parse(checked.text)).not.toHaveProperty('historicalExport.needsReview')
  await mark(false)
  expect(JSON.parse((await audit('unverified')).text)).toMatchObject({ historicalExport: { exportId, needsReview: issue } })

  await save({ ...cut, clips: cut.clips.slice(1) })
  await expect(mark(true)).rejects.toMatchObject({ code: 'conflict' })
}, 15_000)

it('keeps the black tail on a queued export when a later colour review is accepted', async () => {
  await kernel.close()
  kernel = await start([
    useTool('read_film'),
    useTool('export_film', { format: 'webm' }),
    useTool('wait_for_run', { runs: ['j1'] }),
    inspectEvents({ start: 10, end: 16 }),
    fauxAssistantMessage('已导出。'),
  ])
  kernel.connect(page.client, owner)
  const cut = await seaAtNight(12, '#9b6d39')
  const black = (await seaAtNight(6)).clips[1]!
  await save({ ...cut, clips: [...cut.clips, { ...black, id: 'tail' }] })
  const { turn } = (await kernel.dispatch('agentPrompt', ['导出短片 WebM，再复查剪辑。'], page)) as { turn: string }
  await expect.poll(async () => (await kernel.agentState()).receipts[0]?.turn, { timeout: 8000 }).toBe(turn)
  const { id: episodeId, exports } = await saved()
  const record = exports[0]!
  const tail = exportIntentKey(
    episodeId,
    record,
    record.warnings!.find((w) => w.code === 'black')!,
  )!
  const point = (await kernel.agentState()).creation?.steps.at(-1)?.delivery?.reviewPoints?.[0]
  expect(point?.reason).toContain('色彩变化')
  const { documentId, rev } = await kernel.session()
  const decide = async (key: string, intentional: boolean) => {
    await kernel.dispatch('agentExportDecision', [{ documentId, rev, episodeId, exportId: record.id, key, intentional }], page)
    return (await kernel.agentState()).receipts[0]
  }
  const pending = { outcome: 'unverified', message: expect.stringContaining('黑场') }
  expect(await decide(point!.intentKey!, true)).toMatchObject(pending)
  expect(await decide(tail, true)).toMatchObject({ outcome: 'done', exportId: record.id })
  expect(await decide(tail, false)).toMatchObject(pending)
}, 15_000)

it('keeps a copy’s measured warning until the person confirms it and reopens it on revocation', async () => {
  const { episode, creation, receipts } = await copyAndExport(requestCopy, [exportCopy(wholeCopy)], { fade: true })
  const record = episode.exports[0]!
  expect(creation).toMatchObject({ state: 'blocked', reason: expect.stringContaining('黑场') })
  expect(creation?.steps.some((step) => step.delivery)).toBe(false)
  expect(receipts[0]).toMatchObject({ outcome: 'unverified', exportId: record.id })
  const key = exportIntentKey(
    episode.id,
    record,
    record.warnings!.find((w) => w.code === 'black')!,
  )!
  const { documentId, rev } = await kernel.session()
  const input = { documentId, rev, episodeId: episode.id, exportId: record.id, key }
  await kernel.dispatch('agentExportDecision', [{ ...input, intentional: true }], page)
  const accepted = (await kernel.agentState()).creation
  expect(accepted?.state).toBe('delivered')
  expect(accepted?.steps.at(-1)?.delivery?.exportId).toBe(record.id)
  await kernel.dispatch('agentExportDecision', [{ ...input, intentional: false }], page)
  const revoked = (await kernel.agentState()).creation
  expect(revoked?.state).toBe('blocked')
  expect(revoked?.steps.some((step) => step.delivery)).toBe(false)
})

it('delivers both orientations from one cut and scopes the verified frames of a historical export to the selected range', async () => {
  const cut = await seaAtNight(12)
  await save(cut)
  kernel.connect(page.client, owner)
  const exporting = call(
    'export_cut',
    {
      includeStills: true,
      outputs: [
        { format: 'webm', orientation: 'landscape', size: { width: 64, height: 36 } },
        { format: 'webm', orientation: 'portrait', size: { width: 36, height: 64 }, range: { start: 8, end: 18 }, quality: 'draft' },
      ],
    },
    page,
    'unverified',
  )
  const plan = await decide('accept')
  expect(plan.details).toContainEqual({ type: 'fact', label: '本轮接收模型', value: 'faux · faux-opus' })
  expect(plan.details).toContainEqual({ type: 'fact', label: '剪辑范围', value: '第 9 至 18 帧' })
  const result = await exporting
  expect(result.isError, result.text).toBe(false)
  const episode = await saved()
  expect(episode.cuts).toEqual([storedCut(cut)])
  const portrait = episode.exports.find((record) => record.video.width === 36)!
  expect(result.images).toBe(6)
  expect(JSON.parse(result.text)).toMatchObject({
    exports: [
      { frames: 24, width: 64, height: 36 },
      { exportId: portrait.id, frames: 10, width: 36, height: 64, samples: [{ frame: 8 }, { frame: 13 }, { frame: 17 }] },
    ],
  })
  const selection = { format: 'webm', exportId: portrait.id, range: { start: 12, end: 15 } }
  const local = await call('audit_cut', selection, page, 'unverified')
  expect(local).toMatchObject({ isError: false, images: 0, receipt: { exportId: portrait.id, message: expect.stringContaining('黑场') } })
  const inspecting = call('audit_cut', { ...selection, includeStills: true }, page, 'unverified')
  expect((await decide('accept')).details).toContainEqual({
    type: 'fact',
    label: '成片范围',
    value: '第 5 至 7 帧（原剪辑第 13 至 15 帧）',
  })
  const audit = await inspecting
  expect(audit.images).toBe(1)
  expect(JSON.parse(audit.text)).toMatchObject({
    historicalExport: { samples: [{ frame: 13, image: 1 }] },
    findings: expect.arrayContaining([
      expect.objectContaining({ exportId: portrait.id, code: 'black', start: 12, end: 15, key: expect.any(String), accepted: false }),
    ]),
  })
})

const delivery = { outputs: [{ format: 'webm', name: '淡出' }] }

async function exportFade() {
  kernel.connect(page.client, owner)
  const cut = await seaAtNight(6)
  await save(cut)
  const output = await call('export_cut', delivery, page, 'unverified')
  const record = (await saved()).exports[0]!
  const { documentId, rev } = await kernel.session()
  const episodeId = 'episode-1'
  const key = exportIntentKey(
    episodeId,
    record,
    record.warnings!.find((warning) => warning.code === 'black')!,
  )!
  const risk = { exportId: record.id, key }
  expect(JSON.parse(output.text)).toMatchObject({
    exports: [expect.objectContaining({ needsReview: expect.stringContaining('黑场') })],
    findings: expect.arrayContaining([expect.objectContaining({ ...risk, code: 'black', start: 12, end: 18, accepted: false })]),
  })
  return { cut, record, risk, turn: output.receipt.turn, input: { documentId, rev, episodeId, ...risk, intentional: true } }
}

it('requires an explicit answer for the measured interval, rejects a stale yes and reopens the same receipts on revocation', async () => {
  const { cut, turn, risk, input } = await exportFade()
  const receipt = async (id = turn) => (await kernel.agentState()).receipts.find((item) => item.turn === id)
  const confirm = () => call('confirm_export_intent', risk, page)
  expect((await call('confirm_export_intent', { ...risk, intentional: true }, page)).isError).toBe(true)
  const declined = confirm()
  await expect.poll(async () => (await kernel.session()).asks.length).toBe(1)
  const [pending] = (await kernel.session()).asks
  const editor: Principal = { ...owner, id: 'another', kind: 'device', scopes: ['view', 'edit'] }
  await expect(
    kernel.dispatch('answerAsk', [pending!.id, { action: 'accept', values: {} }], { ...page, principal: editor }),
  ).rejects.toMatchObject({ code: 'refused' })
  const question = await decide('decline')
  expect(question.details).toContainEqual({ type: 'fact', label: '成片时段', value: '0.5–0.75 秒（第 13 至 18 帧）' })
  expect(await declined).toMatchObject({ isError: true, images: 0 })
  expect((await receipt())?.outcome).toBe('unverified')
  const stale = confirm()
  await expect.poll(async () => (await kernel.session()).asks.length).toBe(1)
  await save({ ...cut, name: '另一版' })
  await decide('accept')
  expect((await stale).isError).toBe(true)
  expect((await kernel.agentState()).exportIntents).toBeUndefined()

  const approved = confirm()
  await decide('accept')
  expect(await approved).toMatchObject({ isError: false, images: 0 })
  expect((await receipt())?.outcome).toBe('done')
  expect((await receipt())?.message).toBeUndefined()
  const inspected = await call('audit_cut', { exportId: risk.exportId, range: { start: 14, end: 16 } }, page)
  expect(inspected.images).toBe(0)
  const report = JSON.parse(inspected.text) as { historicalExport: object; findings: object[] }
  expect(report.historicalExport).not.toHaveProperty('needsReview')
  expect(report.findings).toContainEqual(expect.objectContaining({ ...risk, start: 14, end: 16, accepted: true }))
  await kernel.dispatch('agentExportDecision', [{ ...input, rev: (await kernel.session()).rev, intentional: false }], page)
  for (const id of [turn, inspected.receipt.turn])
    expect(await receipt(id)).toMatchObject({ outcome: 'unverified', exportId: risk.exportId })
  await kernel.close()
  kernel = await start()
  expect((await kernel.agentState()).exportIntents).toBeUndefined()
})

it('remembers an identical re-export across restart only for this account and project', async () => {
  const { input, record } = await exportFade()
  const unauthorized: Principal[] = [
    { ...owner, kind: 'agent' },
    { ...owner, scopes: ['view', 'own'] },
    { ...owner, scopes: ['view', 'edit'] },
  ]
  for (const principal of unauthorized)
    await expect(kernel.dispatch('agentExportDecision', [input], { principal })).rejects.toMatchObject({ code: 'forbidden' })
  for (const changed of [{ rev: input.rev - 1 }, { episodeId: 'other' }, { exportId: 'other' }, { key: input.key + 'other' }]) {
    await expect(kernel.dispatch('agentExportDecision', [{ ...input, ...changed }], page)).rejects.toMatchObject({ code: 'conflict' })
  }
  await kernel.dispatch('agentExportDecision', [input], page)
  const other = await kernel.dispatch('agentState', [], { principal: { ...owner, account: 'other' } })
  expect(other).not.toHaveProperty('exportIntents')
  await kernel.close()
  kernel = await start()
  kernel.connect(page.client, owner)
  expect((await kernel.agentState()).exportIntents).toEqual([input.key])
  const again = await call('export_cut', delivery, page)
  const latest = (await saved()).exports[0]!
  expect(latest.id).not.toBe(record.id)
  expect(latest.video.asset).toBe(record.video.asset)
  expect(JSON.parse(again.text)).toMatchObject({
    findings: expect.arrayContaining([expect.objectContaining({ exportId: latest.id, key: input.key, code: 'black', accepted: true })]),
  })
  expect(again.text).not.toContain('needsReview')
  await kernel.newProject()
  expect((await kernel.agentState()).exportIntents).toBeUndefined()
  await expect(kernel.dispatch('agentExportDecision', [input], page)).rejects.toMatchObject({ code: 'conflict' })
})

it('keeps a suspicious export editable, points to the exact risk and shares only the approved interval', async () => {
  kernel.connect(page.client, owner)
  const sharp = await loadSharp()
  const asset = await kernel.importImage(
    await sharp({ create: { width: 320, height: 180, channels: 3, background: '#679ab2' } })
      .png()
      .toBuffer(),
  )
  const take = { ...clip('light', { asset, name: '塔', kind: 'image', width: 320, height: 180 }), frames: 72 }
  const cut = {
    ...value(),
    width: 320,
    height: 180,
    clips: [take, { ...take, id: 'second', transform: { x: 0, y: 0.4, scale: 1, rotation: 0, opacity: 1 } }],
  }
  await save(cut)
  const output = await call('export_cut', { outputs: [{ format: 'mp4', name: '取景验证' }] }, page, 'unverified')
  const [record] = (await saved()).exports
  expect(output.images).toBe(0)
  expect(output.receipt).toMatchObject({ exportId: record!.id, message: expect.stringContaining('黑边') })
  expect(JSON.parse(output.text)).toMatchObject({
    findings: expect.arrayContaining([
      expect.objectContaining({ code: 'black-border', exportId: record!.id, message: expect.stringContaining('黑边') }),
    ]),
  })
  const shorter = { ...cut, fps: 30, clips: [take] }
  await save(shorter)
  const invalid = await call('audit_cut', { exportId: record!.id, includeStills: true, range: { start: 140, end: 148 } }, page)
  expect(invalid).toMatchObject({ isError: true, images: 0, text: expect.stringContaining('不属于') })
  const check = { exportId: record!.id, includeStills: true, range: { start: 94, end: 103 } }
  const declined = call('audit_cut', check, page, 'unverified', '只检查成片画面')
  expect((await decide('decline')).details).toContainEqual({ type: 'fact', label: '成片范围', value: '第 95 至 103 帧' })
  expect(await declined).toMatchObject({ isError: true, images: 0, receipt: { exportId: record!.id } })
  const approved = call('audit_cut', check, page, 'unverified', '只检查成片画面')
  await decide('accept')
  const result = await approved
  expect(result.images).toBe(1)
  expect(JSON.parse(result.text)).toMatchObject({
    historicalExport: { samples: [{ frame: 98, image: 1 }] },
    findings: expect.arrayContaining([expect.objectContaining({ code: 'black-border', start: 94, end: 103 })]),
  })
  expect((await saved()).cuts).toEqual([storedCut(shorter)])
})
it('keeps the terminal status of an export when a listener immediately starts another job', async () => {
  const jobs = new FilmJobs()
  const about = { id: 'first', cut: '片名', kind: 'export' as const, by: { id: 'owner', name: 'Owner' } }
  jobs.listen((job) => {
    if (job.id === 'first' && job.state === 'done')
      jobs.start({ ...about, id: 'second' }, async () => {
        throw new Error('second failed')
      })
  })
  jobs.start(about, async () => 'file')
  await expect(jobs.finished('first')).resolves.toMatchObject({ id: 'first', state: 'done' })
  await expect(jobs.finished('second')).resolves.toMatchObject({ id: 'second', state: 'failed' })
})
it('says a film job is all done only once it has ended, though its work reports all of it before the file is stored', async () => {
  const jobs = new FilmJobs()
  const stored = Promise.withResolvers<void>()
  const about = { id: 'film', cut: '片名', kind: 'export' as const, by: { id: 'owner', name: 'Owner' } }
  const { done } = jobs.start(about, async ({ progress }) => {
    progress(1)
    await stored.promise
  })
  expect(jobs.job).toMatchObject({ state: 'running', progress: 99 })
  stored.resolve()
  await done
  expect(jobs.job).toMatchObject({ state: 'done', progress: 100 })
})
