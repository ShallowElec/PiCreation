import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fauxAgentModels, fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from '@picreation/agent/testing'
import sharp from 'sharp'
import { expect, it, onTestFinished } from 'vitest'
import { createKernel } from '../kernel'
import type { Principal } from '../shared/auth'
import { editEvents } from '../shared/editEvents'
import { filmEdit, readFilm, replaceEpisode } from '../shared/film'
import { storedCut } from '../shared/followCut'
import { emptyCut, playedCut, type Cut, type FilmClip } from '../shared/timeline'

const owner: Principal = { id: 'owner', kind: 'owner', name: 'Owner', createdAt: 0, expiresAt: null, scopes: ['view', 'edit', 'own'] }
const page = { client: 'editing', principal: owner }
type Args = NonNullable<Parameters<typeof fauxToolCall>[1]>

/** The model requests a probe. The kernel dispatches the tool, asks the page and composites real imported media. */
async function project() {
  const root = await mkdtemp(join(tmpdir(), 'picreation-cut-probe-'))
  let request: Args
  let reply: { text: string; images: string[]; isError: boolean }
  let oldImages = 0
  const answer: FauxResponseStep = ({ messages }) => {
    const last = messages.at(-1)
    if (last?.role !== 'toolResult') {
      oldImages = messages.flatMap((m) => (m.role === 'toolResult' ? m.content.filter((p) => p.type === 'image') : [])).length
      return fauxAssistantMessage(fauxToolCall('inspect_cut_event', request), { stopReason: 'toolUse' })
    }
    reply = {
      text: last.content.flatMap((part) => (part.type === 'text' ? part.text : [])).join(''),
      images: last.content.flatMap((part) => (part.type === 'image' ? part.data : [])),
      isError: last.isError,
    }
    return fauxAssistantMessage('完成')
  }
  const models = fauxAgentModels(Array.from({ length: 16 }, () => answer))
  const kernel = await createKernel({
    dataDir: join(root, 'data'),
    projectsDir: join(root, 'projects'),
    version: '1.0',
    fakeBackend: true,
    agentModels: () => models,
  })
  onTestFinished(async () => {
    await kernel.close()
    await rm(root, { recursive: true, force: true })
  })
  kernel.connect(page.client, owner)
  const green = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#00ff00' } })
    .png()
    .toBuffer()
  async function clip(id: string, background: string): Promise<FilmClip> {
    const asset = await kernel.importImage(
      await sharp({ create: { width: 64, height: 32, channels: 3, background } })
        .composite([{ input: green, left: 0, top: 0 }])
        .png()
        .toBuffer(),
    )
    return {
      id,
      name: '私有镜头',
      source: { name: '私有素材', asset, kind: 'image' },
      frames: 12,
      inFrame: 0,
      speed: 1,
      fit: 'cover',
      volume: 1,
      transition: 'cut',
      transitionFrames: 0,
    }
  }
  const cut: Cut = {
    ...emptyCut('cut-1'),
    width: 64,
    height: 32,
    clips: [await clip('first', '#ff0000'), await clip('second', '#0000ff')],
    captions: [{ id: 'line', start: 10, frames: 5, text: '私有字幕' }],
    muted: ['captions'],
  }
  async function save() {
    const { document, documentId } = await kernel.session()
    const { film } = readFilm(document.nodes)
    const episode = { ...film.episodes[0]!, cuts: [storedCut(cut)] }
    const result = await kernel.execute({ command: 'film.save', args: filmEdit(film, replaceEpisode(film, episode), document.nodes, 1) })
    if (!result.ok) throw new Error(result.message)
    return { documentId, rev: result.rev, cutId: cut.id, episodeId: episode.id }
  }
  const target = await save()
  const episode = readFilm((await kernel.session()).document.nodes).film.episodes[0]!
  const events = editEvents(playedCut(cut), episode)
  async function call(args: Args, caller = page, prompt = '核对画面') {
    request = { ...target, ...args }
    const { turn } = (await kernel.dispatch('agentPrompt', [prompt], caller)) as { turn: string }
    const receipt = async () => (await kernel.agentState()).receipts.find((r) => r.turn === turn)
    await expect.poll(receipt).toMatchObject({ reply: '完成' })
    return { ...reply, oldImages, receipt: (await receipt())! }
  }
  async function consent() {
    await expect.poll(async () => (await kernel.session()).asks.length).toBe(1)
    const ask = (await kernel.session()).asks[0]!
    const decide = (action: 'accept' | 'decline', client = page.client) =>
      kernel.dispatch('answerAsk', [ask.id, action === 'accept' ? { action, values: {} } : { action }], { client, principal: owner })
    return { ask, decide }
  }
  return { kernel, models, target, cut, events, call, consent, save }
}

it('binds the exact ordered cut frames and recipient to the initiating page, without carrying images into the next turn', async () => {
  const { kernel, target, events, call, consent } = await project()
  const edge = events.find((e) => e.kind === 'cut')!
  const work = call({ eventId: edge.id }, page, '只核对画面')
  const { ask, decide } = await consent()
  expect(ask).toMatchObject({ client: page.client, scope: 'own', account: 'owner' })
  expect(ask.details).toContainEqual({ type: 'fact', label: '本轮接收模型', value: 'faux · faux-opus' })
  expect(ask.details).toContainEqual({
    type: 'fact',
    label: `共 ${edge.frames.length} 帧`,
    value: `第 ${edge.frames.map((at) => at + 1).join('、')} 帧`,
  })
  await expect(decide('accept', 'other-page')).rejects.toMatchObject({ code: 'refused' })
  await expect(
    kernel.dispatch('answerAsk', [ask.id, { action: 'accept', values: {} }], { ...page, principal: { ...owner, id: 'other' } }),
  ).rejects.toMatchObject({ code: 'refused' })
  await decide('accept')
  const result = await work
  expect(result.isError, result.text).toBe(false)
  expect(result.images).toHaveLength(1)
  const { panels } = JSON.parse(result.text) as { panels: { frame: number }[] }
  expect(panels.map((p) => p.frame)).toEqual(edge.frames)
  expect(panels.map((p) => p.frame)).toEqual(expect.arrayContaining([11, 12]))
  expect(result.text).not.toMatch(/私有|[0-9a-f]{64}\.png/)
  const again = call({ range: { start: 11, end: 14 } }, page, '只核对画面')
  await (await consent()).decide('decline')
  expect(await again).toMatchObject({ isError: true, images: [], oldImages: 0, receipt: { outcome: 'unverified' } })
  expect((await kernel.session()).rev).toBe(target.rev)
})

it('sends only the approved crop, sorts requested frames, and adds the actual earlier appearance once', async () => {
  const { events, call, consent } = await project()
  const [earlier, later] = events.filter((e) => e.kind === 'shot')
  const box = [0.5, 0, 1, 1]
  const job = call({ eventId: later!.id, frames: [19, 16, 19], compareEventIds: [earlier!.id], box })
  const { ask, decide } = await consent()
  expect(JSON.stringify(ask.details)).toContain('0.5、0、1、1')
  await decide('accept')
  const result = await job
  expect(result.isError, result.text).toBe(false)
  expect(JSON.parse(result.text)).toMatchObject({
    columns: 2,
    box,
    panels: [
      { panel: 1, frame: earlier!.frame, compare: [1] },
      { panel: 2, frame: 16 },
      { panel: 3, frame: 19 },
    ],
  })
  const { data, info } = await sharp(Buffer.from(result.images[0]!, 'base64')).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  expect(info).toMatchObject({ width: 68, height: 68 })
  const pixel = (x: number, y: number, channel: number) => data[(y * info.width + x) * 3 + channel]!
  expect(pixel(8, 16, 0)).toBeGreaterThan(230)
  expect(pixel(44, 16, 2)).toBeGreaterThan(230)
  expect(pixel(8, 52, 2)).toBeGreaterThan(230)
})

it('returns every frame in a standalone burst, not a uniform subsample or an end-inclusive range', async () => {
  const { call, consent } = await project()
  const work = call({ range: { start: 9, end: 15 } })
  await (await consent()).decide('accept')
  const result = await work
  expect(result.isError, result.text).toBe(false)
  expect(JSON.parse(result.text)).toMatchObject({ fps: 24, panels: [9, 10, 11, 12, 13, 14].map((frame) => ({ frame })) })
})

it('never sends a replaced cut or a probe approved with another principal on the same tab id', async () => {
  const { kernel, cut, save, call, consent } = await project()
  const first = call({ frames: [10] })
  const collision = await consent()
  const disconnect = kernel.connect(page.client, { ...owner, id: 'other' })
  await collision.decide('accept')
  expect(await first).toMatchObject({ isError: true, images: [] })
  disconnect()
  const second = call({ frames: [10] })
  const pending = await consent()
  cut.clips.reverse()
  await save()
  await pending.decide('accept')
  expect(await second).toMatchObject({ isError: true, images: [] })
})

it('discloses visible titles before consent without sending the words or accessing a missing source on refusal', async () => {
  const { call, consent, cut, save } = await project()
  cut.muted = []
  cut.clips[0]!.source!.asset = 'a'.repeat(64) + '.png'
  const target = await save()
  const work = call({ ...target, frames: [10] })
  const { ask, decide } = await consent()
  expect(JSON.stringify(ask.details)).toContain('可见字幕')
  expect(JSON.stringify(ask.details)).not.toContain('私有字幕')
  await decide('decline')
  expect(await work).toMatchObject({ isError: true, images: [], text: expect.stringContaining('declined') })
})

it('refuses stale, oversize, unknown and unauthorized probes before asking or sending', async () => {
  const { call, kernel, target, models, events } = await project()
  const args = { frames: [0] }
  const invalid: Args[] = [
    { eventId: 'gone' },
    { range: { start: 0, end: 13 } },
    { frames: [24] },
    { ...args, rev: target.rev + 1 },
    { eventId: events[0]!.id, frames: [23] },
    { ...args, range: { start: 1, end: 5 } },
  ]
  for (const selection of invalid) {
    expect(await call(selection)).toMatchObject({ isError: true, images: [] })
  }
  expect(await call(args, { ...page, principal: { ...owner, kind: 'person', scopes: ['view', 'edit'] } })).toMatchObject({
    isError: true,
    images: [],
  })
  const model = await models.resolve('faux')
  models.resolve = async () => ({ ...model, input: ['text'] })
  expect(await call(args)).toMatchObject({ isError: true, images: [] })
  expect((await kernel.session()).asks).toEqual([])
})
