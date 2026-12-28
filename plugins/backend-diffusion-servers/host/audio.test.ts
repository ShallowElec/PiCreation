import { mkdir, mkdtemp, realpath, rm, stat, symlink, truncate, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { engineService, modelOffers } from '@picreation/kernel/testing'
import type { DownloadRequest, EnginePlan, ModelEntry, ModelOffer, PluginContext } from '@picreation/plugin-api'
import { requestFor, runOn } from '@picreation/provider-kit/testing'
import { expect, it, onTestFinished, vi } from 'vitest'
import { AudioBackend } from './audio.ts'
import { verifiedSamFile } from './audioSam.ts'
import { AUDIO_VERSION, audioChoices } from './release.ts'
import { executable } from './unpack.ts'

function gguf(path: string, size: number, sha256?: string): ModelEntry {
  return {
    id: sha256 ? `sha256:${sha256}` : `path:${path}`,
    path,
    size,
    ...(sha256 && { sha256 }),
    kind: 'other',
    format: 'gguf',
    copies: [],
    downloaded: false,
    modified: 0,
    source: {},
    card: { name: basename(path) },
  }
}

const build = audioChoices().builds[0]
async function desktop() {
  const dataDir = await mkdtemp(join(tmpdir(), 'audio-desktop-'))
  const dir = join(dataDir, 'audio-cpp', 'engines')
  const library = join(dataDir, 'models')
  const entries: ModelEntry[] = []
  const changes = new Set<() => void>()
  const queued: DownloadRequest[] = []
  const log = vi.fn()
  const downloads = {
    list: () => [],
    onProgress: () => () => {},
    cancel: vi.fn(),
    finished: async () => {},
    enqueue: async (r: DownloadRequest) => String(queued.push(r)),
  }
  const models = {
    dir: library,
    list: () => entries,
    onChange: (listener: () => void) => {
      changes.add(listener)
      return () => changes.delete(listener)
    },
    offers: (list: () => ModelOffer[]) => modelOffers({ models, downloads, dataDir, log }, list),
  }
  const acquire = vi.fn(async () => ({ release: vi.fn() }))
  const run = vi.fn(async () => ({ code: 1, tail: [] }))
  const b = new AudioBackend({
    dataDir,
    log,
    models,
    downloads,
    gpu: { acquire },
    process: { run },
    engines(this: PluginContext, plan: EnginePlan) {
      return engineService(this)(plan)
    },
  } as unknown as PluginContext)
  onTestFinished(async () => {
    b.dispose()
    await rm(dataDir, { recursive: true, force: true })
  })
  await b.start()
  const install = async (version = AUDIO_VERSION, active = true) => {
    const folder = join(dir, `${version}-${build!.variant}`)
    await mkdir(folder, { recursive: true })
    await writeFile(executable(folder, 'audio-cpp'), 'cli')
    await writeFile(join(dir, 'active'), active ? `engine:${build!.variant}` : '')
    await b.library.refresh()
  }
  const change = () => changes.forEach((f) => f())
  return { b, install, entries, change, queued, downloads, acquire, run, library }
}

it.skipIf(!build)('installs no weights with the engine and uses a renamed matching GGUF until its library entry goes away', async () => {
  const { b, entries, queued, change, install, library } = await desktop()
  expect(b.library.state().items.some((i) => i.id === 'kokoro')).toBe(false)
  await install()
  expect(b.catalog()).toMatchObject({ noModels: true, ready: false })
  expect(queued).toHaveLength(0)
  expect(b.library.state().items.find((i) => i.id === 'controlfoley')).toMatchObject({
    capabilities: ['video-to-audio'],
    licence: { commercial: false },
  })
  b.library.download('kokoro')
  const { file, sha256, size } = queued[0]!
  expect(queued[0]).toMatchObject({ into: 'models', size: 189550976, model: { kind: 'other' } })
  const path = join(library, file)
  const entry = gguf(path, size!, 'f'.repeat(64))
  entries.push(entry)
  change()
  expect(b.catalog().ready).toBe(false)
  expect(b.library.state().items.find((i) => i.id === 'kokoro')?.state).toBe('failed')
  entry.sha256 = sha256!
  entry.path = join(library, 'my-voice.gguf')
  change()
  expect(b.catalog().models.filter((model) => !model.lacking)).toMatchObject([
    {
      file: entry.path,
      capabilities: ['text-to-speech'],
      takes: expect.arrayContaining(['prompt']),
      fields: [{ id: 'voice', field: { options: expect.arrayContaining([expect.objectContaining({ value: 'zm_yunxi' })]) } }],
    },
  ])
  const speech = await requestFor({ model: 'kokoro', kind: 'audio', task: 'text-to-speech', prompt: '你好', params: { voice: 'zm_yunxi' } })
  onTestFinished(() => rm(speech.dir, { recursive: true, force: true }))
  expect(await b.check(speech)).toEqual({ ok: true })
  expect(await b.check({ ...speech, params: { voice: 'ryan' } })).toMatchObject({ ok: false })
  await expect(runOn(b, { model: 'kokoro', kind: 'audio', prompt: '风声' })).rejects.toMatchObject({ code: 'invalid_input' })
  b.library.download('kokoro')
  expect(queued).toHaveLength(1)
  const request = await requestFor({ model: 'kokoro', kind: 'video', task: 'text-to-speech', prompt: '' })
  expect(await b.check(request)).toEqual({ ok: true })
  expect(await b.check({ ...request, task: 'video-to-audio' })).toMatchObject({ ok: false })
  entries.splice(0)
  change()
  expect(await b.check(request)).toMatchObject({ ok: false, reason: expect.stringContaining('获取模型') })
})

const align = 'qwen3-forced-aligner'
const voice = 'qwen3-voice-design'

it.skipIf(!build)('offers the licensed Qwen tools before setup and only cancels their shared build with its last user', async () => {
  const { b, downloads, queued } = await desktop()
  const models = b.library.state().items.filter((i) => i.kind === 'model')
  expect(models.map((i) => i.id)).toEqual([align, voice])
  for (const item of models) {
    expect(item.licence).toMatchObject({
      commercial: true,
      terms: expect.stringContaining('Apache-2.0'),
      url: expect.stringContaining('https://huggingface.co/Qwen/'),
    })
    expect(b.catalog().models.find((m) => m.id === item.id)).toMatchObject({
      licence: item.licence,
      fileName: expect.stringMatching(/\.gguf$/),
      lacking: expect.arrayContaining([`audio.cpp ${AUDIO_VERSION}`]),
    })
  }
  const queuedEngine = Promise.withResolvers<string>()
  const enqueue = downloads.enqueue
  downloads.enqueue = async (request) => {
    const id = await enqueue(request)
    if (request.into === 'data') queuedEngine.resolve(id)
    return id
  }
  b.library.download(align)
  b.library.download(voice)
  const engineId = await queuedEngine.promise
  expect(queued.filter((q) => q.into === 'data')).toHaveLength(1)
  for (const item of models) {
    const weight = queued.find((q) => q.model?.architecture === item.id)!
    expect(weight.urls[0]).toMatch(/^https:\/\/huggingface\.co\/audio-cpp\/audio\.cpp-gguf\/resolve\/[0-9a-f]{40}\/.+q8_0\.gguf$/)
    expect(weight.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(item.size).toBe(weight.size! + build!.files[0]!.size)
  }
  b.library.cancel(align)
  const nativeState = () => b.library.state().items.find((i) => i.id === `engine:${build!.variant}`)?.state
  expect(nativeState()).toBe('downloading')
  const done = Promise.withResolvers<void>()
  const off = b.library.onChange(() => {
    if (nativeState() === 'available') done.resolve()
  })
  b.library.cancel(voice)
  await done.promise
  off()
  expect(downloads.cancel).toHaveBeenCalledWith(engineId)
})

it.skipIf(!build)('activates an installed native runtime for a verified import without re-downloading either', async () => {
  const { b, install, entries, change, queued, library } = await desktop()
  await install(AUDIO_VERSION, false)
  const path = join(library, 'renamed.gguf')
  entries.push({
    path,
    format: 'gguf',
    size: 2817000064,
    copies: [],
    kind: 'other',
    id: 'voice',
    card: { name: 'Voice' },
    source: {},
    downloaded: false,
    modified: 0,
    sha256: 'b86e03d1d2077bbaed157ab7a7fc646c3e309e69afa52c5e1c86b622b4715057',
  })
  change()
  const item = () => b.library.state().items.find((i) => i.id === voice)
  expect(item()?.state).toBe('available')
  const ready = Promise.withResolvers<void>()
  const off = b.onCatalog(() => {
    if (b.catalog().ready) ready.resolve()
  })
  b.library.download(voice)
  await ready.promise
  off()
  expect(item()?.state).toBe('installed')
  expect(queued).toEqual([])
})

it.skipIf(!build)('requires verified Qwen weights, one exact recording for alignment and no conditioning for voice design', async () => {
  const { b, install, entries, change, queued, library, run } = await desktop()
  await install()
  for (const id of [align, voice]) b.library.download(id)
  for (const { file, size } of queued) entries.push({ ...gguf(join(library, file), size!), downloaded: true })
  change()
  expect(b.catalog().ready).toBe(false)
  for (const [i, entry] of entries.entries()) entry.sha256 = queued[i]!.sha256
  change()
  const request = await requestFor({
    kind: 'audio',
    model: voice,
    planning: true,
    media: [],
    prompt: '对白',
    creation: { studio: { kind: 'voice', description: '温暖舒缓', language: 'zh' } },
  })
  onTestFinished(() => rm(request.dir, { recursive: true, force: true }))
  expect(await b.check(request)).toEqual({ ok: true })
  for (const extra of [
    { media: ['reference'] },
    { duration: 3 },
    { prompt: '' },
    { seed: -1 },
    { params: { voice: 'vivian' } },
    { model: align },
  ])
    expect((await b.check({ ...request, ...extra })).ok).toBe(false)
  const plan = {
    ...request,
    model: align,
    prompt: '',
    media: ['planned'],
    duration: 300,
    creation: { studio: { kind: 'align', language: 'yue', transcript: '對白' } as const },
  }
  expect(await b.check(plan)).toEqual({ ok: true })
  for (const extra of [
    { media: [] },
    { media: ['a', 'b'] },
    { duration: 300.01 },
    { media: ['https://example.org/private.wav'], planning: undefined },
  ])
    expect((await b.check({ ...plan, ...extra })).ok).toBe(false)
  expect(await b.check({ ...request, planning: undefined })).toMatchObject({ ok: false, reason: expect.stringContaining('校验') })
  expect(run).not.toHaveBeenCalled()
})

const small = {
  size: 2379290272,
  sha256: '82e7aaf7b8c458f67183a4924950dbb10ad1979a9c057f1a906c79752a4ba243',
}
const model = 'sam-audio-small-q8-0'

it.skipIf(!build)('only offers SAM Audio after checking an explicit import, and rejects stale weights before inference', async () => {
  const { b, entries, install, queued, change, library, run } = await desktop()
  await install()
  const choice = () => b.catalog().models.find((m) => m.id === model)
  expect(choice()).toMatchObject({ lacking: ['SAM Audio GGUF'], note: expect.stringMatching(/SAM License.*导入模型文件/) })
  expect(b.library.state().items.find((item) => item.id === model)).toBeUndefined()
  expect(() => b.library.download(model)).toThrow(/SAM License/)
  expect(queued).toEqual([])
  const path = join(library, '..', 'renamed.gguf')
  await writeFile(path, '')
  await truncate(path, small.size)
  const entry = { ...gguf(path, small.size), modified: (await stat(path)).mtimeMs }
  entries.push(entry)
  change()
  expect(b.catalog().ready).toBe(false)
  entry.sha256 = 'f'.repeat(64)
  change()
  expect(b.catalog().ready).toBe(false)
  entry.sha256 = small.sha256
  entry.downloaded = true
  change()
  expect(b.catalog().ready).toBe(false)
  entry.downloaded = false
  change()
  expect(choice()).toMatchObject({
    file: entry.path,
    sha256: small.sha256,
    licence: { terms: expect.stringContaining('SAM License'), url: 'https://github.com/facebookresearch/sam-audio/blob/main/LICENSE' },
    tiers: [],
    takes: ['prompt', 'seed'],
    capabilities: ['studio-audio'],
    creative: { studio: { kind: 'separate', audio: true, video: true, maxInputs: 2 } },
  })
  expect(b.catalog()).toMatchObject({ local: true, ready: true })
  const request = await requestFor({
    model,
    kind: 'audio',
    duration: 1,
    prompt: 'a whistle',
    media: [join(library, 'clip.wav')],
    creation: { studio: { kind: 'separate', visual: 'none', anchors: [] } },
  })
  onTestFinished(() => rm(request.dir, { recursive: true, force: true }))
  const plan = { ...request, planning: true as const, media: ['planned'] }
  expect(await b.check(plan)).toEqual({ ok: true })
  for (const patch of [
    { prompt: ' ' },
    { kind: 'video' },
    { task: 'isolate-speech' },
    { duration: 60.1 },
    { seed: -1 },
    { init: { path: 'file.png', strength: 0.5 } },
    { media: ['planned', 'unasked'] },
  ] as const)
    expect((await b.check({ ...plan, ...patch, media: patch.media ? [...patch.media] : plan.media })).ok).toBe(false)
  await utimes(path, 1, 1)
  expect(await b.check(request)).toMatchObject({ ok: false, reason: expect.stringContaining('重新扫描') })
  expect(await b.check({ ...request, media: ['https://example.org/clip.wav'] })).toMatchObject({ ok: false })
  await expect(runOn(b, { ...plan, media: ['planned'] })).rejects.toThrow(/本机/)
  expect(run).not.toHaveBeenCalled()
  entries.splice(0)
  change()
  expect(await b.check(plan)).toMatchObject({ ok: false, reason: expect.stringContaining('导入模型文件') })
})

it.skipIf(!build)('selects only an external SAM copy, never a download or a link back to it, and follows rescans', async () => {
  const { b, entries, install, change, library } = await desktop()
  await install()
  await mkdir(library)
  const inside = join(library, 'other.gguf')
  const outside = `${library}-mine.gguf`
  for (const file of [inside, outside]) {
    await writeFile(file, '')
    await truncate(file, small.size)
  }
  const alias = `${library}-alias`
  await symlink(library, alias, 'junction')
  const copies = [inside, join(alias, 'other.gguf')]
  const choice = () => b.catalog().models.find((m) => m.id === model)
  for (const path of copies) {
    entries.push({ ...gguf(path, small.size, small.sha256), modified: (await stat(path)).mtimeMs })
    change()
    expect(choice()).toMatchObject({ lacking: ['SAM Audio GGUF'] })
    entries.pop()
  }
  entries.push({ ...gguf(join(library, 'main.gguf'), small.size, small.sha256), downloaded: true, modified: 1, copies })
  change()
  expect(choice()).toMatchObject({ lacking: ['SAM Audio GGUF'] })
  copies.push(outside)
  change()
  expect(choice()).toMatchObject({ file: outside, sha256: small.sha256 })
  copies.pop()
  change()
  expect(choice()).toMatchObject({ lacking: ['SAM Audio GGUF'] })
})

it('checks the selected SAM copy against its own bytes and rejects a same-size replacement or a withdrawn import', async () => {
  const root = await mkdtemp(join(tmpdir(), 'audio-copy-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const dir = join(root, 'models')
  const copy = join(root, 'copy.gguf')
  await mkdir(dir)
  await writeFile(copy, 'abc')
  const weight = { size: 3, sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' }
  const entry = { ...gguf(join(dir, 'main.gguf'), weight.size, weight.sha256), downloaded: true, modified: 1, copies: [copy] }
  const library = { dir, list: () => [entry] }
  await expect(verifiedSamFile(library, copy, weight)).resolves.toBe(await realpath(copy))
  await expect(verifiedSamFile(library, entry.path, weight)).rejects.toMatchObject({ code: 'model' })
  await writeFile(copy, 'bad')
  await utimes(copy, 1, 1)
  await expect(verifiedSamFile(library, copy, weight)).rejects.toMatchObject({ code: 'model' })
  await writeFile(copy, 'abc')
  entry.copies = []
  await expect(verifiedSamFile(library, copy, weight)).rejects.toMatchObject({ code: 'model' })
})

it.skipIf(!build)('does not send SAM options to a retained older engine', async () => {
  const { b, entries, install, library } = await desktop()
  entries.push(gguf(join(library, 'local.gguf'), small.size, small.sha256))
  await install('v0.9.8')
  expect(b.catalog()).toMatchObject({ ready: false, engine: { version: 'v0.9.8' }, problem: expect.stringContaining(AUDIO_VERSION) })
})

it.skipIf(build?.variant !== 'cpu')(
  'waits for the running CPU voice process before allowing uninstall and never reserves a GPU',
  async () => {
    const { b, queued, entries, change, install, acquire, run } = await desktop()
    await install()
    b.library.download('kokoro')
    const { size, sha256 } = queued[0]!
    entries.push(gguf('speech.gguf', size!, sha256))
    change()
    const started = Promise.withResolvers<void>()
    const done = Promise.withResolvers<{ code: number; tail: never[] }>()
    run.mockImplementationOnce(() => {
      started.resolve()
      return done.promise
    })
    const running = runOn(b, { model: 'kokoro', task: 'text-to-speech', kind: 'video', prompt: '你好' })
    await Promise.race([started.promise, running])
    await expect(b.library.remove('engine:cpu')).rejects.toThrow('正在运行')
    done.resolve({ code: 1, tail: [] })
    await expect(running).rejects.toThrow()
    expect(acquire).not.toHaveBeenCalled()
    await b.library.remove('engine:cpu')
    expect(b.catalog().ready).toBe(false)
    expect(b.catalog().models.some((m) => !m.lacking?.length)).toBe(false)
    expect(b.library.state().items.some((m) => m.id === 'kokoro')).toBe(false)
  },
)
