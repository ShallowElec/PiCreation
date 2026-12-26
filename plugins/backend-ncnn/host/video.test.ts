import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { GenerateRequest, PluginContext, RunSpec } from '@picreation/plugin-api'
import { requestFor } from '@picreation/provider-kit/testing'
import { expect, it, onTestFinished } from 'vitest'
import { generateVideo, videoChoices, videoProblem } from './video.ts'

async function clip(input: Partial<GenerateRequest>) {
  const request = await requestFor({ kind: 'video', model: 'h3', width: 832, height: 480, fps: 24, duration: 5, ...input })
  onTestFinished(() => rm(request.dir, { recursive: true, force: true }))
  return request
}

it('requires the shared H3 files and keeps the reference and keyframe sockets separate', () => {
  expect(videoChoices(new Set(['h3-ref']))).toEqual([])
  const [base, ref] = videoChoices(new Set(['h3', 'h3-ref']))
  expect(base?.creative).toEqual({ motion: { mode: 'prompt' } })
  expect(ref?.creative).toEqual({ motion: { mode: 'prompt' } })
  expect(base?.capabilities).toContain('last-frame')
  expect(base?.capabilities).not.toContain('references')
  expect(ref?.capabilities).toContain('references')
  expect(ref?.capabilities).not.toContain('image-to-video')
  expect(ref?.imageInputs?.maxReferences).toBe(9)
})

it.each([
  { prompt: '  ' },
  { task: 'video-extend' },
  { height: 720 },
  { width: 4128 },
  { duration: 346 / 24 },
  { duration: 0 },
  { fps: 30 },
  { lastFrame: 'last.png' },
  { references: ['reference.png'] },
  { model: 'h3-ref' },
  { model: 'h3-ref', references: ['sound.wav'] },
  { model: 'h3-ref', references: Array<string>(10).fill('reference.png') },
  { model: 'h3-ref', references: ['reference.png'], firstFrame: 'first.png' },
  { model: 'h3-ref', media: ['reference.webm'], references: ['reference.png'] },
])('blocks incompatible H3 settings before generation: %j', async (input) => {
  expect(videoProblem(await clip(input))).toBeTruthy()
})

it.each([
  { mode: 't2va', input: {}, duration: 5, frames: 124, images: [] },
  { mode: 'fl2va', input: { firstFrame: 'a b.jpg' }, duration: 8, frames: 192, images: ['a b.jpg'] },
  { mode: 'fl2va', input: { firstFrame: 'a.webp', lastFrame: 'b.png' }, duration: 14, frames: 345, images: ['a.webp', 'b.png'] },
  { mode: 'ref2va', input: { model: 'h3-ref', references: ['b.png', 'a.jpg'] }, duration: 2, frames: 56, images: ['b.png', 'a.jpg'] },
])('sends $mode inputs in order and rounds $duration s up to $frames frames', async ({ mode, input, duration, frames, images }) => {
  const prompt = '日落。0–1s: the boat moves to the right.'
  const request = await clip({ ...input, duration, seed: null, prompt })
  expect(videoProblem(request)).toBeUndefined()
  const command = 'h3-ncnn-vulkan'
  let args: string[] = []
  const run = async (spec: RunSpec) => {
    if (spec.command === command) args = spec.args
    else if (spec.command.includes('ffprobe')) {
      const video = { width: 832, height: 480, avg_frame_rate: '24/1' }
      spec.onLine?.('stdout', JSON.stringify({ streams: [video], format: { duration: String(frames / 24) } }))
    }
    return { code: 0, tail: [] }
  }
  const ctx = { components: { need: async () => '/bin/ffmpeg' }, process: { run } } as unknown as PluginContext
  const job = { signal: new AbortController().signal, credentials: {}, progress: () => {}, submitted: () => {} }
  const made = await generateVideo({ ctx, request, job, command, root: '/models/ncnn', seed: 123, cpu: false })
  const value = (flag: string) => args[args.indexOf(flag) + 1]
  expect(value('-t')).toBe(mode)
  expect(value('-p')).toBe(prompt)
  expect(value('-m')).toBe(join('/models/ncnn', 'h3'))
  expect(value('-s')).toBe('832,480')
  expect(value('-f')).toBe(String(frames))
  expect(value('-r')).toBe('123')
  expect(args.filter((_, i) => args[i - 1] === '-i')).toEqual(images)
  expect(made.seed).toBe(123)
  expect(made.outputs[0]).toMatchObject({ kind: 'video', file: value('-o'), mime: 'video/webm', fps: 24, duration: frames / 24 })
})
