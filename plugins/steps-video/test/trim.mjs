// 剪切 against the FFmpeg on PATH: `pnpm --filter @picreation/plugin-steps-video test:integration`. It is not in the
// unit tests, which run without programs of the machine; without ffmpeg on PATH every test here is reported as skipped,
// with why. The kernel's `context.process` is stood in for by spawning the programs here, stopped on the signal.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { after, before, test } from 'node:test'
import { activate } from '../host/index.ts'

const FFMPEG = spawnSync('ffmpeg', ['-version']).status === 0 ? 'ffmpeg' : null
const skip = FFMPEG ? false : 'ffmpeg is not on PATH, so this did not run'
const FPS = 25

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
  createInterface({ input: child.stderr }).on('line', (line) => tail.push(line))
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

/** The registered runner, with `started` hearing the arguments of each program it starts. */
function runner(started) {
  let registered
  activate({
    components: { need: async () => FFMPEG },
    process: { run: (spec) => run(spec, started) },
    editSteps: { register: (_, r) => (registered = r) },
  })
  return registered
}

/**
 * A 4 s test picture with a tone, a keyframe every second, written with the encoder every FFmpeg has, with B-frames, so
 * frames are stored in another order than they are shown, as most cameras and H.264 files store them; a cut that
 * copied the streams between two keyframes of such a file came out two frames too long.
 */
async function fixture(size = '320x240') {
  const file = join(root, `source-${size}.mp4`)
  // prettier-ignore
  const made = spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc=duration=4:size=${size}:rate=${FPS}`, '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
    '-c:v', 'mpeg4', '-bf', '2', '-force_key_frames', 'expr:gte(t,n_forced)', '-c:a', 'aac', '-shortest', file])
  assert.equal(made.status, 0, String(made.stderr))
  return file
}

const call = (path, range) => ({
  settings: { range },
  input: { path, kind: 'video', width: 320, height: 240, duration: 4, fps: FPS },
  description: '',
  assets: {},
})

async function context() {
  const dir = await mkdtemp(join(root, 'run-'))
  const fractions = []
  return { dir, fractions, ctx: { dir, signal: new AbortController().signal, progress: (p) => fractions.push(p.fraction) } }
}

for (const [name, range] of [
  ['cut between frames', { start: 0.52, end: 2.3 }],
  ['cut on keyframes', { start: 1, end: 3 }],
  ['cut from a keyframe to the end', { start: 1, end: 4 }],
]) {
  test(`a trimmed video has the chosen length: ${name}`, { skip }, async () => {
    const source = await fixture()
    const { ctx, fractions } = await context()
    const { outputs } = await runner().run(call(source, range), ctx)
    assert.equal(outputs.length, 1)
    const [video] = outputs
    assert.ok(Math.abs(video.duration - (range.end - range.start)) <= 1 / FPS, `lasts ${video.duration} s`)
    assert.deepEqual([video.kind, video.width, video.height, video.fps], ['video', 320, 240, FPS])
    // The poster is a PNG of the video's size: its IHDR chunk holds width and height.
    const png = await readFile(video.poster)
    assert.deepEqual([png.toString('latin1', 1, 4), png.readUInt32BE(16), png.readUInt32BE(20)], ['PNG', 320, 240])
    assert.equal(fractions.at(-1), 1)
  })
}

// libx264, which most system FFmpegs have, refuses an odd width in yuv420p; 853×480 is the usual 16:9 480p.
test('a video of an odd width is trimmed to the even width below it', { skip }, async () => {
  const source = await fixture('853x480')
  const { ctx } = await context()
  const { outputs } = await runner().run(call(source, { start: 1, end: 2 }), ctx)
  assert.deepEqual([outputs[0].width, outputs[0].height], [852, 480])
})

// The run's folder, with whatever ffmpeg wrote before it stopped, is the kernel's to delete after every run.
test('a cancelled trim stops ffmpeg and goes no further', { skip }, async () => {
  const source = await fixture()
  const { dir, ctx } = await context()
  const cancel = new AbortController()
  // Called off as soon as the encoding starts, while ffmpeg runs.
  const trim = runner((args) => args.includes('-progress') && cancel.abort(new Error('已取消')))
  await assert.rejects(trim.run(call(source, { start: 0.52, end: 2.3 }), { ...ctx, signal: cancel.signal }), /已取消/)
  assert.ok(!(await readdir(dir)).includes('poster.png'))
})
