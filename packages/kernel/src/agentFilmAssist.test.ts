import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fauxAgentModels, fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from '@picreation/agent/testing'
import sharp from 'sharp'
import { expect, it, onTestFinished, vi } from 'vitest'
import { shot } from './fakeFilm'
import { createKernel } from './kernel'
import { agent } from './mcp/testing'
import type { AssistTask } from './shared/filmCreation'
import { creationMedia, refOf } from './shared/creationMedia'
import { directionCalls, matchingFact } from './shared/directionEvidence'
import { filmEdit, readFilm, replaceEpisode } from './shared/film'
import { storedCut } from './shared/followCut'
import { emptyCut, type Cut } from './shared/timeline'
import { localProcesses } from './testing'

const bin = (process.env['PATH'] ?? '')
  .split(delimiter)
  .find((dir) => ['ffmpeg', 'ffprobe'].every((name) => existsSync(join(dir, process.platform === 'win32' ? `${name}.exe` : name))))
const answer = (value: object) => fauxAssistantMessage(JSON.stringify(value))
const translate: AssistTask = { type: 'translate', ids: ['line-a', 'line-b'], language: 'English' }
const story: AssistTask = { type: 'story', frames: 12, range: { start: 10, end: 40 }, spoilerFrom: 30 }

async function project(...steps: FauxResponseStep[]) {
  const root = await mkdtemp(join(tmpdir(), 'picreation-assist-'))
  const models = fauxAgentModels(steps, { cost: 0.05 })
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
    ['green', 'red', 'blue', 'yellow'].map(async (background) =>
      kernel.importImage(
        await sharp({ create: { width: 160, height: 90, channels: 3, background } })
          .png()
          .toBuffer(),
      ),
    ),
  )
  const cut: Cut = {
    ...emptyCut('cut-1', '私有剪辑'),
    fps: 10,
    sync: [],
    clips: assets.map((asset, i) => ({
      id: `private-${i}`,
      shotId: `board-${i}`,
      name: '私有镜头',
      source: { asset, kind: 'image', name: '/home/private/file.png' },
      inFrame: 0,
      frames: 10,
      speed: 1,
      fit: 'contain',
      transition: 'cut',
      transitionFrames: 0,
      volume: 1,
    })),
    captions: [
      { id: 'other', text: '私有台词', start: 0, frames: 10 },
      { id: 'line-a', text: '船来啦', start: 11, frames: 7 },
      { id: 'line-b', text: '等等', start: 20, frames: 5 },
      { id: 'crossing', text: '私有跨界台词', start: 28, frames: 6 },
      { id: 'title', text: '私有标题', start: 12, frames: 4, lane: 1 },
    ],
  }
  async function save() {
    const { document, documentId } = await kernel.session()
    const { film } = readFilm(document.nodes)
    const episode = film.episodes[0]!
    const shots = ['私有前情', '灯塔亮起', '船员离岸', '私有结局'].map((action, i) =>
      shot(`board-${i}`, { action, references: '私有参考' }),
    )
    const stored = storedCut(cut)
    const next = replaceEpisode(film, { ...episode, story: { ...episode.story, script: '私有剧本', shots }, cuts: [stored] })
    const saved = await kernel.execute({ command: 'film.save', args: filmEdit(film, next, document.nodes, 1) })
    if (!saved.ok) throw new Error(saved.message)
    return { documentId, episodeId: episode.id, cut: stored, rev: saved.rev, id: 'f'.repeat(32), provider: 'faux', model: 'faux-opus' }
  }
  async function vision(...indices: number[]) {
    const { document, backend } = await kernel.session()
    const media = creationMedia(document, readFilm(document.nodes).film, backend)
    const refs = indices.map((i) => media.find(({ source }) => source.asset === cut.clips[i]!.source!.asset)!.ref)
    return { type: 'vision' as const, query: '蓝色', refs }
  }
  async function sheet() {
    const { messages } = sent.mock.calls[0]![1]
    const parts = messages.flatMap((m) => (m.role === 'user' && Array.isArray(m.content) ? m.content : []))
    const images = parts.filter((part) => part.type === 'image')
    expect(images).toMatchObject([{ mimeType: 'image/webp' }])
    const { data, info } = await sharp(Buffer.from(images[0]!.data, 'base64')).removeAlpha().raw().toBuffer({ resolveWithObject: true })
    return (u: number, v: number, ch: number) => data[(Math.floor(info.height * v) * info.width + Math.floor(info.width * u)) * 3 + ch]!
  }
  async function direction(range = { start: 10, end: 30 }, refs: string[] = []) {
    const request = await save()
    const { preferences } = await kernel.session()
    return {
      ...request,
      range,
      refs,
      confirmed: true as const,
      script: false,
      billing: 'metered' as const,
      cap: preferences.agent.turnCap,
      maxCalls: directionCalls(cut, range, refs),
    }
  }
  return { root, cut, kernel, models, sent, save, vision, sheet, direction }
}

it('sends only the selected timed words to a text-only model and maps reordered translations without writing the cut', async () => {
  const { kernel, save, models, sent } = await project(
    answer({
      lines: [
        { cue: 2, text: 'Wait!' },
        { cue: 1, text: 'Here it comes!' },
      ],
    }),
  )
  const model = await models.resolve('faux')
  models.resolve = async () => ({ ...model, input: ['text'] })
  const request = await save()
  expect(await kernel.agentFilmAssist({ ...request, task: translate })).toEqual({
    type: 'translate',
    lines: [
      { cue: 'line-a', text: 'Here it comes!' },
      { cue: 'line-b', text: 'Wait!' },
    ],
  })
  const { messages } = sent.mock.calls[0]![1]
  expect(messages).toMatchObject([{ role: 'system' }, { role: 'user', content: expect.stringContaining('船来啦') }])
  expect(messages.some((m) => m.role === 'system' && m.toolsAdded?.length)).toBe(false)
  const text = JSON.stringify(messages)
  expect(text).toContain('English')
  expect(text).toContain('等等')
  expect(text).not.toMatch(/私有|private-|line-a|line-b|灯塔亮起|board-|[a-f0-9]{64}\.png/)
  expect(await kernel.session()).toMatchObject({ rev: request.rev, llmSpent: [{ amount: 0.05, currency: 'USD' }] })
})

it('restricts plot and dialogue to the confirmed span before the spoiler boundary and returns only active clip ids', async () => {
  const { kernel, save, sent } = await project(answer({ picks: [2], avoid: [1], reason: '保留悬念' }))
  const request = await save()
  expect(await kernel.agentFilmAssist({ ...request, task: story })).toEqual({
    type: 'story',
    picks: ['private-2'],
    avoid: ['private-1'],
    reason: '保留悬念',
  })
  const text = JSON.stringify(sent.mock.calls[0]![1].messages)
  expect(text).toContain('灯塔亮起')
  expect(text).toContain('船员离岸')
  expect(text).toContain('船来啦')
  expect(text).not.toMatch(/私有|private-|board-|line-a|image\/webp/)
})

it('sends only the confirmed stills in selection order and maps a match without exposing an asset or a local path', async () => {
  const { kernel, save, vision, sent, sheet } = await project(answer({ matches: [{ panel: 1, reason: '蓝色背景' }] }))
  const request = await save()
  const task = await vision(2, 1)
  expect(await kernel.agentFilmAssist({ ...request, task })).toEqual({
    type: 'vision',
    matches: [{ ref: task.refs[0], reason: '蓝色背景' }],
  })
  const pixel = await sheet()
  expect(pixel(0.25, 0.5, 2)).toBeGreaterThan(235)
  expect(pixel(0.75, 0.5, 0)).toBeGreaterThan(235)
  const text = JSON.stringify(sent.mock.calls[0]![1].messages)
  expect(text).toContain('蓝色')
  expect(text).not.toContain(task.refs[0])
  expect(text).not.toMatch(/私有|private|\/home\/|board-|[a-f0-9]{64}\.png|船来啦/)
})

async function movie({ kernel, root }: Awaited<ReturnType<typeof project>>) {
  const runner = localProcesses(() => {})
  onTestFinished(() => runner.close())
  const file = join(root, 'movie.mp4')
  const run = await runner.run({
    name: 'FFmpeg',
    command: join(bin!, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'),
    args: [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=red:s=160x90:r=10:d=1',
      '-f',
      'lavfi',
      '-i',
      'color=blue:s=160x90:r=10:d=1',
      '-filter_complex',
      '[0:v][1:v]concat=n=2:v=1:a=0',
      '-c:v',
      'mpeg4',
      file,
    ],
  })
  expect(run.code, run.tail.join('\n')).toBe(0)
  return kernel.importMedia(
    (async function* () {
      yield await readFile(file)
    })(),
  )
}

it.skipIf(!bin)('samples a real local video at source times, independent of a stale card duration and timeline trim', async () => {
  const fixture = await project(answer({ matches: [{ panel: 3, reason: '蓝色背景' }] }))
  const { kernel, cut, save, vision, sheet } = fixture
  const asset = await movie(fixture)
  cut.clips[1]!.source = { asset, name: '私有视频', kind: 'video', duration: 90 }
  cut.clips[1]!.inFrame = 10
  const request = await save()
  const task = await vision(1)
  expect(await kernel.agentFilmAssist({ ...request, task })).toMatchObject({ type: 'vision', matches: [{ second: 1.8 }] })
  const pixel = await sheet()
  expect(pixel(0.25, 0.25, 0)).toBeGreaterThan(235)
  expect(pixel(0.25, 0.75, 2)).toBeGreaterThan(235)
})

it('sends nothing without edit rights, a current snapshot, exact selections and a suitable model', async () => {
  const { kernel, cut, save, models, sent, vision } = await project()
  const request = await save()
  const ask = (change: object) => kernel.dispatch('agentFilmAssist', [{ ...request, task: translate, ...change }], {})
  await expect(kernel.dispatch('agentFilmAssist', [{ ...request, task: translate }], { principal: agent(['view']) })).rejects.toMatchObject(
    { code: 'forbidden' },
  )
  await expect(ask({ model: 'other' })).rejects.toMatchObject({ code: 'conflict' })
  await expect(ask({ rev: request.rev + 1 })).rejects.toMatchObject({ code: 'conflict' })
  await expect(ask({ cut: { ...request.cut, captions: [] } })).rejects.toMatchObject({ code: 'conflict' })
  await expect(ask({ task: { ...translate, ids: ['line-a', 'title'] } })).rejects.toMatchObject({ code: 'invalid' })
  await expect(ask({ task: { ...story, range: { start: 10, end: 41 } } })).rejects.toMatchObject({ code: 'invalid' })
  const task = await vision(2)
  await expect(ask({ task: { ...task, refs: [cut.clips[0]!.source!.asset] } })).rejects.toMatchObject({ code: 'invalid' })
  await expect(ask({ task: { ...task, path: '/tmp/secret' } })).rejects.toMatchObject({ code: 'invalid' })
  await expect(ask({ task: { ...task, query: '/private/shot.png' } })).rejects.toMatchObject({ code: 'invalid' })
  const model = await models.resolve('faux')
  models.resolve = async () => ({ ...model, input: ['text'] })
  await expect(ask({ task })).rejects.toThrow('不支持看图')
  const billing = models.billing
  models.billing = async (provider) => {
    cut.captions[1]!.text = '已变更'
    await save()
    return billing(provider)
  }
  await expect(ask({})).rejects.toMatchObject({ code: 'conflict' })
  expect(sent).not.toHaveBeenCalled()
})

it('rejects missing or duplicate replies, injected edits, invented targets, conflicting picks and tools without writing', async () => {
  const { kernel, save, vision } = await project(
    answer({ lines: [{ cue: 1, text: 'a' }] }),
    answer({
      lines: [
        { cue: 1, text: 'a' },
        { cue: 1, text: 'b' },
      ],
    }),
    answer({
      lines: [
        { cue: 1, text: 'a' },
        { cue: 2, text: 'b', audio: 'unconfirmed' },
      ],
    }),
    answer({ picks: [3], avoid: [], reason: '私有回复' }),
    answer({ picks: [1], avoid: [1], reason: '私有回复' }),
    answer({ matches: [{ panel: 2, reason: '私有回复' }] }),
    answer({ matches: [{ panel: 1, reason: '私有回复', second: 90 }] }),
    fauxAssistantMessage(fauxToolCall('compose_cut', { apply: true })),
  )
  const request = await save()
  const image = await vision(1)
  for (const task of [translate, translate, translate, story, story, image, image, translate]) {
    await expect(kernel.agentFilmAssist({ ...request, task })).rejects.toMatchObject({
      code: 'refused',
      message: expect.stringMatching(/^小派没有返回有效的剪辑建议/),
      detail: undefined,
    })
  }
  const state = await kernel.session()
  expect(state.rev).toBe(request.rev)
  expect(state.llmSpent[0]!.amount).toBeCloseTo(0.4)
})

it('records the charge but discards translations that arrive after a project edit', async () => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>()
  const { kernel, cut, save } = await project(() => {
    started.resolve()
    return release.promise
  })
  const request = await save()
  const pending = kernel.agentFilmAssist({ ...request, task: translate })
  await started.promise
  cut.captions[1]!.text = '船又走了'
  const revised = await save()
  release.resolve(
    answer({
      lines: [
        { cue: 1, text: 'Incoming!' },
        { cue: 2, text: 'Wait!' },
      ],
    }),
  )
  await expect(pending).rejects.toMatchObject({ code: 'conflict' })
  expect(await kernel.session()).toMatchObject({ rev: revised.rev, llmSpent: [{ amount: 0.05, currency: 'USD' }] })
})

it('lets only the requesting page cancel this assistance, independently of other one-shots', async () => {
  const started = Promise.withResolvers<AbortSignal>()
  const { kernel, save } = await project((_, options) => {
    const signal = options!.signal!
    started.resolve(signal)
    return new Promise((resolve) => signal.addEventListener('abort', () => resolve(answer({})), { once: true }))
  })
  const request = await save()
  const page = { client: 'mine' }
  const pending = kernel.dispatch('agentFilmAssist', [{ ...request, task: translate }], page)
  const signal = await started.promise
  await kernel.dispatch('agentFilmAssistAbort', [request.id], { client: 'other' })
  await kernel.dispatch('agentContinuityAbort', [request.id], page)
  expect(signal.aborted).toBe(false)
  const cancelled = expect(pending).rejects.toThrow('已取消')
  await kernel.dispatch('agentFilmAssistAbort', [request.id], page)
  await cancelled
  expect(signal.aborted).toBe(true)
})

const rating = { acting: 75, plot: 55, continuity: 65, reason: '回头时停顿，符合犹豫的情绪' }
const fact = (panel: number) => ({
  panel,
  beat: 'conflict',
  role: 'reaction',
  size: 'close',
  emotion: '犹豫',
  energy: 52,
  lens: '长焦感',
  framing: '右侧人物回头',
  ...rating,
})
const details = (...panels: number[]) => ({ summary: '情绪由期待转为犹豫', findings: [], facts: panels.map(fact) })

it('maps only consented programme frames and the chosen take, with whole safe dialogue and no project handles', async () => {
  const { kernel, cut, direction, sent, sheet } = await project(
    answer({
      ...details(3, 2, 1),
      findings: [
        { panel: 1, code: 'anatomy', text: '手掌变形' },
        { panel: 2, against: 1, code: 'gaze', text: '两人均向右看' },
      ],
    }),
  )
  cut.captions.push(
    { id: 'leak1', start: 11, frames: 2, text: 'https://private.example/scene' },
    { id: 'leak2', start: 12, frames: 1, text: '密码：私有' },
    { id: 'leak3', start: 13, frames: 1, text: '提到 private-1 与 board-2' },
  )
  const ref = refOf(cut.clips[3]!.source!.asset)
  const request = await direction({ start: 10, end: 30 }, [ref])
  const result = await kernel.agentDirection({ ...request, script: true })
  expect(result.findings).toEqual([
    { item: 'private-1', frame: 12, code: 'anatomy', text: '手掌变形' },
    { item: 'private-2', frame: 20, reference: 'private-1', code: 'gaze', text: '两人均向右看' },
  ])
  expect(result.evidence).toMatchObject([
    { item: 'private-1', frame: 12 },
    { item: 'private-2', frame: 20 },
    { ref, ...rating },
  ])
  expect(result.evidence[2]).not.toHaveProperty('item')
  expect(result.points).toMatchObject([
    { item: 'private-1', frame: 12 },
    { item: 'private-2', frame: 20 },
  ])
  const pixel = await sheet()
  expect(pixel(0.25, 0.25, 0)).toBeGreaterThan(230)
  expect(pixel(0.75, 0.25, 2)).toBeGreaterThan(230)
  expect(pixel(0.25, 0.75, 1)).toBeGreaterThan(230)
  const { messages } = sent.mock.calls[0]![1]
  expect(messages.map((m) => m.role)).toEqual(['system', 'user'])
  const payload = JSON.stringify(messages)
  expect(payload).toContain('灯塔亮起')
  expect(payload).toContain('船来啦')
  expect(payload).not.toContain(ref)
  expect(payload).not.toMatch(/私有|private-|board-|leak|https:|[a-f0-9]{64}\.png/)
  expect(await kernel.session()).toMatchObject({ rev: request.rev, llmSpent: [{ amount: 0.05, currency: 'USD' }] })
})

it('reuses a confirmed director sheet only while its programme pictures still match', async () => {
  const { kernel, cut, direction, sent } = await project(answer(details(1, 2)), answer(details(1, 2)))
  const request = await direction()
  const first = await kernel.agentDirection(request)
  expect(sent).toHaveBeenCalledOnce()
  const again = await kernel.agentDirection({ ...request, id: 'a'.repeat(32) })
  expect(again.evidence).toEqual(first.evidence)
  expect(again.notices.join('')).toContain('复用')
  expect(sent).toHaveBeenCalledOnce()

  cut.clips[1]!.source = cut.clips[0]!.source!
  const changed = await direction()
  expect(changed.rev).toBeGreaterThan(request.rev)
  const revised = await kernel.agentDirection(changed)
  expect(sent).toHaveBeenCalledTimes(2)
  expect(revised.evidence[0]!.ref).toBe(refOf(cut.clips[0]!.source!.asset))
  expect(revised.workedOn).toMatchObject({ rev: changed.rev, cut: { clips: cut.clips.map(({ id, source }) => ({ id, source })) } })
})

it('reconciles distant scenes, the sheet boundary and performance scores in one approved overview without script opt-in', async () => {
  const { kernel, cut, direction, sent } = await project(
    answer(details(1, 2, 3, 4)),
    answer(details(1, 2)),
    answer({
      summary: '片尾情绪与片头呼应',
      findings: [
        { code: 'wardrobe', panel: 5, against: 1, text: '外套改变' },
        { code: 'direction', panel: 5, against: 4, text: '行进方向反转' },
      ],
      beats: [
        { panel: 1, beat: 'setup' },
        { panel: 4, beat: 'resolution' },
      ],
      comparisons: [{ ...rating, panel: 6, acting: 89, reason: '较前一版更自然' }],
    }),
  )
  cut.clips.push({ ...cut.clips[0]!, id: 'private-4' })
  const ref = refOf(cut.clips[1]!.source!.asset)
  const result = await kernel.agentDirection(await direction({ start: 0, end: 50 }, [ref]))
  expect(result.findings).toMatchObject([
    { item: 'private-4', frame: 40, reference: 'private-0' },
    { item: 'private-4', frame: 40, reference: 'private-3' },
  ])
  expect(result.evidence.map((e) => e.beat)).toEqual(['setup', 'setup', 'setup', 'resolution', 'resolution', 'conflict'])
  expect(result.evidence[5]).toMatchObject({ ref, acting: 89, reason: '较前一版更自然' })
  expect(sent).toHaveBeenCalledTimes(3)
  for (const [, context] of sent.mock.calls) {
    const payload = JSON.stringify(context.messages)
    expect(payload).not.toContain(ref)
    expect(payload).not.toMatch(/私有|private-|board-|船来啦|灯塔亮起|船员离岸/)
  }
  expect(result.notices).toContain('片尾情绪与片头呼应')
})

it('sends no director request without edit access, confirmed cost and scope, a current cut and an image-capable model', async () => {
  const { kernel, models, direction, sent } = await project()
  const request = await direction()
  const ask = (change: object) => kernel.dispatch('agentDirection', [{ ...request, ...change }], {})
  await expect(kernel.dispatch('agentDirection', [request], { principal: agent(['view']) })).rejects.toMatchObject({ code: 'forbidden' })
  for (const change of [
    { confirmed: undefined },
    { confirmed: false },
    { script: undefined },
    { range: undefined },
    { range: { start: 0, end: 41 } },
    { maxCalls: 2 },
    { maxCalls: 33 },
    { refs: ['m-unknown-png'] },
    { refs: ['/tmp/private.png'] },
    { asset: 'secret' },
  ])
    await expect(ask(change)).rejects.toMatchObject({ code: 'invalid' })
  for (const change of [
    { cap: { amount: 2, currency: 'USD' } },
    { billing: 'plan' },
    { provider: 'elsewhere' },
    { model: 'other' },
    { rev: request.rev + 1 },
    { cut: { ...request.cut, clips: [] } },
  ])
    await expect(ask(change)).rejects.toMatchObject({ code: 'conflict' })
  const model = await models.resolve('faux')
  models.resolve = async () => ({ ...model, input: ['text'] })
  await expect(ask({})).rejects.toThrow('不支持看图')
  expect(sent).not.toHaveBeenCalled()
})

it('does not redirect consent to a different cap while preparing the approved sheet', async () => {
  const { kernel, models, direction, sent } = await project()
  const request = await direction()
  const { preferences } = await kernel.session()
  models.billing = async () => {
    await kernel.savePreferences({ agent: { ...preferences.agent, turnCap: { amount: 5, currency: 'USD' } } })
    return 'metered'
  }
  await expect(kernel.agentDirection(request)).rejects.toMatchObject({ code: 'conflict' })
  expect(sent).not.toHaveBeenCalled()
})

it('records a late answer but never sends the next sheet after an intervening edit', async () => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>()
  const { kernel, cut, direction, save, sent } = await project(() => {
    started.resolve()
    return release.promise
  })
  cut.clips.push({ ...cut.clips[0]!, id: 'extra' })
  const pending = kernel.agentDirection(await direction({ start: 0, end: 50 }))
  await started.promise
  cut.clips[0]!.frames++
  const updated = await save()
  release.resolve(answer(details(1, 2, 3, 4)))
  await expect(pending).rejects.toMatchObject({ code: 'conflict' })
  expect(sent).toHaveBeenCalledOnce()
  expect(await kernel.session()).toMatchObject({ rev: updated.rev, llmSpent: [{ amount: 0.05, currency: 'USD' }] })
})

it('shares one director charge cap across every sheet and stops before the second request', async () => {
  const { kernel, cut, direction, sent } = await project(answer(details(1, 2, 3, 4)))
  cut.clips.push({ ...cut.clips[0]!, id: 'extra' })
  const { preferences } = await kernel.session()
  await kernel.savePreferences({ agent: { ...preferences.agent, turnCap: { amount: 0.05, currency: 'USD' } } })
  await expect(kernel.agentDirection(await direction({ start: 0, end: 50 }))).rejects.toThrow('花费上限')
  expect(sent).toHaveBeenCalledOnce()
  expect((await kernel.session()).llmSpent).toEqual([{ amount: 0.05, currency: 'USD' }])
})

it('refuses missing or repeated evidence, outside targets, forged edit coordinates, unsafe replies and proposed tools', async () => {
  const { kernel, direction } = await project(
    answer(details(1)),
    answer(details(1, 1)),
    answer(details(1, 3)),
    answer({ ...details(1, 2), findings: [{ code: 'prop', panel: 1, against: 2, text: '私有回复' }] }),
    answer({ ...details(1, 2), findings: [{ code: 'motion', panel: 2, text: '私有回复' }] }),
    answer({ ...details(), facts: [fact(1), { ...fact(2), frame: 1 }] }),
    answer({ ...details(1, 2), summary: 'file:///private/secret.png' }),
    fauxAssistantMessage(fauxToolCall('compose_cut', { apply: true })),
  )
  const request = await direction()
  for (let i = 0; i < 8; i++)
    await expect(kernel.agentDirection(request)).rejects.toMatchObject({
      code: 'refused',
      message: expect.stringMatching(/^小派看画面后没有返回有效结果/),
      detail: undefined,
    })
  const state = await kernel.session()
  expect(state.rev).toBe(request.rev)
  expect(state.llmSpent[0]!.amount).toBeCloseTo(0.4)
})

it('cancels the pending director request only for its author and only through its own abort channel', async () => {
  const started = Promise.withResolvers<AbortSignal>()
  const { kernel, direction } = await project((_, options) => {
    const signal = options!.signal!
    started.resolve(signal)
    return new Promise((resolve) => signal.addEventListener('abort', () => resolve(answer(details(1, 2))), { once: true }))
  })
  const request = await direction()
  const page = { client: 'mine' }
  const pending = kernel.dispatch('agentDirection', [request], page)
  const signal = await started.promise
  await kernel.dispatch('agentDirectionAbort', [request.id], { client: 'other' })
  await kernel.dispatch('agentFilmAssistAbort', [request.id], page)
  expect(signal.aborted).toBe(false)
  const cancelled = expect(pending).rejects.toThrow('已取消')
  await kernel.dispatch('agentDirectionAbort', [request.id], page)
  await cancelled
  expect(signal.aborted).toBe(true)
})

it.skipIf(!bin)('directs attention to an off-centre camera key without sending the cues or an extra sheet', async () => {
  const { kernel, cut, direction, sent } = await project(
    answer({ ...details(2), findings: [{ code: 'motion', panel: 2, text: '转身时跳动' }] }),
  )
  cut.clips[1]!.keyframes = [
    { frame: 0, x: 0 },
    { frame: 2, x: 0.25 },
    { frame: 9, x: 0 },
  ]
  const result = await kernel.agentDirection(await direction({ start: 10, end: 20 }))
  expect(result.evidence).toMatchObject([{ item: 'private-1', frame: 12 }])
  expect(result.findings).toMatchObject([{ item: 'private-1', frame: 12, code: 'motion' }])
  expect(sent).toHaveBeenCalledOnce()
  expect(JSON.stringify(sent.mock.calls[0]![1].messages)).not.toMatch(/私有|灯塔亮起|船来啦|board-|private-/)
})

it.skipIf(!bin)('samples retimed programme frames and reference moments on their respective clocks', async () => {
  const fixture = await project(
    answer({
      ...details(),
      facts: [{ ...fact(3), focus: { x: 0.8, y: 0.5 } }, fact(4), fact(5), fact(6)],
      findings: [{ code: 'motion', panel: 2, text: '动作中断' }],
    }),
  )
  const { kernel, cut, direction, sheet } = fixture
  const asset = await movie(fixture)
  const clip = cut.clips[1]!
  clip.source = { asset, kind: 'video', name: '私有视频', duration: 90 }
  clip.inFrame = 10
  clip.retime = { reverse: true }
  clip.transform = { x: 0.1, y: 0, scale: 1.2, rotation: 0, opacity: 1 }
  const ref = refOf(asset)
  const result = await kernel.agentDirection(await direction({ start: 12, end: 18 }, [ref]))
  expect(result.evidence).toMatchObject([
    { item: clip.id, frame: 17, ref, second: 1.2 },
    { ref, second: 0.2 },
    { ref, second: 1 },
    { ref, second: 1.8 },
  ])
  expect(result.findings).toMatchObject([{ item: clip.id, frame: 15, code: 'motion' }])
  expect(result.evidence[0]!.focus?.x).toBeCloseTo(2 / 3)
  expect(matchingFact(result.evidence[0]!, { ...clip, start: 10 }, cut.fps)).toBe(true)
  expect(matchingFact(result.evidence[0]!, { ...clip, start: 10, inFrame: 0 }, cut.fps)).toBe(false)
  const pixel = await sheet()
  expect(pixel(0.16, 0.25, 2)).toBeGreaterThan(225)
  expect(pixel(0.16, 0.75, 0)).toBeGreaterThan(225)
})

const ffmpeg = bin && join(bin, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
const vp9 = ffmpeg && ['-encoders', '-decoders'].every((mode) => spawnSync(ffmpeg, ['-hide_banner', mode]).stdout?.includes('libvpx-vp9'))
it.skipIf(!vp9)('does not leak the opaque backing of a transparent WebM to either timeline or reference panels', async () => {
  const { root, kernel, cut, direction, sheet } = await project(answer(details(2, 4, 5, 6)))
  const runner = localProcesses(() => {})
  onTestFinished(() => runner.close())
  const file = join(root, 'transparent.webm')
  const run = await runner.run({
    name: 'FFmpeg',
    command: ffmpeg!,
    args: [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=red@0.35:s=160x90:r=10:d=1,format=yuva420p',
      '-c:v',
      'libvpx-vp9',
      '-pix_fmt',
      'yuva420p',
      file,
    ],
  })
  expect(run.code, run.tail.join('\\n')).toBe(0)
  const asset = await kernel.importMedia(
    (async function* () {
      yield await readFile(file)
    })(),
  )
  cut.clips[1]!.source = { asset, kind: 'video', name: '透明视频', duration: 1 }
  await kernel.agentDirection(await direction({ start: 10, end: 20 }, [refOf(asset)]))
  const pixel = await sheet()
  for (const y of [0.25, 0.75]) {
    expect(pixel(0.16, y, 0)).toBeGreaterThan(65)
    expect(pixel(0.16, y, 0)).toBeLessThan(110)
  }
})
