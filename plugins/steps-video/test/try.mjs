// Throwaway: what codec the steps' files hold on this FFmpeg, and whether their length and frame count are right.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { call, context, fixture, FPS, made, runner } from './harness.mjs'

const told = (file) => {
  const out = spawnSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v', '-show_entries', 'stream=codec_name,profile,pix_fmt,width,height,nb_read_frames,duration,bit_rate:stream_tags=encoder', '-of', 'json', file])
  return JSON.parse(String(out.stdout)).streams[0]
}

for (const size of ['320x240', '853x480', '1280x720', '720x1280', '3840x2160'])
  test(`a trim of ${size} is H.264 of the right length`, async () => {
    const { ctx } = await context()
    const began = Date.now()
    const { outputs } = await runner('trim').run(call(fixture(size), { range: { start: 0.52, end: 2.32 } }), ctx)
    const video = told(outputs[0].path)
    console.log(size, `${Date.now() - began} ms`, JSON.stringify(video))
    assert.equal(video.codec_name, 'h264')
    assert.equal(video.pix_fmt, 'yuv420p')
    assert.equal(Number(video.nb_read_frames), Math.round(1.8 * FPS))
  })

test('an extended video is H.264', async () => {
  const more = made('more.mp4', ['-f', 'lavfi', '-i', 'testsrc2=duration=2:size=160x160:rate=12', '-c:v', 'mpeg4'])
  const { ctx } = await context(async () => ({ outputs: [{ kind: 'video', file: more, mime: 'video/mp4' }] }))
  const { outputs } = await runner('extend').run(call(fixture(), { prompt: '', seconds: 2 }), ctx)
  const video = told(outputs[0].path)
  console.log('extended', JSON.stringify(video))
  assert.equal(video.codec_name, 'h264')
  assert.equal(Number(video.nb_read_frames), 6 * FPS)
})
