/**
 * The stand-in's video and sound tasks, so the video edit steps have an engine without a GPU. Each answers the same
 * every time, and reads only videos the stand-in made itself (mp4.ts has no other decoder): `video-interpolate` makes
 * `multiplier` frames of each, the new ones blends of the two around them, at `multiplier` times the rate;
 * `video-upscale` repeats each pixel `factor` times across and down; `video-extend` gives only the continuation, as
 * some engines do, `duration` seconds on from the last frame; `video-to-audio` gives a tone as long as the video, and
 * `text-to-speech` a short tone for each character of the prompt.
 */
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Capability, GenerateRequest, Made } from '@picreation/plugin-api'
import { decodeMp4, encodeMp4, type Decoded } from './mp4.ts'

/** Samples a second of the sound it makes. */
const RATE = 16_000
/** How long each character of a text is spoken for, in seconds. */
const PER_CHARACTER = 0.15

/**
 * `count` frames from `first` to `last` (RGBA, `width`×`height`), with a band of light sweeping across, so a video
 * visibly moves and can be scrubbed.
 */
export function sweep(first: Uint8Array, last: Uint8Array, width: number, height: number, count: number): Uint8Array[] {
  return Array.from({ length: count }, (_, f) => {
    const t = f / (count - 1)
    const out = new Uint8Array(first.length)
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const light = 70 * Math.exp(-((x / width - t) ** 2) / 0.004)
        const i = (y * width + x) * 4
        for (let c = 0; c < 3; c++) out[i + c] = Math.min(255, (first[i + c] ?? 0) * (1 - t) + (last[i + c] ?? 0) * t + light)
        out[i + 3] = 255
      }
    return out
  })
}

/** `a` and `b` mixed, `t` of the way to `b`. */
const blend = (a: Uint8Array, b: Uint8Array, t: number) => a.map((v, i) => Math.round(v * (1 - t) + (b[i] ?? 0) * t))

/** Each pixel `factor` times across and down. */
function enlarged(rgba: Uint8Array, width: number, height: number, factor: number): Uint8Array {
  const out = new Uint8Array(rgba.length * factor * factor)
  for (let y = 0; y < height * factor; y++)
    for (let x = 0; x < width * factor; x++) {
      const i = (Math.floor(y / factor) * width + Math.floor(x / factor)) * 4
      out.set(rgba.subarray(i, i + 4), (y * width * factor + x) * 4)
    }
  return out
}

/** The video the task changes: the first of the request's media. */
async function source(r: GenerateRequest): Promise<Decoded> {
  const file = r.media?.[0]
  if (!file) throw new Error('演示后端没有收到要处理的视频')
  return decodeMp4(await readFile(file))
}

const numberParam = (r: GenerateRequest, key: string) => {
  const value = r.params?.[key]
  if (typeof value !== 'number' || value < 1) throw new Error(`演示后端需要参数 ${key}`)
  return value
}

/** The video a task made, written into the request's folder. */
async function video(r: GenerateRequest, v: Decoded): Promise<Made> {
  const file = join(r.dir, 'video.mp4')
  await writeFile(file, encodeMp4(v.frames, v.width, v.height, v.fps))
  const { width, height, fps } = v
  return { outputs: [{ kind: 'video', file, mime: 'video/mp4', width, height, duration: v.frames.length / fps, fps }] }
}

/** A mono 16-bit WAV of `samples`, each -1–1. */
function encodeWav(samples: Float32Array): Uint8Array {
  const out = Buffer.alloc(44 + samples.length * 2)
  out.write('RIFF', 0, 'latin1')
  out.writeUInt32LE(36 + samples.length * 2, 4)
  out.write('WAVEfmt ', 8, 'latin1')
  // A PCM format chunk: 16 bytes, format 1, one channel, its rate, bytes a second, bytes a frame, bits a sample.
  out.writeUInt32LE(16, 16)
  out.writeUInt16LE(1, 20)
  out.writeUInt16LE(1, 22)
  out.writeUInt32LE(RATE, 24)
  out.writeUInt32LE(RATE * 2, 28)
  out.writeUInt16LE(2, 32)
  out.writeUInt16LE(16, 34)
  out.write('data', 36, 'latin1')
  out.writeUInt32LE(samples.length * 2, 40)
  samples.forEach((s, i) => out.writeInt16LE(Math.round(Math.max(-1, Math.min(1, s)) * 32767), 44 + i * 2))
  return out
}

/** Tones of `hertz` for `seconds` each, one after another, at a quarter of full scale. */
function tones(parts: { hertz: number; seconds: number }[]): Float32Array {
  const samples = parts.flatMap(({ hertz, seconds }) =>
    Array.from({ length: Math.round(seconds * RATE) }, (_, i) => 0.25 * Math.sin((2 * Math.PI * hertz * i) / RATE)),
  )
  return Float32Array.from(samples)
}

async function sound(r: GenerateRequest, samples: Float32Array): Promise<Made> {
  const file = join(r.dir, 'sound.wav')
  await writeFile(file, encodeWav(samples))
  return { outputs: [{ kind: 'audio', file, mime: 'audio/wav', duration: samples.length / RATE }] }
}

/** How the stand-in answers each of its video and sound tasks. */
const RUNS: Record<string, (r: GenerateRequest) => Promise<Made>> = {
  'video-interpolate': async (r) => {
    const v = await source(r)
    const m = numberParam(r, 'multiplier')
    const frames = Array.from({ length: v.frames.length * m }, (_, k) => {
      const [i, t] = [Math.floor(k / m), (k % m) / m]
      const a = v.frames[i] ?? new Uint8Array()
      return blend(a, v.frames[Math.min(v.frames.length - 1, i + 1)] ?? a, t)
    })
    return video(r, { ...v, fps: v.fps * m, frames })
  },
  'video-upscale': async (r) => {
    const v = await source(r)
    const f = numberParam(r, 'factor')
    const frames = v.frames.map((x) => enlarged(x, v.width, v.height, f))
    return video(r, { width: v.width * f, height: v.height * f, fps: v.fps, frames })
  },
  'video-extend': async (r) => {
    const v = await source(r)
    const last = v.frames.at(-1) ?? new Uint8Array(v.width * v.height * 4)
    const count = Math.max(2, Math.round((r.duration ?? 2) * v.fps))
    return video(r, { ...v, frames: sweep(last, last, v.width, v.height, count) })
  },
  'video-to-audio': (r) => sound(r, tones([{ hertz: 440, seconds: r.duration ?? 2 }])),
  'text-to-speech': (r) => {
    if (!r.prompt.trim()) throw new Error('演示后端没有收到要朗读的文字')
    // A pitch for each character, from its code, so a text always sounds the same.
    return sound(r, tones([...r.prompt].map((c) => ({ hertz: 220 + ((c.codePointAt(0) ?? 0) % 8) * 40, seconds: PER_CHARACTER }))))
  },
}

export const VIDEO_TASKS: Capability[] = Object.keys(RUNS)

/** Runs task `r.task`, one of VIDEO_TASKS. */
export async function runVideoTask(r: GenerateRequest): Promise<Made> {
  const run = r.task === undefined ? undefined : RUNS[r.task]
  if (!run) throw new Error(`演示后端不会「${r.task}」`)
  return run(r)
}
