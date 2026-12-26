import { mkdir, mkdtemp, realpath, rm, stat, symlink, truncate, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { engineService, modelOffers } from '@picreation/kernel/testing'
import type { DownloadRequest, EnginePlan, ModelEntry, ModelOffer, PluginContext } from '@picreation/plugin-api'
import { requestFor, runOn } from '@picreation/provider-kit/testing'
import { expect, it, onTestFinished, vi } from 'vitest'
import { AudioBackend } from './audio.ts'
import { verifiedSamFile } from './audioSam.ts'
import { AUDIO_VERSION, audioChoices } from './release.ts'
import { executable } from './unpack.ts'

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
  const install = async (version = AUDIO_VERSION) => {
    const folder = join(dir, `${version}-${build!.variant}`)
    await mkdir(folder, { recursive: true })
    await writeFile(executable(folder, 'audio-cpp'), 'cli')
    await writeFile(join(dir, 'active'), `engine:${build!.variant}`)
    await b.library.refresh()
  }
  const change = () => changes.forEach((f) => f())
  return { b, install, entries, change, queued, acquire, run, library }
}

it.skipIf(!build)('installs no weights with the engine and uses a renamed matching GGUF until its library entry goes away', async () => {
  const { b, entries, queued, change, install, library } = await desktop()
  expect(b.library.state().items.some((i) => i.kind === 'model')).toBe(false)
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
  const entry = { path, size, format: 'gguf', copies: [], sha256: 'f'.repeat(64) } as unknown as ModelEntry
  entries.push(entry)
  change()
  expect(b.catalog().ready).toBe(false)
  expect(b.library.state().items.find((i) => i.id === 'kokoro')?.state).toBe('failed')
  entry.sha256 = sha256!
  entry.path = join(library, 'my-voice.gguf')
  change()
  expect(b.catalog().models.filter((model) => !model.lacking)).toMatchObject([{ file: entry.path, capabilities: ['text-to-speech'] }])
  b.library.download('kokoro')
  expect(queued).toHaveLength(1)
  const request = await requestFor({ model: 'kokoro', kind: 'video', task: 'text-to-speech', prompt: '' })
  expect(await b.check(request)).toEqual({ ok: true })
  expect(await b.check({ ...request, task: 'video-to-audio' })).toMatchObject({ ok: false })
  entries.splice(0)
  change()
  expect(await b.check(request)).toMatchObject({ ok: false, reason: expect.stringContaining('获取模型') })
})

const small = {
  format: 'gguf',
  downloaded: false,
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
  const entry = { ...small, path, copies: [], modified: (await stat(path)).mtimeMs, sha256: undefined } as unknown as ModelEntry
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
  const entry = { ...small, path: join(library, 'main.gguf'), downloaded: true, modified: 1, copies } as ModelEntry
  entries.push(entry)
  change()
  const choice = () => b.catalog().models.find((m) => m.id === model)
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
  const entry = { ...weight, format: 'gguf', path: join(dir, 'main.gguf'), downloaded: true, modified: 1, copies: [copy] } as ModelEntry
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
  entries.push({ ...small, path: join(library, 'local.gguf') } as ModelEntry)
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
    entries.push({ size, sha256, path: 'speech.gguf', format: 'gguf', copies: [] } as unknown as ModelEntry)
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
    expect(b.catalog()).toMatchObject({ ready: false, models: [] })
    expect(b.library.state().items.some((m) => m.kind === 'model')).toBe(false)
  },
)
