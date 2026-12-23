// What the integration tests share: the FFmpeg on PATH, the plugin's steps on it, a test video, and a run's context.
// The kernel's `context.process` is stood in for by spawning the programs here, stopped on the signal.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { after, before } from 'node:test'
import { activate } from '../host/index.ts'

export const FFMPEG = spawnSync('ffmpeg', ['-version']).status === 0 ? 'ffmpeg' : null
export const skip = FFMPEG ? false : 'ffmpeg is not on PATH, so this did not run'
export const FPS = 25

let root
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'picreation-steps-video-'))
})
after(async () => {
  if (root) await rm(root, { recursive: true, force: true })
})

/** `context.process.run` as the kernel runs it: to its end, stopped on the signal, which it then rejects with. */
function run({ command, args, signal, onLine }, started) {
  if (signal?.aborted) return Promise.reject(signal.reason)
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  const tail = []
  createInterface({ input: child.stdout }).on('line', (line) => onLine?.('stdout', line))
  createInterface({ input: child.stderr }).on('line', (line) => {
    tail.push(line)
    onLine?.('stderr', line)
  })
  const stop = () => child.kill('SIGTERM')
  signal?.addEventListener('abort', stop, { once: true })
  started?.(args)
  return new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code) => {
      signal?.removeEventListener('abort', stop)
      if (signal?.aborted) reject(signal.reason)
      else resolve({ code, tail })
    })
  })
}

/** The registered runner of step `id`, with `started` hearing the arguments of each program it starts. */
export function runner(id, started) {
  const runners = new Map()
  activate({
    components: { need: async () => FFMPEG },
    process: { run: (spec) => run(spec, started) },
    editSteps: { register: (step, r) => runners.set(step, r) },
  })
  return runners.get(id)
}

/** Writes a file with ffmpeg from `args`, which name their own inputs; it gives the file's path. */
export function made(name, args) {
  const file = join(root, name)
  const done = spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...args, file])
  assert.equal(done.status, 0, String(done.stderr))
  return file
}

/**
 * A 4 s test picture with a tone, a keyframe every second, written with the encoder every FFmpeg has, with B-frames, so
 * frames are stored in another order than they are shown, as most cameras and H.264 files store them; a cut that
 * copied the streams between two keyframes of such a file came out two frames too long.
 */
export function fixture(size = '320x240') {
  // prettier-ignore
  return made(`source-${size}.mp4`, ['-f', 'lavfi', '-i', `testsrc=duration=4:size=${size}:rate=${FPS}`,
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
    '-c:v', 'mpeg4', '-bf', '2', '-force_key_frames', 'expr:gte(t,n_forced)', '-c:a', 'aac', '-shortest'])
}

export const call = (path, settings) => ({
  settings,
  input: { path, kind: 'video', width: 320, height: 240, duration: 4, fps: FPS },
  description: '',
  assets: {},
})

/** A run's context; its engine, when given, answers every task with `engine(task, request)`. */
export async function context(engine) {
  const dir = await mkdtemp(join(root, 'run-'))
  const fractions = []
  const ctx = { dir, signal: new AbortController().signal, progress: (p) => fractions.push(p.fraction), engine }
  return { dir, fractions, ctx }
}
