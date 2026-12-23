// Throwaway: a trim of a video larger than Apple's encoder may take, on this FFmpeg.
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { call, context, made, runner } from './harness.mjs'

test('a trim of 10240x5760', { timeout: 420_000 }, async () => {
  const source = made('large.mkv', ['-f', 'lavfi', '-i', 'testsrc2=duration=0.6:size=10240x5760:rate=25', '-c:v', 'ffv1', '-level', '3', '-slices', '16', '-pix_fmt', 'yuv420p'])
  const { ctx } = await context()
  const tried = []
  const began = Date.now()
  const steps = runner('trim', (args) => args.includes('-c:v') && tried.push(args[args.indexOf('-c:v') + 1]))
  const { outputs } = await steps.run(call(source, { range: { start: 0, end: 0.4 } }), ctx)
  const out = spawnSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v', '-show_entries', 'stream=codec_name,width,height,nb_read_frames', '-of', 'csv=p=0', outputs[0].path])
  console.log(`tried ${tried.join(', then ')}: ${String(out.stdout).trim()} after ${Date.now() - began} ms`)
})
