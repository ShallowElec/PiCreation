import { fauxAgentModels, fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from '@picreation/agent/testing'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as whisper from '../film/transcribe'
import { createKernel } from '../kernel'
import { agent, modern } from '../mcp/testing'
import type { Principal } from '../shared/auth'
import { editEvents } from '../shared/editEvents'
import { filmEdit, readFilm, replaceEpisode } from '../shared/film'
import { storedCut } from '../shared/followCut'
import { emptyCut, playedCut, type Cut, type SoundClip } from '../shared/timeline'

const bin = (process.env['PATH'] ?? '')
  .split(delimiter)
  .find((dir) => ['ffmpeg', 'ffprobe'].every((name) => existsSync(join(dir, process.platform === 'win32' ? `${name}.exe` : name))))
const page = {
  client: 'listen',
  principal: {
    id: 'owner',
    name: 'Owner',
    kind: 'owner',
    scopes: ['view', 'edit', 'run', 'own'],
    createdAt: 1,
    expiresAt: null,
  } satisfies Principal,
}
const range = { start: 1, end: 11 }
type Request = NonNullable<Parameters<typeof fauxToolCall>[1]>
type Reply = { text: string; error: boolean; media: boolean }

async function project(withAudio = false, line: Partial<SoundClip> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'picreation-listen-test-'))
  let steps: Request[] = []
  let replies: Reply[] = []
  const reply: FauxResponseStep = ({ messages }) => {
    const last = messages.at(-1)
    if (last?.role === 'toolResult' && last.content[0]?.type === 'text')
      replies.push({ text: last.content[0].text, error: !!last.isError, media: last.content.some((c) => c.type !== 'text') })
    const args = steps.shift()
    return args ? fauxAssistantMessage(fauxToolCall('listen_range', args), { stopReason: 'toolUse' }) : fauxAssistantMessage('已核对')
  }
  const kernel = await createKernel({
    dataDir: join(root, 'data'),
    projectsDir: join(root, 'projects'),
    version: '1.0.0',
    ...(bin && { ffmpeg: bin }),
    agentModels: () => fauxAgentModels(Array.from({ length: 30 }, () => reply)),
  })
  kernel.connect(page.client, page.principal)
  onTestFinished(async () => {
    await kernel.close()
    await rm(root, { recursive: true, force: true })
  })
  const missing = 'f'.repeat(64) + '.wav'
  // Anti-phase stereo would cancel in a mono downmix. Both channels start two frames after the trim begins.
  const asset = withAudio
    ? await kernel.importMedia(
        (async function* () {
          yield execFileSync('ffmpeg', [
            '-v',
            'error',
            '-f',
            'lavfi',
            '-i',
            "aevalsrc='0.5*gte(t,0.25)|-0.5*gte(t,0.25)':s=48000:d=1",
            '-f',
            'wav',
            'pipe:1',
          ])
        })(),
      )
    : missing
  const voice: SoundClip = {
    id: 'line',
    track: 'dialogue',
    start: 2,
    frames: 8,
    inFrame: 0,
    volume: 1,
    fadeIn: 0,
    fadeOut: 0,
    source: { kind: 'audio', asset, duration: 1, name: '/private/voice.wav' },
    transcript: 'private transcript',
  }
  const unavailable = { kind: 'audio', asset: missing, name: '/private/missing.wav', duration: 1 } as const
  const cut: Cut = {
    ...emptyCut('cut-1'),
    fps: 8,
    sync: [],
    muted: ['ambience'],
    sounds: [
      { ...voice, ...line },
      { ...voice, id: 'second', start: 8, frames: 2, inFrame: 2, volume: 0.5 },
      { ...voice, id: 'bed', track: 'music', start: 6, frames: 4, inFrame: 2, master: { gain: 1.5, denoise: false, enhance: false } },
      { ...voice, id: 'room', track: 'ambience', source: unavailable },
      { ...voice, id: 'other', track: 'effects', start: 12, source: unavailable },
    ],
    captions: [
      { id: 'spoken', start: 2, frames: 8, text: 'private caption', soundId: 'line' },
      { id: 'title', lane: 1, start: 0, frames: 300, text: 'private title' },
    ],
  }
  const { document, documentId } = await kernel.session()
  const { film } = readFilm(document.nodes)
  const episode = film.episodes[0]!
  const next = replaceEpisode(film, { ...episode, cuts: [storedCut(cut)] })
  const saved = await kernel.execute({ command: 'film.save', args: filmEdit(film, next, document.nodes, 1) })
  if (!saved.ok) throw new Error(saved.message)
  const target = { documentId, episodeId: episode.id, cutId: cut.id, rev: saved.rev }
  const eventId = editEvents(playedCut(cut), episode).find((e) => e.item === voice.id && e.kind === 'dialogue')!.id
  async function listen(...requests: Request[]) {
    steps = requests.map((args) => ({ ...target, ...args }))
    replies = []
    const { turn } = (await kernel.dispatch('agentPrompt', ['检查这段声音'], page)) as { turn: string }
    await expect.poll(async () => (await kernel.agentState()).receipts.some((r) => r.turn === turn)).toBe(true)
    expect(replies).toHaveLength(requests.length)
    for (const result of replies) {
      expect(result.text).not.toContain('private')
      expect(result.text).not.toContain(asset)
      expect(result.media).toBe(false)
    }
    return replies
  }
  async function identify(action: 'accept' | 'decline') {
    const pending = listen({ eventId, soundId: 'line', transcribe: 'zh' })
    await expect.poll(async () => (await kernel.session()).asks[0] ?? replies[0]).toMatchObject({ scope: 'own', danger: true })
    const ask = (await kernel.session()).asks[0]!
    expect(ask.details).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: '接收模型', value: expect.stringContaining('faux') }),
        expect.objectContaining({ label: '剪辑范围', value: expect.stringContaining('第 3 至 10 帧') }),
      ]),
    )
    await kernel.dispatch('answerAsk', [ask.id, action === 'accept' ? { action, values: {} } : { action }], page)
    return (await pending)[0]!
  }
  return { kernel, target, listen, identify, eventId, temp: join(root, 'data', 'temp') }
}

function report(reply: Reply) {
  expect(reply.error, reply.text).toBe(false)
  return JSON.parse(reply.text) as unknown
}

it.skipIf(!bin)(
  'measures stereo onsets, dialogue gaps, simultaneous buses, masking and over-full-scale samples on the actual play clock',
  async () => {
    const { kernel, target, listen, temp } = await project(true)
    const [mix] = await listen({ range })
    expect(report(mix!)).toMatchObject({
      scope: 'programme',
      range,
      fps: 8,
      level: { firstFrame: 4, lastFrame: 9, peakFrame: 8, peakDbfs: 3.52 },
      buses: { dialogue: { peakDbfs: -2.5 }, music: { firstFrame: 6, peakDbfs: -2.5 } },
      silence: {
        ranges: [
          { start: 1, end: 4 },
          { start: 10, end: 11 },
        ],
      },
      clippingRisk: { ranges: [{ start: 6, end: 10 }] },
      speech: {
        expectedFrames: 8,
        coveredFrames: 6,
        gaps: { ranges: [{ start: 2, end: 4 }] },
        scheduledOverlap: { ranges: [{ start: 8, end: 10 }] },
      },
      busOverlap: { ranges: [{ start: 6, end: 10 }] },
      maskingRisk: { ranges: [{ start: 6, end: 10 }], worst: { frame: 6, marginDb: -3.52 } },
    })
    expect(await kernel.session()).toMatchObject({ rev: target.rev, runs: [] })
    expect(await readdir(temp)).toEqual([])
  },
)

it.skipIf(!bin)(
  'isolates one event item from a louder programme and respects muted buses without opening their missing files',
  async () => {
    const { listen, eventId, temp } = await project(true)
    const [line, muted, missing] = await listen(
      { eventId, soundId: 'line' },
      { range, track: 'ambience' },
      { range: { start: 12, end: 14 } },
    )
    expect(report(line!)).toMatchObject({
      scope: 'sound',
      track: 'dialogue',
      range: { start: 2, end: 10 },
      level: { firstFrame: 4, peakDbfs: -6.02 },
      speech: { scheduledOverlap: { frames: 0 } },
      clippingRisk: { frames: 0 },
      maskingRisk: null,
    })
    expect(report(muted!)).toMatchObject({
      scope: 'track',
      muted: true,
      level: { peakDbfs: null, firstFrame: null },
      silence: { ranges: [range] },
      speech: null,
    })
    expect(missing).toMatchObject({ error: true, text: expect.stringContaining('找不到声音素材') })
    expect(await readdir(temp)).toEqual([])
  },
)

it('rejects stale targets, unsupported intervals, ambiguous selections and external callers before accessing media', async () => {
  const { listen, kernel, target, eventId } = await project()
  const replies = await listen(
    { range, rev: target.rev + 1 },
    { eventId: 'gone' },
    { range, eventId },
    { range, track: 'dialogue', soundId: 'line' },
    { range: { start: 0, end: 241 } },
    { range: { start: 299, end: 301 } },
    { range, soundId: 'other' },
  )
  for (const result of replies) expect(result.error).toBe(true)
  expect(replies[0]!.text).toContain('changed')
  expect(replies[1]!.text).toContain('事件')
  expect(replies[4]!.text).toContain('30 秒')
  expect(replies[5]!.text).toContain('超出剪辑')
  expect(replies[6]!.text).toContain('检查范围')
  const { body } = await modern(
    { fetch: (request, principal) => kernel.mcp(request, principal) },
    agent(['view', 'edit', 'run']),
    'tools/call',
    { name: 'listen_range', arguments: { ...target, range } },
  )
  expect(body.result?.['isError'] || body.error).toBeTruthy()
})

it.skipIf(!bin)('asks on every recognition attempt and keeps measured evidence separate when local Whisper is unavailable', async () => {
  const { identify, kernel, temp, target } = await project(true)
  expect((await identify('decline')).error).toBe(true)
  const accepted = report(await identify('accept'))
  expect(accepted).toMatchObject({
    level: { firstFrame: 4 },
    transcription: { status: 'unverified', reason: expect.stringContaining('Whisper') },
  })
  expect((await kernel.session()).rev).toBe(target.rev)
  expect(await readdir(temp)).toEqual([])
})

it.skipIf(!bin)(
  'maps an approved local SRT back through a slowed trim, compares without disclosing the original and writes no subtitles',
  async () => {
    const { identify, kernel, target } = await project(true, { inFrame: 2, speed: 0.5, transcript: '海风。' })
    // Only the optional recognizer boundary is supplied; the actual audio trim and its levels still pass through FFmpeg.
    const asr = vi.spyOn(whisper, 'transcribe').mockResolvedValue('1\n00:00:00,125 --> 00:00:00,375\n潮声')
    onTestFinished(() => {
      asr.mockRestore()
    })
    const answer = await identify('accept')
    expect(answer.text).not.toContain('海风')
    expect(report(answer)).toMatchObject({
      transcription: { status: 'recognized', reference: 'transcript', normalizedMatch: false, cues: [{ start: 4, end: 8, text: '潮声' }] },
    })
    expect((await kernel.session()).rev).toBe(target.rev)
  },
)

it.skipIf(!bin)('measures the reversed cue as played without reporting its forward recording as recognized speech', async () => {
  const { identify } = await project(true, { retime: { reverse: true } })
  expect(report(await identify('accept'))).toMatchObject({
    level: { firstFrame: 2, lastFrame: 7 },
    silence: { ranges: [{ start: 8, end: 10 }] },
    transcription: { status: 'unverified', reason: expect.stringContaining('倒放') },
  })
})

it.skipIf(!bin)('withholds the result if a second identity takes over the calling page during measurement', async () => {
  const { listen, kernel, temp } = await project(true)
  const unsubscribe = kernel.on('agent', (state) => {
    if (!state.running.some((turn) => turn.step?.rev !== undefined)) return
    unsubscribe()
    kernel.connect(page.client, { ...page.principal, kind: 'person', id: 'someone-else' })
  })
  const [result] = await listen({ range })
  expect(result).toMatchObject({ error: true, text: expect.stringContaining('项目页') })
  expect(await readdir(temp)).toEqual([])
})
