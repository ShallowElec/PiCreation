import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fauxAgentModels, fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from '@picreation/agent/testing'
import sharp from 'sharp'
import { expect, it, onTestFinished } from 'vitest'
import { createKernel } from '../kernel'
import type { EditReview } from '../shared/editReview'
import { filmEdit, readFilm, replaceEpisode } from '../shared/film'
import { storedCut } from '../shared/followCut'
import { emptyCut, type Cut } from '../shared/timeline'

const bin = (process.env['PATH'] ?? '')
  .split(delimiter)
  .find((dir) => ['ffmpeg', 'ffprobe'].every((name) => existsSync(join(dir, process.platform === 'win32' ? `${name}.exe` : name))))
const video = bin && /\blibx264\b/.test(spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout ?? '')
const owner = {
  id: 'owner',
  kind: 'owner' as const,
  name: 'Owner',
  createdAt: 0,
  expiresAt: null,
  scopes: ['view', 'edit', 'own'] as const,
}

async function project() {
  const root = await mkdtemp(join(tmpdir(), 'picreation-edit-review-'))
  let answer: { name: string; args: NonNullable<Parameters<typeof fauxToolCall>[1]> }
  let report = ''
  const step: FauxResponseStep = ({ messages }) => {
    const last = messages.at(-1)
    if (last?.role !== 'toolResult') return fauxAssistantMessage(fauxToolCall(answer.name, answer.args), { stopReason: 'toolUse' })
    if (last.content[0]?.type === 'text') report = last.content[0].text
    return fauxAssistantMessage('已检查')
  }
  const kernel = await createKernel({
    dataDir: join(root, 'data'),
    projectsDir: join(root, 'projects'),
    version: '1.0',
    ...(bin && { ffmpeg: bin }),
    agentModels: () => fauxAgentModels(Array.from({ length: 12 }, () => step)),
  })
  onTestFinished(async () => {
    await kernel.close()
    await rm(root, { recursive: true, force: true })
  })
  const page = { client: 'test', principal: { ...owner, scopes: [...owner.scopes] } }
  kernel.connect(page.client, page.principal)
  const save = async (cut: Cut) => {
    const {
      document: { nodes },
    } = await kernel.session()
    const { film } = readFilm(nodes)
    const next = replaceEpisode(film, { ...film.episodes[0]!, cuts: [storedCut(cut)] })
    const result = await kernel.execute({ command: 'film.save', args: filmEdit(film, next, nodes, 1) })
    if (!result.ok) throw new Error(result.message)
    const { documentId, rev } = await kernel.session()
    return { documentId, rev, episodeId: 'episode-1', cutId: cut.id }
  }
  async function call(name: string, args: typeof answer.args) {
    answer = { name, args }
    report = ''
    const { turn } = (await kernel.dispatch('agentPrompt', ['按工程查验'], page)) as { turn: string }
    // Wait for this turn's receipt: a real decode can outlive the default polling window.
    const done = Promise.withResolvers<void>()
    const off = kernel.on(
      'agent',
      (state) => {
        if (state.receipts.some((r) => r.turn === turn)) done.resolve()
      },
      page.principal,
    )
    try {
      if (!(await kernel.agentState()).receipts.some((r) => r.turn === turn)) await done.promise
    } finally {
      off()
    }
    return JSON.parse(report) as EditReview
  }
  const asset = await kernel.importImage(
    await sharp({ create: { width: 96, height: 64, channels: 3, background: 'teal' } })
      .png()
      .toBuffer(),
  )
  const cut: Cut = {
    ...emptyCut('cut-1'),
    fps: 10,
    width: 96,
    height: 64,
    clips: Array.from({ length: 5 }, (_, i) => ({
      id: `p${i}`,
      name: `画面 ${i + 1}`,
      frames: 10,
      volume: 1,
      speed: 1,
      fit: 'cover',
      inFrame: 0,
      transition: 'cut',
      transitionFrames: 0,
      source: { asset, kind: 'image', name: '天台' },
    })),
    captions: [{ id: 'short', start: 23, frames: 2, text: '再见' }],
  }
  return { kernel, save, cut, call, page }
}

it('shows a brief cue without rendering and never treats missing footage, foreign edits or a past revision as a verified result', async () => {
  const { kernel, save, cut, call, page } = await project()
  delete cut.clips[2]!.source
  const target = await save(cut)
  const report = await call('read_edit_events', { ...target, range: { start: 23, end: 25 } })
  expect(report).not.toHaveProperty('workedOn')
  const panel = await kernel.agentEditReview(target)
  expect(panel.workedOn?.cut.clips[0]?.source?.asset).toBe(cut.clips[0]!.source!.asset)
  expect(report.events).toContainEqual(expect.objectContaining({ item: 'short', start: 23, end: 25, pending: true }))
  expect(report.events.some((event) => event.item === 'p0')).toBe(false)
  expect(report.checked).toBe(0)
  await expect(
    kernel.dispatch('agentEditReview', [target], { principal: { ...page.principal, kind: 'person', scopes: ['view', 'edit'] } }),
  ).rejects.toMatchObject({ code: 'forbidden' })
  const next = await save({ ...cut, clips: [cut.clips[2]!], captions: [] })
  await expect(kernel.agentEditReview(target)).rejects.toMatchObject({ code: 'conflict' })
  const checked = await call('review_edit_events', next)
  expect(checked).not.toHaveProperty('workedOn')
  expect(checked).toMatchObject({ checked: 0, pending: 1, ranges: [{ start: 0, end: 10 }] })
  expect(checked.findings.some((f) => f.code === 'missing')).toBe(true)
})

it.skipIf(!video)(
  'reports the middle of a black and silent interval even when its first shot was replaced after a scan',
  async () => {
    const { kernel, cut, save, call } = await project()
    const black = await kernel.importImage(
      await sharp({ create: { width: 96, height: 64, channels: 3, background: 'black' } })
        .png()
        .toBuffer(),
    )
    const wav = spawnSync('ffmpeg', [
      '-nostdin',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=8000:cl=mono:d=4',
      '-f',
      'wav',
      'pipe:1',
    ]).stdout
    const silent = await kernel.importMedia(
      (async function* () {
        yield wav
      })(),
    )
    const clips = cut.clips
      .slice(0, 4)
      .map((clip, i) => ({ ...clip, frames: 24, source: { ...clip.source!, asset: i === 3 ? clip.source!.asset : black } }))
    const film: Cut = {
      ...cut,
      fps: 24,
      clips,
      captions: [],
      sounds: [
        {
          id: 'room',
          track: 'ambience',
          start: 0,
          frames: 96,
          inFrame: 0,
          volume: 1,
          fadeIn: 0,
          fadeOut: 0,
          source: { kind: 'audio', asset: silent, duration: 4, name: '环境声' },
        },
      ],
    }
    const target = await save(film)
    const middle = await call('review_edit_events', { ...target, range: { start: 30, end: 36 } })
    expect(middle.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'gap', item: 'p1', frame: 30, end: 36, text: expect.stringContaining('6 帧') }),
        expect.objectContaining({ code: 'audio', frame: 30, end: 36, text: expect.stringContaining('静音') }),
      ]),
    )
    const revised = await save({ ...film, clips: clips.map((clip, i) => (i === 0 ? { ...clip, source: clips[3]!.source } : clip)) })
    const tail = await call('read_edit_events', { ...revised, range: { start: 71, end: 72 } })
    expect(tail.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'gap', item: 'p2', frame: 71, end: 72 }),
        expect.objectContaining({ code: 'audio', frame: 71, end: 72 }),
      ]),
    )
    const outside = await call('read_edit_events', { ...revised, range: { start: 72, end: 73 } })
    expect(outside.findings.some((f) => f.code === 'gap')).toBe(false)
  },
  15000,
)

it.skipIf(!video)(
  'decodes only the changed cue and both neighbouring edits, retaining distant findings until the output clock changes',
  async () => {
    const { kernel, save, cut, call, page } = await project()
    const target = await save(cut)
    const focused = await call('review_edit_events', { ...target, range: { start: 23, end: 25 } })
    expect(focused).toMatchObject({
      checked: 3,
      reused: 0,
      pending: 2,
      ranges: [
        { start: 0, end: 10 },
        { start: 40, end: 50 },
      ],
    })
    const initial = await call('review_edit_events', target)
    expect(initial, initial.notices.join(' ')).toMatchObject({ checked: 2, reused: 3, pending: 0, ranges: [] })
    expect(await kernel.dispatch('agentEditReview', [target], { ...page, principal: { ...page.principal, id: 'another' } })).toMatchObject({
      pending: 5,
      reused: 0,
    })
    const revised = { ...cut, captions: [{ ...cut.captions[0]!, text: '再会' }] }
    const updated = await save(revised)
    const pending = await call('read_edit_events', { ...updated, pendingOnly: true })
    expect(pending).toMatchObject({ reused: 2, pending: 3, ranges: [{ start: 10, end: 40 }] })
    expect(pending.events.some((e) => e.item === 'short')).toBe(true)
    expect(pending.events.some((e) => e.kind === 'shot' && e.item === 'p0')).toBe(false)
    const scanned = await call('review_edit_events', updated)
    expect(scanned).toMatchObject({ reused: 2, pending: 0, checked: 3 })
    expect(await call('review_edit_events', updated)).toMatchObject({ reused: 5, pending: 0, checked: 0, findings: scanned.findings })
    const newRate = await save({ ...revised, fps: 12 })
    expect(await call('read_edit_events', newRate)).toMatchObject({ reused: 0, pending: 5 })
  },
  15000,
)
