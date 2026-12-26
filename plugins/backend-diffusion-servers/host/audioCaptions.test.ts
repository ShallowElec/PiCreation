import { execFile } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { PluginContext, ProcessService, RunSpec } from '@picreation/plugin-api'
import { decodePng, requestFor } from '@picreation/provider-kit/testing'
import { expect, it, onTestFinished } from 'vitest'
import { captionProblem, captionVideo } from './audioCaptions.ts'
import type { AudioRun } from './audioTypes.ts'

const base = process.env['PICREATION_MEDIA_FIXTURES']

async function execution(run: ProcessService['run'], signal: AbortSignal) {
  const r = await requestFor({ kind: 'video', model: 'cohere-transcribe', task: 'video-caption', prompt: '' })
  onTestFinished(() => rm(r.dir, { recursive: true, force: true }))
  const input = join(r.dir, 'source.mp4')
  const dir = await mkdtemp(join(r.dir, "video, 'test' [1]-"))
  const e: AudioRun<'cohere-transcribe'> = {
    ctx: { process: { run }, components: { need: async () => 'ffmpeg' } } as unknown as PluginContext,
    job: { signal, credentials: {}, progress: () => {}, submitted: () => {} },
    request: { ...r, dir, media: [input], params: { language: 'auto' } },
    command: join(base ?? r.dir, 'cli', 'audiocpp_cli'),
    model: join(base ?? r.dir, 'cohere-transcribe-2.0-nano-q8_0.gguf'),
    id: 'cohere-transcribe',
    device: 'cpu',
  }
  return { e, input, plan: r }
}

it('allows a fileless video step plan but only runs on one clip with a supported language', async ({ signal }) => {
  const { e, plan } = await execution(async () => ({ code: 1, tail: [] }), signal)
  expect(captionProblem(plan)).toBeUndefined()
  await expect(captionVideo({ ...e, request: plan })).rejects.toThrow('一个')
  expect(captionProblem({ ...plan, kind: 'audio' })).toContain('视频')
  expect(captionProblem({ ...plan, task: 'video-upscale' })).toContain('字幕')
  expect(captionProblem({ ...e.request, media: ['a', 'b'] })).toContain('一个')
  expect(captionProblem({ ...plan, media: ['a'] })).toContain('语言')
  expect(captionProblem({ ...e.request, params: { language: 'fr' } })).toContain('语言')
  expect(captionProblem({ ...e.request, params: { language: 'en' } })).toBeUndefined()
})

function capabilities({ args, onLine }: RunSpec) {
  if (args.includes('-filters')) onLine?.('stdout', ' ... subtitles V->V Render text subtitles')
  if (args.includes('-encoders')) onLine?.('stdout', ' V....D libvpx-vp9 libvpx VP9')
  if (args.includes('stream=codec_name')) onLine?.('stdout', 'aac')
}

it('groups Chinese pieces and English words by the source clock without interpreting transcript markup or file names', async ({
  signal,
}) => {
  const calls: RunSpec[] = []
  let captions = ''
  const { e } = await execution(async (spec) => {
    calls.push(spec)
    capabilities(spec)
    const { args, cwd, onLine } = spec
    if (args.includes('--words-out')) {
      const words = [
        { start_sample: 4000, end_sample: 8000, word: '你好' },
        { start_sample: 8000, end_sample: 20000, word: '世界' },
        { start_sample: 40000, end_sample: 47000, word: 'Hello' },
        { start_sample: 47000, end_sample: 52000, word: 'world.' },
        { start_sample: 64000, end_sample: 75000, word: '<i>private\n\n{\\an8}\\N -->' },
      ]
      await writeFile(args[args.indexOf('--words-out') + 1]!, JSON.stringify(words))
    }
    if (args.includes('-vf')) captions = await readFile(join(cwd!, 'captions.srt'), 'utf8')
    if (args.includes('json')) {
      const video = { width: 640, height: 360, avg_frame_rate: '24000/1001', duration: '6.5' }
      onLine?.('stdout', JSON.stringify({ streams: [video] }))
    } else if (args.includes('-vf') || args.includes('-frames:v')) await writeFile(args.at(-1)!, '')
    return { code: 0, tail: [] }
  }, signal)
  const [video] = (await captionVideo(e)).outputs
  expect(video).toMatchObject({ width: 640, height: 360, duration: 6.5, fps: 24000 / 1001 })
  expect(captions).toContain('00:00:00,250 --> 00:00:01,250\n你好世界')
  expect(captions).toContain('00:00:02,500 --> 00:00:03,250\nHello world.')
  expect(captions).not.toMatch(/<i>|\{\\an8\}|\\N/)
  expect(captions.match(/-->/g)).toHaveLength(3)
  expect(captions.trim().split('\n\n')).toHaveLength(3)
  expect(calls.every((call) => call.signal === signal && call.log?.skip === true)).toBe(true)
  expect(calls.find((call) => call.command === e.command)?.args).not.toContain('--language')
  const burn = calls.find((call) => call.args.includes('-vf'))!.args
  expect(burn).toContain('libvpx-vp9')
  expect(burn[burn.indexOf('-c:a') + 1]).toBe('copy')
  expect(burn[burn.indexOf('-vf') + 1]).not.toMatch(/private|test/)
})

it.each(['silence', 'invalid', 'cancel'])('discards private intermediate files after %s during ASR', async (outcome) => {
  const controller = new AbortController()
  const { e } = await execution(async (spec) => {
    capabilities(spec)
    const { args, onLine } = spec
    if (args.includes('--words-out')) {
      onLine?.('stdout', 'text_output=private')
      if (outcome === 'invalid') await writeFile(args[args.indexOf('--words-out') + 1]!, '[private')
      if (outcome === 'cancel') controller.abort(new Error('cancelled'))
    } else if (args.includes('pcm_s16le')) await writeFile(args.at(-1)!, 'private')
    return { code: 0, tail: [] }
  }, controller.signal)
  e.request.params = { language: 'zh' }
  const message = outcome === 'cancel' ? 'cancelled' : outcome === 'invalid' ? '时间戳无效' : '没有识别到'
  await expect(captionVideo(e)).rejects.toThrow(message)
  expect(await readdir(e.request.dir)).toEqual([])
})

it('explains a missing subtitles filter before running recognition', async ({ signal }) => {
  const { e } = await execution(async () => ({ code: 0, tail: [] }), signal)
  await expect(captionVideo(e)).rejects.toThrow('libass')
})

it.skipIf(!base)(
  'burns local CPU speech recognition into the picture and retains the soundtrack',
  { timeout: 60000 },
  async ({ signal }) => {
    const exec = promisify(execFile)
    const { e, input } = await execution(async ({ command, args, cwd, onLine }) => {
      const { stdout, stderr } = await exec(command, args, { cwd, signal })
      for (const line of stdout.split('\n')) onLine?.('stdout', line)
      for (const line of stderr.split('\n')) onLine?.('stderr', line)
      return { code: 0, tail: [] }
    }, signal)
    const speech = join(dirname(input), 'speech.wav')
    const model = join(base!, 'kokoro-82m-q8_0.gguf')
    // prettier-ignore
    const tts = [
    '--task', 'tts', '--family', 'kokoro_tts', '--model', model, '--backend', 'cpu', '--language', 'zh',
    '--voice-id', 'zf_xiaobei', '--seed', '42', '--text', '你好，欢迎来到我的工作室。', '--out', speech,
  ]
    await exec(e.command, tts, { cwd: dirname(e.command), signal })
    const black = ['-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=24000/1001:d=3', '-i', speech, '-shortest']
    await exec('ffmpeg', ['-v', 'error', ...black, '-c:v', 'mpeg4', '-c:a', 'aac', input], { signal })
    const original = await readFile(input)
    e.request.params = { language: 'zh' }
    const [video] = (await captionVideo(e)).outputs
    if (video?.kind !== 'video' || !video.poster) throw new Error('Missing captioned video or poster')
    expect(video).toMatchObject({ mime: 'video/mp4', width: 320, height: 180 })
    expect(video.fps).toBeCloseTo(24000 / 1001, 4)
    expect(decodePng(await readFile(video.poster))).toMatchObject({ width: 320, height: 180 })
    const sound = ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=duration', '-of', 'csv=p=0', video.file]
    expect(Number((await exec('ffprobe', sound, { signal })).stdout)).toBeGreaterThan(0)
    const frames = ['-v', 'error', '-i', video.file, '-an', '-vf', 'scale=128:-2', '-pix_fmt', 'gray', '-f', 'rawvideo', '-']
    const { stdout } = await exec('ffmpeg', frames, { signal, encoding: 'buffer' })
    expect(stdout.some((pixel) => pixel > 64)).toBe(true)
    expect(await readFile(input)).toEqual(original)
    expect((await readdir(e.request.dir)).sort()).toEqual([basename(video.file), basename(video.poster)].sort())
  },
)
