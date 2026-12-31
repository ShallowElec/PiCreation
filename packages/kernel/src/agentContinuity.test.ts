import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fauxAgentModels, fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from '@picreation/agent/testing'
import sharp from 'sharp'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createKernel } from './kernel'
import { agent } from './mcp/testing'
import { filmEdit, readFilm, replaceEpisode } from './shared/film'
import { storedCut } from './shared/followCut'
import { emptyCut, type Cut } from './shared/timeline'
import { localProcesses } from './testing'

const bin = (process.env['PATH'] ?? '')
  .split(delimiter)
  .find((dir) => ['ffmpeg', 'ffprobe'].every((name) => existsSync(join(dir, process.platform === 'win32' ? `${name}.exe` : name))))
const wardrobe = { panel: 2, code: 'wardrobe', text: '外套从红色变为蓝色' }
const answer = (...findings: object[]) => fauxAssistantMessage(JSON.stringify({ findings }))

async function project(steps: FauxResponseStep[], cost = 0.05) {
  const root = await mkdtemp(join(tmpdir(), 'picreation-continuity-'))
  const models = fauxAgentModels(steps, { cost })
  const sent = vi.spyOn(models, 'stream')
  const kernel = await createKernel({
    dataDir: join(root, 'data'),
    projectsDir: join(root, 'projects'),
    version: '1.0.0',
    ...(bin && { ffmpeg: bin }),
    agentModels: () => models,
  })
  onTestFinished(async () => {
    await kernel.close()
    await rm(root, { recursive: true, force: true })
  })
  const assets = await Promise.all(
    ['green', 'red', 'blue', 'yellow'].map(async (background) => {
      const png = await sharp({ create: { width: 160, height: 90, channels: 3, background } })
        .png()
        .toBuffer()
      return kernel.importImage(png)
    }),
  )
  const cut: Cut = {
    ...emptyCut('cut-1', '私有剪辑'),
    width: 160,
    height: 90,
    fps: 10,
    sync: [],
    clips: assets.map((asset, n) => ({
      id: `private-${n}`,
      name: '私有镜头',
      source: { asset, kind: 'image', name: '私有素材' },
      inFrame: 0,
      frames: 10,
      speed: 1,
      fit: 'cover',
      transition: 'cut',
      transitionFrames: 0,
      volume: 1,
    })),
  }
  async function save(range = { start: 14, end: 21 }) {
    const { documentId, document } = await kernel.session()
    const { film } = readFilm(document.nodes)
    const episode = film.episodes[0]!
    const stored = storedCut(cut)
    const next = replaceEpisode(film, { ...episode, cuts: [stored] })
    const saved = await kernel.execute({ command: 'film.save', args: filmEdit(film, next, document.nodes, 1) })
    if (!saved.ok) throw new Error(saved.message)
    return {
      id: 'a'.repeat(32),
      provider: 'faux',
      model: 'faux-opus',
      documentId,
      rev: saved.rev,
      episodeId: episode.id,
      cut: stored,
      range,
    }
  }
  const sheet = async () => {
    const { messages } = sent.mock.calls[0]![1]
    const parts = messages.flatMap((m) => (m.role === 'user' && Array.isArray(m.content) ? m.content : []))
    const image = parts.find((p) => p.type === 'image')!
    const { data, info } = await sharp(Buffer.from(image.data, 'base64')).removeAlpha().raw().toBuffer({ resolveWithObject: true })
    const pixel = (x: number, y: number, channel: number) => data[(y * info.width + x) * 3 + channel]!
    return { pixel, messages, width: info.width }
  }
  return { root, kernel, sent, models, cut, save, sheet }
}

it('sends only the selected programme panels and maps each coded comparison to the target frame and both clip ids', async () => {
  const codes = ['character', 'wardrobe', 'prop', 'location', 'light']
  const { kernel, cut, save, sheet } = await project([answer(...codes.map((code) => ({ ...wardrobe, code })))])
  cut.muted.push('captions')
  cut.captions.push({ id: 'secret', text: '私有字幕', start: 10, frames: 20 })
  cut.clips.splice(2, 0, { ...cut.clips[0]!, id: 'hidden', excluded: true })
  const request = await save()
  const result = await kernel.agentContinuity(request)
  expect(result.findings).toEqual(
    codes.map((code) => ({ code, frame: 20, item: 'private-2', reference: 'private-1', text: wardrobe.text })),
  )
  expect(result.workedOn).toMatchObject({ rev: request.rev, cut: { clips: cut.clips.map(({ id, source }) => ({ id, source })) } })
  const { pixel, messages, width } = await sheet()
  expect(pixel(40, 30, 0)).toBeGreaterThan(240)
  expect(pixel(width - 40, 30, 2)).toBeGreaterThan(240)
  expect(messages.map((m) => m.role)).toEqual(['system', 'user'])
  expect(messages.some((m) => m.role === 'system' && m.toolsAdded?.length)).toBe(false)
  expect(JSON.stringify(messages)).not.toMatch(/私有|private-|[0-9a-f]{64}\.png/)
  expect(await kernel.session()).toMatchObject({ rev: request.rev, llmSpent: [{ amount: 0.05, currency: 'USD' }] })
})

it('compares the last shot on a sheet with the first new shot on the next sheet', async () => {
  const { kernel, cut, save } = await project([answer(), answer(wardrobe)])
  cut.clips = Array.from({ length: 13 }, (_, i) => ({ ...cut.clips[i % 4]!, id: `shot-${i}` }))
  const result = await kernel.agentContinuity(await save({ start: 0, end: 130 }))
  expect(result.findings).toMatchObject([{ frame: 120, item: 'shot-12', reference: 'shot-11' }])
})

it('charges against one cap and does not send a second sheet once that cap is reached', async () => {
  const { kernel, cut, save, sent } = await project([answer(), answer()], 1)
  const { preferences } = await kernel.session()
  await kernel.savePreferences({ agent: { ...preferences.agent, turnCap: { amount: 1, currency: 'USD' } } })
  cut.clips = Array.from({ length: 13 }, (_, i) => ({ ...cut.clips[i % 4]!, id: `shot-${i}` }))
  await expect(kernel.agentContinuity(await save({ start: 0, end: 130 }))).rejects.toThrow('花费上限')
  expect(sent).toHaveBeenCalledOnce()
  expect((await kernel.session()).llmSpent).toEqual([{ amount: 1, currency: 'USD' }])
})

it('sends nothing for viewers, stale revisions, arbitrary media, an unconfirmed range or an unsupported model', async () => {
  const { kernel, save, sent, models } = await project([])
  const request = await save()
  const ask = (change: object) => kernel.dispatch('agentContinuity', [{ ...request, ...change }], {})
  await expect(kernel.dispatch('agentContinuity', [request], { principal: agent(['view']) })).rejects.toMatchObject({ code: 'forbidden' })
  await expect(ask({ rev: request.rev + 1 })).rejects.toMatchObject({ code: 'conflict' })
  await expect(ask({ cut: { ...request.cut, clips: [] } })).rejects.toMatchObject({ code: 'conflict' })
  await expect(ask({ asset: '/tmp/other.png' })).rejects.toMatchObject({ code: 'invalid' })
  await expect(ask({ range: undefined })).rejects.toMatchObject({ code: 'invalid' })
  await expect(ask({ range: { start: 0, end: 41 } })).rejects.toMatchObject({ code: 'invalid' })
  await expect(ask({ range: { start: 10, end: 20 } })).resolves.toMatchObject({
    findings: [],
    notices: [expect.stringContaining('未发送')],
  })
  await expect(ask({ provider: 'other' })).rejects.toMatchObject({ code: 'conflict' })
  await expect(ask({ model: 'other' })).rejects.toMatchObject({ code: 'conflict' })
  const model = await models.resolve('faux')
  models.resolve = async () => ({ ...model, input: ['text'] })
  await expect(ask({})).rejects.toThrow('不支持看图')
  expect(sent).not.toHaveBeenCalled()
})

it.each([
  ['non-JSON', fauxAssistantMessage('私有回复')],
  ['first panel as target', answer({ ...wardrobe, panel: 1 })],
  ['unseen panel', answer({ ...wardrobe, panel: 3 })],
  ['absent cue', answer({ ...wardrobe, code: 'caption', cue: 1 })],
  ['unrequested diagnosis', answer({ ...wardrobe, code: 'audio' })],
  ['provider-selected placement', answer({ ...wardrobe, frame: 0, item: 'private-0' })],
  ['tool request', fauxAssistantMessage(fauxToolCall('create_pictures', { pictures: [{ prompt: '私有回复' }] }))],
] as const)('rejects a %s without exposing the reply or executing it, but records its cost', async (_, response) => {
  const { kernel, save } = await project([response])
  const request = await save()
  await expect(kernel.agentContinuity(request)).rejects.toMatchObject({
    code: 'refused',
    message: expect.stringMatching(/^小派没有返回有效的画面检查结果/),
    detail: undefined,
  })
  expect(await kernel.session()).toMatchObject({ rev: request.rev, llmSpent: [{ amount: 0.05, currency: 'USD' }] })
})

it.each(['model', 'project edit'])('rechecks consent before sending when the %s changes during preparation', async (change) => {
  const { kernel, save, sent, models, cut } = await project([])
  const request = await save()
  const billing = models.billing
  models.billing = async (provider) => {
    if (change === 'model') {
      const { preferences } = await kernel.session()
      await kernel.savePreferences({ agent: { ...preferences.agent, provider, model: 'different' } })
    } else {
      cut.clips[1]!.frames++
      await save()
    }
    return billing(provider)
  }
  await expect(kernel.agentContinuity(request)).rejects.toMatchObject({ code: 'conflict' })
  expect(sent).not.toHaveBeenCalled()
})

it.each(['abort', 'project switch'])('cancels the pending sheet on %s but not at another page’s request', async (how) => {
  const started = Promise.withResolvers<AbortSignal>()
  const { kernel, save } = await project([
    (_, options) => {
      const signal = options!.signal!
      started.resolve(signal)
      return new Promise((resolve) => signal.addEventListener('abort', () => resolve(answer())))
    },
  ])
  const request = await save()
  const caller = { client: 'mine' }
  const pending = kernel.dispatch('agentContinuity', [request], caller)
  const signal = await started.promise
  await kernel.dispatch('agentContinuityAbort', [request.id], { client: 'other' })
  await kernel.dispatch('agentLayoutAbort', [request.id], caller)
  expect(signal.aborted).toBe(false)
  const cancelled = expect(pending).rejects.toThrow('已取消')
  if (how === 'abort') await kernel.dispatch('agentContinuityAbort', [request.id], caller)
  else await kernel.newProject()
  await cancelled
  expect(signal.aborted).toBe(true)
})

const ffmpeg = bin && join(bin, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
const captions = ffmpeg && spawnSync(ffmpeg, ['-h', 'filter=subtitles']).stdout?.includes('Filter subtitles')

it.skipIf(!ffmpeg)('compares both handles of a moving shot, after its entrance and before the following dip to black', async () => {
  const { kernel, cut, save, sent } = await project([answer(wardrobe, { ...wardrobe, panel: 4 })])
  Object.assign(cut.clips[1]!, {
    transition: 'dissolve',
    transitionFrames: 2,
    keyframes: [
      { frame: 0, x: 0 },
      { frame: 9, x: 0.25 },
    ],
  })
  Object.assign(cut.clips[2]!, { transition: 'fade', transitionFrames: 3 })
  const result = await kernel.agentContinuity(await save({ start: 0, end: 30 }))
  expect(result.findings).toMatchObject([
    { item: 'private-1', reference: 'private-0', frame: 12 },
    { item: 'private-2', reference: 'private-1', frame: 23 },
  ])
  expect(sent).toHaveBeenCalledOnce()
})

it.skipIf(!captions)('keeps the clean exit of a still separate from a passing subtitle and omits unused poses', async () => {
  const { kernel, cut, save } = await project([answer({ code: 'caption', panel: 3, cue: 1, text: '遮挡' }, { ...wardrobe, panel: 5 })])
  cut.captions.push({ id: 'brief', start: 11, frames: 1, text: '字幕' })
  cut.overlays = [{ ...cut.clips[0]!, id: 'layer', source: cut.clips[0]!.source!, start: 4, frames: 2, lane: 1 }]
  const result = await kernel.agentContinuity(await save({ start: 0, end: 30 }))
  expect(result.findings).toMatchObject([
    { item: 'brief', frame: 11, reference: 'private-1' },
    { item: 'private-2', frame: 20, reference: 'private-1' },
  ])
})

it.skipIf(!captions)('maps a single-frame cue to its tracked position even without a cut inside the selected range', async () => {
  const { kernel, cut, save, sheet } = await project([answer({ code: 'caption', panel: 1, cue: 1, text: '遮挡' })])
  cut.captions.push({ id: 'short', start: 18, frames: 1, text: '私有字幕', positions: [{ frame: 0, x: 0.3, y: 0.7 }] })
  const result = await kernel.agentContinuity(await save({ start: 11, end: 20 }))
  expect(result.findings).toMatchObject([{ item: 'short', frame: 18, reference: 'private-1' }])
  const { messages } = await sheet()
  const text = messages.flatMap((m) =>
    m.role === 'user' && Array.isArray(m.content) ? m.content.filter((part) => part.type === 'text') : [],
  )
  expect(JSON.stringify(text)).toContain('[30,70]')
  expect(JSON.stringify(text)).not.toMatch(/私有|private-|short/)
})

it.skipIf(!ffmpeg)('checks the finished stills rather than unmasked source images when a clip or frame has effects', async () => {
  const { kernel, cut, save, sheet } = await project([answer()])
  cut.clips[1]!.effects = [{ type: 'mask', mask: { shape: 'rectangle', x: 0.25, y: 0.5, width: 0.5, height: 1 } }]
  cut.adjustments = [{ id: 'look', name: 'Mono', start: 20, frames: 1, effects: [{ type: 'lut', look: 'mono', amount: 1 }] }]
  await kernel.agentContinuity(await save())
  const { pixel, width } = await sheet()
  expect(pixel(40, 30, 0)).toBeGreaterThan(220)
  expect(pixel(120, 30, 0)).toBeLessThan(15)
  const grey = [0, 1, 2].map((channel) => pixel(width - 40, 30, channel))
  expect(Math.max(...grey) - Math.min(...grey)).toBeLessThan(12)
  expect(Math.min(...grey)).toBeGreaterThan(8)
})

it.skipIf(!ffmpeg)('renders the requested pose when a long camera move exceeds the command-line limit', async () => {
  const { kernel, cut, save, sheet } = await project([answer()])
  const moving = cut.clips[2]!
  moving.frames = 1200
  moving.keyframes = Array.from({ length: moving.frames }, (_, frame) => ({
    frame,
    x: frame % 2 ? -0.25 : 0.25,
    y: frame % 2 ? 0.01 : 0,
  }))
  await kernel.agentContinuity(await save())
  const { pixel, width } = await sheet()
  expect(pixel(width - 140, 30, 2)).toBeLessThan(15)
  expect(pixel(width - 52, 30, 2)).toBeGreaterThan(220)
})

it.skipIf(!captions)('shows only the trimmed video, visible overlay and occluding cue, mapped to the underlying shot', async () => {
  const { root, kernel, cut, save, sheet } = await project([answer({ code: 'caption', panel: 2, cue: 1, text: '遮挡了人物面部' })])
  const runner = localProcesses(() => {})
  onTestFinished(() => runner.close())
  const file = join(root, 'source.mp4')
  const run = await runner.run({
    name: 'FFmpeg',
    command: ffmpeg!,
    args: [
      ...['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=160x90:r=10:d=1'],
      ...['-f', 'lavfi', '-i', 'color=blue:s=160x90:r=10:d=1'],
      ...['-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0', '-c:v', 'mpeg4', file],
    ],
  })
  expect(run.code, run.tail.join('\n')).toBe(0)
  const asset = await kernel.importMedia(
    (async function* () {
      yield await readFile(file)
    })(),
  )
  cut.clips[2]!.source = { asset, kind: 'video', name: '私有视频', duration: 2 }
  cut.clips[2]!.inFrame = 10
  cut.overlays = [
    {
      ...cut.clips[1]!,
      source: cut.clips[1]!.source!,
      id: 'overlay',
      start: 20,
      frames: 1,
      lane: 1,
      transform: { x: -0.25, y: -0.25, scale: 0.25, rotation: 0, opacity: 1 },
    },
  ]
  cut.captions.push(
    { id: 'outside', start: 21, frames: 1, text: '私有字幕' },
    { id: 'visible', start: 20, frames: 1, text: 'Front', style: { size: 20, background: '#FFFFFF' } },
  )
  const result = await kernel.agentContinuity(await save())
  expect(result.findings).toMatchObject([{ code: 'caption', item: 'visible', frame: 20, reference: 'private-2' }])
  const { pixel, width, messages } = await sheet()
  expect(pixel(width - 40, 30, 2)).toBeGreaterThan(230)
  expect(pixel(width - 120, 20, 0)).toBeGreaterThan(230)
  expect(Array.from({ length: 28 }, (_, y) => pixel(width - 80, y + 60, 1)).some((green) => green > 180)).toBe(true)
  expect(JSON.stringify(messages)).not.toMatch(/私有|Front|outside/)
})
