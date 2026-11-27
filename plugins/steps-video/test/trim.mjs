// 剪切 against the FFmpeg on PATH: `pnpm --filter @picreation/plugin-steps-video test:integration`. It is not in the
// unit tests, which run without programs of the machine; without ffmpeg on PATH every test here is reported as skipped,
// with why.
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { call, context, fixture, FPS, runner, skip } from './harness.mjs'

for (const [name, range] of [
  ['cut between frames', { start: 0.52, end: 2.3 }],
  ['cut on keyframes', { start: 1, end: 3 }],
  ['cut from a keyframe to the end', { start: 1, end: 4 }],
]) {
  test(`a trimmed video has the chosen length: ${name}`, { skip }, async () => {
    const source = fixture()
    const { ctx, fractions } = await context()
    const { outputs } = await runner('trim').run(call(source, { range }), ctx)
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
  const source = fixture('853x480')
  const { ctx } = await context()
  const { outputs } = await runner('trim').run(call(source, { range: { start: 1, end: 2 } }), ctx)
  assert.deepEqual([outputs[0].width, outputs[0].height], [852, 480])
})

// The run's folder, with whatever ffmpeg wrote before it stopped, is the kernel's to delete after every run.
test('a cancelled trim stops ffmpeg and goes no further', { skip }, async () => {
  const source = fixture()
  const { dir, ctx } = await context()
  const cancel = new AbortController()
  // Called off as soon as the encoding starts, while ffmpeg runs.
  const trim = runner('trim', (args) => args.includes('-progress') && cancel.abort(new Error('已取消')))
  await assert.rejects(trim.run(call(source, { range: { start: 0.52, end: 2.3 } }), { ...ctx, signal: cancel.signal }), /已取消/)
  assert.ok(!(await readdir(dir)).includes('poster.png'))
})
