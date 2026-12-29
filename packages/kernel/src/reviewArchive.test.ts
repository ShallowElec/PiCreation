import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fauxAgentModels, fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from '@picreation/agent/testing'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { file } from './fakeFilm'
import { createKernel, type Kernel } from './kernel'
import { PROJECT_FILE } from './project'
import { privateProjectFolder } from './projectFiles'
import { ReviewArchive } from './reviewArchive'
import type { Principal } from './shared/auth'
import { chooseCut } from './shared/cutChanges'
import { filmEdit, readFilm, replaceEpisode } from './shared/film'
import { storedCut } from './shared/followCut'
import { reviewPrompt, type ReviewNote, type ReviewSubmission, type ReviewTarget } from './shared/reviewArchive'
import { emptyCut, type FilmClip } from './shared/timeline'

let kernel: Kernel
let root: string
let edit: NonNullable<Parameters<typeof fauxToolCall>[1]> | undefined
let requests: string[]
const answer: FauxResponseStep = ({ messages }) => {
  requests.push(JSON.stringify(messages))
  return !edit || messages.at(-1)?.role === 'toolResult'
    ? fauxAssistantMessage('已处理')
    : fauxAssistantMessage(fauxToolCall('edit_timeline', edit), { stopReason: 'toolUse' })
}
const start = () =>
  createKernel({
    dataDir: join(root, 'data'),
    projectsDir: join(root, 'projects'),
    version: '1.0',
    agentModels: () => fauxAgentModels([answer, answer, answer, answer]),
  })

const clip = (id: string, digit: string): FilmClip => ({
  id,
  name: id,
  source: { asset: file(digit, 'mp4'), kind: 'video', duration: 4, name: id },
  inFrame: 4,
  frames: 12,
  speed: 1,
  fit: 'cover',
  transition: 'cut',
  transitionFrames: 0,
  volume: 1,
})
const sea = clip('sea', 'a')
const lamp = clip('lamp', 'b')
async function save(...clips: FilmClip[]) {
  const { document } = await kernel.session()
  const { film } = readFilm(document.nodes)
  const cuts = ['cut-1', 'alternate'].map((id) => storedCut({ ...emptyCut(id), clips }))
  const next = replaceEpisode(film, { ...film.episodes[0]!, cuts })
  const outcome = await kernel.execute({ command: 'film.save', args: filmEdit(film, next, document.nodes, 1) })
  if (!outcome.ok) throw new Error(outcome.message)
}
async function current() {
  const { documentId, rev } = await kernel.session()
  return { target: { documentId, episodeId: 'episode-1', cutId: 'cut-1' }, rev }
}
async function reopen() {
  await kernel.close()
  kernel = await start()
  return current()
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'picreation-archive-'))
  requests = []
  edit = undefined
  kernel = await start()
  await save(sea, lamp)
})
afterEach(async () => {
  await kernel.close()
  await rm(root, { recursive: true, force: true })
})

const owner: Principal = { id: 'owner', name: '导演', kind: 'owner', createdAt: 0, expiresAt: null, scopes: ['view', 'edit', 'own'] }
const submission = (target: ReviewTarget, rev: number, notes: ReviewNote[]): ReviewSubmission => ({
  ...target,
  rev,
  ids: notes.map((note) => note.id),
  text: reviewPrompt(target, rev, 24, notes),
  provider: 'faux',
  model: 'faux-opus',
  billing: 'metered',
  cap: { currency: 'USD', amount: 1 },
})
const send = (client: string, request: ReviewSubmission) =>
  kernel.dispatch('agentReviewSend', [request], { client, principal: owner }) as ReturnType<Kernel['agentReviewSend']>

it('allows only one of two pages to submit the same ordered selection, sending only the approved notes', async () => {
  const { target, rev } = await current()
  const add = { ...target, rev, action: 'add' as const, frame: 1 }
  await kernel.agentReviewNote({ ...add, text: '海面减亮' })
  await kernel.agentReviewNote({ ...add, text: '灯塔延半秒', frame: 16, box: [0, 0, 0.5, 1] })
  const { notes } = await kernel.agentReviewNote({ ...add, text: '未选中的私密批注' })
  const request = submission(target, rev, [notes[1]!, notes[0]!])
  const first = kernel.connect('first', owner)
  const second = kernel.connect('second', owner)
  for (const change of [{ text: request.text + '另加费用' }, { ids: request.ids.toReversed() }, { model: 'another' }])
    await expect(send('first', { ...request, ...change })).rejects.toMatchObject({ code: 'conflict' })
  const results = await Promise.allSettled([send('first', request), send('second', request)])
  expect(results.map((item) => item.status).sort()).toEqual(['fulfilled', 'rejected'])
  const accepted = results.find((item) => item.status === 'fulfilled')!.value
  expect(accepted.history.notes.map((note) => !!note.sent)).toEqual([true, true, false])
  await expect.poll(async () => (await kernel.agentState()).receipts.find((r) => r.turn === accepted.turn)).toBeDefined()
  await expect(send('second', request)).rejects.toMatchObject({ code: 'conflict' })
  expect(requests).toHaveLength(1)
  expect(requests[0]).toMatch(/灯塔延半秒.*海面减亮/)
  expect(requests[0]).not.toContain('未选中的私密批注')
  for (const id of request.ids) expect(requests[0]).not.toContain(id)
  first()
  second()
  const reopened = await reopen()
  expect((await kernel.agentReviewHistory(reopened.target)).notes).toEqual(accepted.history.notes)
})

it('releases a durable note claim if the submitting page disconnects at the turn boundary', async () => {
  const { target, rev } = await current()
  const { notes } = await kernel.agentReviewNote({ ...target, rev, action: 'add', frame: 5, text: '重做开场' })
  const disconnect = kernel.connect('editing', owner)
  const submit = ReviewArchive.prototype.submit
  // Leave between the actual disk write and the service's synchronous last check, not before the request arrives.
  const interrupted = vi.spyOn(ReviewArchive.prototype, 'submit').mockImplementationOnce(function (
    this: ReviewArchive,
    session,
    caller,
    request,
    start,
  ) {
    return submit.call(this, session, caller, request, () => {
      disconnect()
      return start()
    })
  })
  try {
    await expect(send('editing', submission(target, rev, notes))).rejects.toMatchObject({ code: 'unavailable' })
  } finally {
    interrupted.mockRestore()
  }
  expect(requests).toEqual([])
  const reopened = await reopen()
  expect((await kernel.agentReviewHistory(reopened.target)).notes).toEqual(notes)
})

it('refuses a queued note when the same page reconnects as someone else', async () => {
  const { target, rev } = await current()
  const principal: Principal = { id: 'a', kind: 'person', name: '甲', createdAt: 0, expiresAt: null, scopes: ['view', 'edit'] }
  const client = 'reviewing'
  const leave = kernel.connect(client, principal)
  const pending = kernel.dispatch('agentReviewNote', [{ ...target, rev, action: 'add', frame: 2, text: '只发给甲' }], { client, principal })
  leave()
  const other = { ...principal, id: 'b' }
  const disconnect = kernel.connect(client, other)
  await expect(pending).rejects.toMatchObject({ code: 'unavailable' })
  for (const author of [principal, other])
    expect(await kernel.dispatch('agentReviewHistory', [target], { principal: author })).toEqual({ notes: [], records: [] })
  disconnect()
})

it('follows the same source frame after a trim, move and restart, never a replacement or another use of the same file', async () => {
  const { target, rev } = await current()
  const text = '灯太亮了'
  const {
    notes: [note],
  } = await kernel.agentReviewNote({ ...target, rev, action: 'add', frame: 18, box: [0.1, 0.2, 0.4, 0.6], text: ` ${text} ` })
  expect((await kernel.session()).rev).toBe(rev)
  await save({ ...lamp, inFrame: 8 }, sea)
  const opened = await reopen()
  await expect(kernel.agentReviewHistory(target)).rejects.toMatchObject({ code: 'conflict' })
  const list = () => kernel.agentReviewHistory(opened.target)
  expect((await list()).notes).toEqual([{ ...note, frame: 2, text, box: [0.1, 0.2, 0.4, 0.6] }])
  for (const replacement of [
    { ...lamp, source: sea.source },
    { ...lamp, inFrame: 20 },
    { ...lamp, excluded: true },
    { ...lamp, id: 'repeat' },
  ]) {
    await save(replacement, sea)
    expect((await list()).notes).toMatchObject([{ id: note!.id, frame: 18, stale: true }])
  }
  const input = { ...opened.target, rev: (await current()).rev, ids: [note!.id] }
  await expect(kernel.agentReviewSend(submission(opened.target, input.rev, [note!]))).rejects.toMatchObject({ code: 'conflict' })
  expect((await kernel.agentReviewNote({ ...input, action: 'remove' })).notes).toEqual([])
})

it('isolates an editor’s notes by account, principal, cut and project without giving agent tokens or viewers access', async () => {
  const { target, rev } = await current()
  const editor: Principal = {
    id: 'reviewer',
    kind: 'person',
    account: 'team',
    name: '甲',
    createdAt: 0,
    expiresAt: null,
    scopes: ['view', 'edit'],
  }
  const text = '这句对白要轻一点'
  const history = (target: ReviewTarget, principal: Principal) => kernel.dispatch('agentReviewHistory', [target], { principal })
  await kernel.dispatch('agentReviewNote', [{ ...target, rev, action: 'add', frame: 3, text }], { principal: editor })
  for (const other of [
    { ...editor, id: 'another' },
    { ...editor, account: 'other' },
    { ...editor, kind: 'device' as const },
  ])
    expect(await history(target, other)).toEqual({ notes: [], records: [] })
  expect(await history({ ...target, cutId: 'alternate' }, editor)).toEqual({ notes: [], records: [] })
  await expect(history({ ...target, cutId: 'unknown' }, editor)).rejects.toMatchObject({ code: 'conflict' })
  await expect(history(target, { ...editor, kind: 'agent' })).rejects.toMatchObject({ code: 'forbidden' })
  await expect(history(target, { ...editor, scopes: ['view'] })).rejects.toMatchObject({ code: 'forbidden' })
  const { dir } = (await kernel.session()).project
  await kernel.newProject()
  expect(await history((await current()).target, editor)).toEqual({ notes: [], records: [] })
  await kernel.openProject(dir)
  expect(await history((await current()).target, editor)).toMatchObject({ notes: [{ text }] })
  expect(await readFile(join(dir, PROJECT_FILE), 'utf8')).not.toContain(text)
})

it('restores a reviewer’s private notes with the project, not a new project at its former path', async () => {
  const { target, rev } = await current()
  const { notes } = await kernel.agentReviewNote({ ...target, rev, action: 'add', frame: 3, text: '别动海面' })
  const { dir } = (await kernel.session()).project
  await kernel.newProject()
  const { batch } = await kernel.trashProject(dir)
  await kernel.newProject()
  expect((await kernel.session()).project.dir).toBe(dir)
  expect((await kernel.agentReviewHistory((await current()).target)).notes).toEqual([])
  await kernel.restoreProject(batch)
  await kernel.openProject(`${dir} 3`)
  expect((await kernel.agentReviewHistory((await current()).target)).notes).toEqual(notes)
})

it.skipIf(process.platform === 'win32')('keeps the private review book readable only by its owner', async () => {
  const { target, rev } = await current()
  await kernel.agentReviewNote({ ...target, rev, action: 'add', frame: 3, text: '稍后切换' })
  const archive = join(await privateProjectFolder(join(root, 'data'), (await kernel.session()).project.dir), 'review-archive')
  const files = (await readdir(archive, { recursive: true })).filter((name) => name.endsWith('.json'))
  expect(files).not.toHaveLength(0)
  for (const name of files) expect((await stat(join(archive, name))).mode & 0o777).toBe(0o600)
})

it('serializes concurrent additions and rejects malformed, partial or out-of-date note operations without losing either note', async () => {
  const { target, rev } = await current()
  const add = { ...target, rev, action: 'add' as const, frame: 4, text: '原版' }
  await Promise.all([kernel.agentReviewNote(add), kernel.agentReviewNote({ ...add, text: '再试一次' })])
  const { notes } = await kernel.agentReviewHistory(target)
  expect(notes.map((item) => item.text).sort()).toEqual(['再试一次', '原版'])
  const ids = notes.map((item) => item.id)
  const remove = { ...target, rev, action: 'remove' as const, ids }
  for (const malformed of [
    { ...add, frame: 24 },
    { ...add, box: [0.9, 0.1, 0.2, 0.8] },
    { ...add, text: ' ' },
    { ...remove, ids: [...ids, ids[0]] },
    { ...remove, text: '附加' },
    { ...remove, action: 'sent' },
  ])
    await expect(kernel.dispatch('agentReviewNote', [malformed], {})).rejects.toMatchObject({ code: 'invalid' })
  await expect(kernel.agentReviewNote({ ...remove, ids: [ids[0]!, 'missing'] })).rejects.toMatchObject({ code: 'conflict' })
  expect((await kernel.agentReviewHistory(target)).notes).toEqual(notes)
  await save(lamp, sea)
  await expect(kernel.agentReviewNote(remove)).rejects.toMatchObject({ code: 'conflict' })
  await expect(kernel.agentReviewSend(submission(target, rev, notes))).rejects.toMatchObject({ code: 'conflict' })
  const reopened = await reopen()
  expect((await kernel.agentReviewHistory(reopened.target)).notes).toEqual(notes.map((item) => ({ ...item, frame: 16 })))
})

it('retains the original proposal and private reasons through a partial restore, another turn and a restart without reviving the desk', async () => {
  const { target, rev } = await current()
  const { documentId } = target
  const framing = (clip: string, scale: number) => ({ type: 'transform', clip, values: { scale } })
  const ended = (turn: string) =>
    expect.poll(async () => (await kernel.agentState()).receipts.find((r) => r.turn === turn)?.outcome).toBe('done')
  const decision = '保留灯塔的压迫感'
  const correction = '海面保持开阔'
  edit = { ...target, rev, operations: [framing(sea.id, 1.1), framing(lamp.id, 1.2)], reason: '突出远处灯塔' }
  const { turn } = await kernel.agentPrompt('调整构图', null, true)
  await expect.poll(async () => (await kernel.agentState()).running.find((r) => r.turn === turn)?.desk?.pending).toBe(true)
  expect((await kernel.agentReviewHistory(target)).records).toEqual([])
  const desk = await kernel.agentCutDesk(documentId, turn)
  const visit = desk.visits[0]!
  const group = (item: string) => visit.groups.find((g) => g.marks.some((mark) => mark.item === item))!.id
  const base = { documentId, turn, visit: visit.id }
  const accepted = await kernel.agentCutDecide({
    ...base,
    version: desk.version,
    rev,
    action: 'accept',
    groups: visit.groups.map((g) => g.id),
    decision,
  })
  await ended(turn)
  const [entry] = (await kernel.agentReviewHistory(target)).records
  const version = (await kernel.agentCutDesk(documentId, turn)).version
  const restore = { ...base, version, rev: accepted.rev, action: 'restore' as const, groups: [group(sea.id)], decision: correction }
  const restored = await kernel.agentCutDecide(restore)
  edit = { ...target, rev: restored.rev, operations: [framing(sea.id, 1.4)], reason: '试另一种构图' }
  const next = await kernel.agentPrompt('再改海面')
  await ended(next.turn)
  for (const reason of [decision, correction]) expect(requests.join('')).not.toContain(reason)
  const opened = await reopen()
  const { records } = await kernel.agentReviewHistory(opened.target)
  expect(records.map((r) => r.turn)).toEqual([next.turn, turn])
  expect(records[1]).toMatchObject({ id: entry!.id, visit: { reason: '突出远处灯塔', applied: [group(lamp.id)] } })
  expect(records[1]!.decision).toContain(decision)
  expect(records[1]!.decision).toContain(correction)
  const { before, after } = await kernel.agentReviewPreview(opened.target, entry!.id)
  expect(before.clips.map((c) => c.transform?.scale)).toEqual([undefined, undefined])
  expect(after.clips.map((c) => c.transform?.scale)).toEqual([1.1, 1.2])
  const applied = chooseCut(before, after, records[1]!.visit.applied)
  expect(applied.clips.map((c) => c.transform?.scale)).toEqual([undefined, 1.2])
  await expect(kernel.agentReviewPreview({ ...opened.target, cutId: 'alternate' }, entry!.id)).rejects.toMatchObject({ code: 'not-found' })
  await expect(kernel.agentCutDecide({ ...restore, rev: opened.rev, documentId: opened.target.documentId })).rejects.toMatchObject({
    code: 'not-found',
  })
})
