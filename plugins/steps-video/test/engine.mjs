// What the video steps do with FFmpeg to what an engine gave, against the FFmpeg on PATH, with a stand-in engine that
// answers with files made by ffmpeg. Run with `pnpm --filter @picreation/plugin-steps-video test:integration`; without
// ffmpeg on PATH every test here is reported as skipped, with why.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { call, context, fixture, FFMPEG, FPS, made, runner, skip } from './harness.mjs'

/** An engine that answers every task with `file`, of `kind`. */
const answering = (kind, file) => async () => ({ outputs: [{ kind, file, mime: kind === 'video' ? 'video/mp4' : 'audio/wav' }] })

/** The mean loudness of a file's sound in dB, as volumedetect measures it; -91 dB is silence. */
function loudness(file) {
  const { stderr } = spawnSync(FFMPEG, ['-hide_banner', '-nostats', '-i', file, '-map', '0:a:0', '-af', 'volumedetect', '-f', 'null', '-'])
  const mean = /mean_volume: (-?[\d.]+|-inf) dB/.exec(String(stderr))?.[1]
  assert.ok(mean, String(stderr))
  return mean === '-inf' ? -Infinity : Number(mean)
}

// Square, at another rate and without sound, so the join has to fit its size, its rate and give it silence.
test('a continuation is joined after the input', { skip }, async () => {
  const source = fixture()
  const continuation = made('continuation.mp4', ['-f', 'lavfi', '-i', 'testsrc2=duration=2:size=160x160:rate=12', '-c:v', 'mpeg4'])
  const { ctx } = await context(answering('video', continuation))
  const { outputs } = await runner('extend').run(call(source, { prompt: '', seconds: 2 }), ctx)
  const [video] = outputs
  assert.ok(Math.abs(video.duration - 6) <= 2 / FPS, `lasts ${video.duration} s`)
  assert.deepEqual([video.width, video.height, video.fps], [320, 240, FPS])
  assert.ok(loudness(video.path) > -40, 'the input’s tone is still there')
})

for (const [step, settings, keep] of [
  ['soundtrack', { prompt: '', keep: true }, true],
  ['soundtrack', { prompt: '', keep: false }, false],
  ['isolate-speech', {}, false],
  ['restore-audio', {}, false],
]) {
  test(`${step} cuts long audio to the picture and ${keep ? 'mixes' : 'replaces'} the original`, { skip }, async () => {
    const source = fixture()
    const silent = made('long.wav', ['-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono', '-t', '6'])
    const { ctx } = await context(answering('audio', silent))
    const { outputs } = await runner(step).run(call(source, { ...settings, model: '' }), ctx)
    const [video] = outputs
    assert.ok(Math.abs(video.duration - 4) <= 2 / FPS, `lasts ${video.duration} s`)
    const level = loudness(video.path)
    if (keep) assert.ok(Math.abs(level - (loudness(source) - 6)) < 1, `the tone at ${level} dB`)
    else assert.ok(level < -80, `sound at ${level} dB`)
  })
}

for (const [name, keep, heard] of [
  ['mixes a voice-over onto the existing sound when 保留原声 is on', true, true],
  ['replaces the existing sound with the voice-over when 保留原声 is off', false, false],
]) {
  test(name, { skip }, async () => {
    const source = fixture()
    // A silent voice, so what is heard is what was kept of the video's own tone.
    const voice = made('voice.wav', ['-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '2'])
    const { ctx } = await context(answering('audio', voice))
    const { outputs } = await runner('voiceover').run(call(source, { text: '你好', keep }), ctx)
    const [video] = outputs
    assert.ok(Math.abs(video.duration - 4) <= 2 / FPS, `lasts ${video.duration} s`)
    const level = loudness(video.path)
    if (heard) assert.ok(Math.abs(level - (loudness(source) - 6)) < 1, `the tone at ${level} dB`)
    else assert.ok(level < -80, `sound at ${level} dB`)
  })
}
