import { join } from 'node:path'
import type { DownloadInfo, DownloadRequest, ModelEntry, PluginContext } from '@picreation/plugin-api'
import { expect, it, vi } from 'vitest'
import { MODELS } from './models.ts'
import { Offers } from './offers.ts'

const DIR = '/data/models'
const [sam] = MODELS
const SIZE = 184_115_050

/** The plugin's library over a model library holding `entries` and a queue that keeps what it is asked. */
function library(entries: Partial<ModelEntry>[] = []) {
  const asked: DownloadRequest[] = []
  const queue: DownloadInfo[] = []
  const cancel = vi.fn()
  const downloads = {
    enqueue: (request: DownloadRequest) => {
      asked.push(request)
      const id = `d${asked.length}`
      queue.push({ id, name: request.name, owner: 'onnx', file: join(DIR, request.file), state: 'running', priority: 0, bytes: 0 })
      return Promise.resolve(id)
    },
    list: () => queue,
    onProgress: () => () => {},
    cancel,
  }
  const models = { dir: DIR, list: () => entries, onChange: () => () => {} }
  const offers = new Offers({ downloads, models, log: () => {} } as unknown as PluginContext)
  const item = () => offers.state().items.find((i) => i.id === sam!.id)
  const refuse = (error: Error) => void (downloads.enqueue = () => Promise.reject(error))
  return { offers, item, asked, queue, cancel, refuse }
}

it('offers a model with the size of all its files, its licence and what it can do', () => {
  expect(library().item()).toEqual({
    id: 'sam2.1-small-onnx',
    kind: 'model',
    name: 'SAM 2.1 Small',
    note: '选择对象',
    size: SIZE,
    licence: { name: 'Apache-2.0', commercial: true },
    capabilities: ['segment'],
    state: 'available',
  })
})

it('downloads a model as one: all its files into a folder of its own, pinned to a commit and checked', () => {
  const { offers, asked } = library()
  offers.download(sam!.id)
  expect(asked).toHaveLength(4)
  for (const [i, request] of asked.entries()) {
    const file = sam!.files[i]!
    expect(request).toMatchObject({
      urls: [`https://huggingface.co/onnx-community/sam2.1-hiera-small-ONNX/resolve/${sam!.revision}/${file.path}`],
      file: `onnx-community--sam2.1-hiera-small-ONNX/${file.name}`,
      into: 'models',
      group: { id: sam!.id, name: 'SAM 2.1 Small' },
      size: file.size,
      sha256: file.sha256,
    })
  }
})

it('downloads only the pinned studio graphs and the tracker’s learned host embeddings, not a face detection pack', () => {
  const { offers, asked } = library()
  offers.download('edgetam-video-onnx')
  const tracking = asked.splice(0)
  expect(tracking.map((f) => f.name).sort()).toEqual([
    'edgetam_constants.json',
    'mask_decoder.onnx',
    'memory_attention.onnx',
    'memory_encoder.onnx',
    'vision_encoder.onnx',
  ])
  offers.download('liveportrait-onnx')
  expect(asked.map((f) => f.name).sort()).toEqual([
    'appearance_feature_extractor.onnx',
    'landmark.onnx',
    'motion_extractor.onnx',
    'stitching.onnx',
    'stitching_eye.onnx',
    'stitching_lip.onnx',
    'warping_spade.onnx',
  ])
  for (const file of [...tracking, ...asked]) {
    expect(file.urls[0]).toMatch(/^https:\/\/(huggingface\.co|raw\.githubusercontent\.com)\/.*\/[a-f0-9]{40}\//)
    expect(file.sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(file.into).toBe('models')
  }
})

it('says how far the download of all its files is, and calls it off as one', () => {
  const { offers, item, queue, cancel } = library()
  offers.download(sam!.id)
  queue[0] = { ...queue[0]!, state: 'done', bytes: sam!.files[0]!.size }
  queue[1] = { ...queue[1]!, bytes: 100_000_000 }
  expect(item()).toMatchObject({ state: 'downloading', progress: { fraction: (sam!.files[0]!.size + 100_000_000) / SIZE } })
  offers.cancel(sam!.id)
  expect(cancel.mock.calls).toEqual([['d2']])
})

it('says that a download is paused only while none of its files comes in, and still how far it is', () => {
  const { offers, item, queue } = library()
  offers.download(sam!.id)
  const pause = (from: number) => {
    for (const [i, d] of queue.entries()) if (i >= from) queue[i] = { ...d, state: 'paused', bytes: 1_000_000 }
    return item()
  }
  expect(pause(1)).not.toHaveProperty('paused')
  expect(pause(0)).toMatchObject({ state: 'downloading', paused: true, progress: { fraction: 4_000_000 / SIZE } })
})

it('measures the model across running files, keeping only saved progress after they stop', () => {
  const { offers, item, queue } = library()
  offers.download(sam!.id)
  for (const d of queue) Object.assign(d, { bytes: 100, bytesPerSecond: 10 })
  expect(item()?.progress).toEqual({ fraction: 400 / SIZE, bytesPerSecond: 40, etaSeconds: (SIZE - 400) / 40 })
  for (const d of queue) d.state = 'paused'
  expect(item()?.progress).toEqual({ fraction: 400 / SIZE })
  for (const d of queue) Object.assign(d, { state: 'failed', problem: '连接中断' })
  expect(item()?.state).toBe('failed')
  expect(item()?.progress).toEqual({ fraction: 400 / SIZE })
})

it('says why a download failed, and asks again for the same files, by which the queue knows what went wrong with each', () => {
  const { offers, item, queue, asked } = library()
  offers.download(sam!.id)
  const why = { problem: '磁盘空间不足', detail: 'ENOSPC: no space left on device' }
  for (const [i, d] of queue.entries()) queue[i] = { ...d, state: 'failed', ...why }
  expect(item()).toMatchObject({ state: 'failed', ...why })
  offers.download(sam!.id)
  expect(asked.slice(4)).toEqual(asked.slice(0, 4))
})

it('says why the queue refused a download, with what the system said of it', async () => {
  const { offers, item, refuse } = library()
  refuse(Object.assign(new Error('磁盘空间不足'), { said: 'ENOSPC: no space left on device' }))
  offers.download(sam!.id)
  await vi.waitFor(() =>
    expect(item()).toMatchObject({ state: 'failed', problem: '磁盘空间不足', detail: 'ENOSPC: no space left on device' }),
  )
})

it('lists a model as installed once the model library knows its folder, wherever that is', () => {
  expect(library([{ architecture: sam!.id, path: '/elsewhere/sam' }]).item()).toMatchObject({ state: 'installed' })
})
