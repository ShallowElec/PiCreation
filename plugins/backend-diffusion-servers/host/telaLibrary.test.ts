import { join } from 'node:path'
import type { DownloadInfo, DownloadRequest, LibraryItem, ModelEntry } from '@picreation/plugin-api'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { TELA_CHECKPOINT, TelaLibrary, telaModels } from './telaLibrary.ts'

// Keep only the directory entries, not 51 GB of weights or sparse files on the test machine.
const disk = vi.hoisted(() => new Map<string, number>())
vi.mock('node:fs', () => ({
  statSync(path: string) {
    if (disk.has(path)) return { isFile: () => true, size: disk.get(path) }
  },
}))
afterEach(() => disk.clear())

const dir = join('data', 'models')
const settle = () => new Promise<void>((resolve) => setImmediate(resolve))

function setup() {
  const rows = new Map<string, DownloadInfo>()
  const progress = new Set<(d: DownloadInfo) => void>()
  const changes = new Set<() => void>()
  const announce = () => changes.forEach((listener) => listener())
  const update = (row: DownloadInfo, patch: Partial<DownloadInfo>) => {
    Object.assign(row, patch)
    progress.forEach((listener) => listener(row))
  }
  const list = () => [...rows.values()]
  const enqueue = vi.fn(async (request: DownloadRequest) => {
    const file = join(dir, request.file)
    const prev = rows.get(file)
    const row: DownloadInfo =
      prev?.state === 'paused'
        ? prev
        : {
            id: file,
            file,
            group: request.group?.id,
            name: request.name,
            owner: 'plugin',
            priority: 0,
            bytes: 0,
            size: request.size,
            state: 'queued',
          }
    rows.set(file, row)
    update(row, { state: 'running' })
    return row.id
  })
  const cancel = vi.fn((id: string) => {
    for (const row of rows.values()) if (row.group === rows.get(id)?.group) update(row, { state: 'cancelled' })
  })
  const downloads = {
    enqueue,
    list,
    cancel,
    onProgress(listener: (d: DownloadInfo) => void) {
      progress.add(listener)
      return () => progress.delete(listener)
    },
  }
  const models = {
    dir,
    list: (): ModelEntry[] => [],
    onChange(listener: () => void) {
      changes.add(listener)
      return () => changes.delete(listener)
    },
  }
  const engine: LibraryItem = { id: 'engine:cuda', name: 'Tela', kind: 'engine', state: 'available' }
  const engines = {
    state: () => ({ items: [engine], unsupported: '需要 NVIDIA 显卡' }),
    onChange: () => () => {},
    download: vi.fn(),
    cancel: vi.fn(),
    use: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
  }
  const refresh = vi.fn(async () => {})
  const log = vi.fn()
  const open = () => {
    const library = new TelaLibrary({ downloads, models, log }, engines, refresh)
    onTestFinished(() => library.dispose())
    return library
  }
  return { open, engine, engines, enqueue, list, update, cancel, refresh, announce, log }
}

const offer = (library: TelaLibrary) => library.state().items.find((item) => item.kind === 'model')

it('offers a separate, size- and checksum-pinned video recipe only for a managed Tela server', async () => {
  const { open, enqueue } = setup()
  const library = open()
  library.update(false, false)
  expect(offer(library)).toBeUndefined()
  library.update(true, false)
  const model = offer(library)!
  expect(model).toMatchObject({ state: 'available', size: 51_528_041_760, tip: expect.stringContaining('MiniMax-H3 Community License') })
  expect(model.capabilities).toContain('text-to-video')
  expect(enqueue).not.toHaveBeenCalled()
  library.download(model.id)
  library.download(model.id)
  await settle()
  const requests = enqueue.mock.calls.map(([request]) => request)
  expect(requests.map((r) => r.file).sort()).toEqual([
    'tela/diffusion_models/minimax_h3_ref2va_pruned_int8_convrot.safetensors',
    'tela/text_encoders/qwen3vl_32b_minimax_h3_int8_convrot.safetensors',
    'tela/vae/minimax_h3_audio_vae_fp32.safetensors',
    'tela/vae/minimax_h3_video_vae_int8_convrot.safetensors',
  ])
  expect(new Set(requests.map((r) => r.group!.id)).size).toBe(1)
  for (const r of requests) {
    expect(r).toMatchObject({ into: 'models', size: expect.any(Number), sha256: expect.stringMatching(/^[\da-f]{64}$/) })
    expect(r.urls).toEqual([`https://huggingface.co/Comfy-Org/MiniMax-H3/resolve/main/${r.file.slice(5)}`])
  }
  await expect(library.remove(model.id)).rejects.toThrow('模型库')
})

it('refreshes only when the last required file arrives or one goes missing and then offers only that repair', async () => {
  const { open, list, update, refresh, announce, enqueue, log } = setup()
  const library = open()
  library.update(true, false)
  const id = offer(library)!.id
  library.download(id)
  await settle()
  const files = list()
  for (const row of files) {
    expect(library.complete(TELA_CHECKPOINT)).toBe(false)
    expect(refresh).not.toHaveBeenCalled()
    disk.set(row.file, row.size!)
    update(row, { state: 'done', bytes: row.size })
    announce()
  }
  expect(library.complete(TELA_CHECKPOINT)).toBe(true)
  expect(refresh).toHaveBeenCalledTimes(1)
  const audio = join(telaModels(dir), 'vae', 'minimax_h3_audio_vae_fp32.safetensors')
  refresh.mockRejectedValueOnce(new Error('offline'))
  disk.delete(audio)
  announce()
  await settle()
  expect(refresh).toHaveBeenCalledTimes(2)
  expect(log).toHaveBeenCalledWith(expect.stringContaining('offline'), 'error')
  expect(library.complete(TELA_CHECKPOINT.replace('.safetensors', ''))).toBe(false)
  expect(library.complete('ideogram_4.6_int8_convrot.safetensors')).toBe(true)
  expect(offer(library)).toMatchObject({ state: 'available', size: 605_254_808 })
  library.download(id)
  await settle()
  expect(enqueue).toHaveBeenCalledTimes(5)
  expect(list().find((row) => row.file === audio)?.state).toBe('running')
})

it('does not replace an existing file of the wrong size when repairing the recipe', async () => {
  const { open, enqueue } = setup()
  const path = join(telaModels(dir), 'diffusion_models', TELA_CHECKPOINT)
  disk.set(path, 1)
  const library = open()
  library.update(true, false)
  library.download(offer(library)!.id)
  await settle()
  expect(offer(library)).toMatchObject({ state: 'failed', problem: expect.stringContaining(path) })
  expect(enqueue).not.toHaveBeenCalled()
})

it('recovers a paused group, keeps progress and cancellation when a server takes over, and detaches on disposal', async () => {
  const { open, list, update, engine, engines, cancel, refresh } = setup()
  const first = open()
  first.update(true, false)
  const id = offer(first)!.id
  first.download(id)
  await settle()
  first.dispose()
  for (const row of list()) update(row, { state: 'paused', bytes: row.size! / 2 })
  const library = open()
  library.update(true, false)
  expect(offer(library)).toMatchObject({ state: 'downloading', paused: true, progress: { fraction: 0.5 } })
  library.download(id)
  await settle()
  expect(list().every((row) => row.state === 'running')).toBe(true)
  library.update(false, true)
  expect(library.state().unsupported).toBeUndefined()
  expect(library.state().items.map((i) => i.id)).toEqual([id])
  expect(() => library.download(engine.id)).toThrow('外部')
  expect(() => library.download(id)).toThrow('外部')
  await expect(library.use(engine.id)).rejects.toThrow('外部')
  await expect(library.remove(engine.id)).rejects.toThrow('外部')
  library.cancel(id)
  expect(cancel).toHaveBeenCalledOnce()
  expect(library.state().items).toEqual([])
  engine.state = 'downloading'
  expect(library.state().items).toEqual([engine])
  library.cancel(engine.id)
  expect(engines.cancel).toHaveBeenCalledWith(engine.id)
  library.update(true, false)
  expect(offer(library)?.state).toBe('available')
  expect(refresh).not.toHaveBeenCalled()
})

it('delivers an early cancellation after the queue assigns an id without mistaking it for failure', async () => {
  const { open, cancel, enqueue } = setup()
  const library = open()
  library.update(true, false)
  const id = offer(library)!.id
  library.download(id)
  library.cancel(id)
  await settle()
  expect(cancel).toHaveBeenCalledOnce()
  expect(offer(library)?.state).toBe('available')
  enqueue.mockRejectedValue(new Error('queue unavailable'))
  library.download(id)
  await settle()
  expect(offer(library)).toMatchObject({ state: 'failed', problem: expect.stringContaining('下载') })
})
