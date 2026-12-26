import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { engineService, modelOffers } from '@picreation/kernel/testing'
import type { DownloadRequest, EnginePlan, ModelEntry, ModelOffer, PluginContext } from '@picreation/plugin-api'
import { requestFor, runOn } from '@picreation/provider-kit/testing'
import { expect, it, onTestFinished, vi } from 'vitest'
import { AudioBackend } from './audio.ts'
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
  const install = async () => {
    const folder = join(dir, `${AUDIO_VERSION}-${build!.variant}`)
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
  expect(b.catalog().models).toMatchObject([{ file: entry.path, capabilities: ['text-to-speech'] }])
  b.library.download('kokoro')
  expect(queued).toHaveLength(1)
  const request = await requestFor({ model: 'kokoro', kind: 'video', task: 'text-to-speech', prompt: '' })
  expect(await b.check(request)).toEqual({ ok: true })
  expect(await b.check({ ...request, task: 'video-to-audio' })).toMatchObject({ ok: false })
  entries.splice(0)
  change()
  expect(await b.check(request)).toMatchObject({ ok: false, reason: expect.stringContaining('获取模型') })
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
