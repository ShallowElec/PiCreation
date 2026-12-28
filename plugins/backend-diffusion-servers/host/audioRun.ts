import { randomInt } from 'node:crypto'
import { mkdtemp, readdir, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { CancelSignal, GenerateRequest, Made, ModelField, RunError } from '@picreation/plugin-api'
import type { AudioCheck, AudioId, AudioRun, StudioAudio } from './audioTypes.ts'
import { AUDIO_VERSION } from './release.ts'
import { wavDuration } from './wav.ts'

const tasks = {
  kokoro: { task: 'text-to-speech', mode: 'tts', family: 'kokoro_tts' },
  'qwen3-tts': { task: 'text-to-speech', mode: 'tts', family: 'qwen3_tts' },
  controlfoley: { task: 'video-to-audio', mode: 'gen', family: 'controlfoley' },
  'dbs-tiger': { task: 'isolate-speech', mode: 'sep', family: 'dbs' },
  overtone: { task: 'restore-audio', mode: 's2s', family: 'overtone' },
}

// The preset voices in v0.9.9's model_specs. Neither model is given reference audio.
const kokoro = new Set(
  `af_alloy af_aoede af_bella af_heart af_jessica af_kore af_nicole af_nova af_river af_sarah af_sky
   am_adam am_echo am_eric am_fenrir am_liam am_michael am_onyx am_puck am_santa
   bf_alice bf_emma bf_isabella bf_lily bm_daniel bm_fable bm_george bm_lewis
   ef_dora em_alex em_santa ff_siwis hf_alpha hf_beta hm_omega hm_psi if_sara im_nicola
   jf_alpha jf_gongitsune jf_nezumi jf_tebukuro jm_kumo pf_dora pm_alex pm_santa
   zf_xiaobei zf_xiaoni zf_xiaoxiao zf_xiaoyi zm_yunjian zm_yunxi zm_yunxia zm_yunyang`.split(/\s+/),
)
const qwen = new Set(['aiden', 'dylan', 'eric', 'ono_anna', 'ryan', 'serena', 'sohee', 'uncle_fu', 'vivian'])
export const voices = { kokoro, 'qwen3-tts': qwen }

export function voiceField(presets: ReadonlySet<string>): ModelField {
  const options = [{ value: 'auto', title: '自动' }]
  for (const value of presets) {
    if (value !== 'auto') options.push({ value, title: value })
  }
  return { id: 'voice', title: '音色', field: { type: 'choice', title: '音色', default: 'auto', options } }
}

const needMedia = (id: AudioId) => (id === 'controlfoley' ? '生成音效需要一个视频' : '请选择一个音频或带原声的视频')
const tooShort = 'ControlFoley 至少需要 0.64 秒的视频画面'

export function audioProblem(id: AudioId, r: GenerateRequest): string | undefined {
  if ((r.kind !== 'video' && r.kind !== 'audio') || r.task !== tasks[id].task) return '当前音频模型不支持这项操作，请更换模型'
  if (r.prompt?.includes('\0') || r.prompt?.length > 8192) return '音频提示词或配音文字不能含空字符，每段最多 8192 个字符'
  if (r.seed !== null && (!Number.isInteger(r.seed) || r.seed < 0 || r.seed >= 2 ** 32)) return '请将种子设为 0 到 4294967295 之间的整数'
  // A video step's plan has no files, prompt or voice yet.
  if (id === 'kokoro' || id === 'qwen3-tts') {
    if (r.media?.length) return '配音只接收文字和预设音色，不支持参考音频'
    const voice = r.params?.voice
    if (voice !== undefined && voice !== 'auto' && (typeof voice !== 'string' || !voices[id].has(voice.toLowerCase())))
      return '当前配音模型没有这个预设音色，请选择自动或更换音色'
  } else {
    if (r.media && (r.media.length !== 1 || !r.media[0]?.trim() || r.media[0].includes('\0'))) return needMedia(id)
    if (id === 'controlfoley' && r.duration !== undefined && (!Number.isFinite(r.duration) || r.duration < 0.64)) return tooShort
  }
}

export function failure(code: string, message: string): RunError {
  return Object.assign(new Error(message), { code })
}

const routes = {
  'sam-audio': { task: 's2s', family: 'sam_audio', name: '声音选区' },
  align: { task: 'align', family: 'qwen3_forced_aligner', name: '台词对齐' },
  voice: { task: 'vdes', family: 'qwen3_tts', name: '声音设计' },
}

export function studioCommand(e: AudioCheck) {
  const { task, family } = routes[e.id]
  return ['--task', task, '--family', family, '--mode', 'offline', '--model', e.model, '--backend', e.device]
}

export const upgrade = (id: StudioAudio) => `${routes[id].name}需要 audio.cpp ${AUDIO_VERSION}，请在「引擎与平台」更新并选用该版本`

/** Only small, local status documents are read. Neither subprocess output nor parser diagnostics can escape. */
export async function probe<T>(e: AudioCheck, command: string, args: string[], reason: string, signal?: CancelSignal): Promise<T> {
  if (signal?.aborted) throw signal.reason
  const audio = command === e.command
  const lines: string[] = []
  const { code } = await e.ctx.process
    .run({
      name: audio ? 'audio.cpp' : 'ffprobe',
      command,
      args,
      ...(audio && { cwd: dirname(e.command) }),
      ...(signal && { signal }),
      timeoutMs: 20_000,
      log: { skip: true },
      onLine(stream, line) {
        if (stream === 'stdout') lines.push(line)
      },
    })
    .catch(() => ({ code: null }))
  if (signal?.aborted) throw signal.reason
  if (code === 0) {
    try {
      return JSON.parse(lines.join('\n')) as T
    } catch {
      // An old executable may have ignored --json.
    }
  }
  throw failure(audio ? 'missing_runtime' : 'invalid_input', reason)
}

export async function studioDevice(e: AudioCheck, signal?: CancelSignal) {
  const { task, family } = routes[e.id]
  const loaders = await probe<{ loaders?: Record<string, { tasks?: Record<string, string[]> }> }>(
    e,
    e.command,
    ['--list-loaders', '--json'],
    upgrade(e.id),
    signal,
  )
  const modes = loaders?.loaders?.[family]?.tasks?.[task]
  if (!Array.isArray(modes) || !modes.includes('offline')) throw failure('missing_runtime', upgrade(e.id))
  const missing = `audio.cpp 无法使用 ${e.device} 设备，请检查驱动或在「引擎与平台」重新选择可用的版本`
  const result = await probe<{ devices?: { backend: string; index: number; memory?: { total_bytes: number; free_bytes: number } }[] }>(
    e,
    e.command,
    ['--list-devices', '--json'],
    missing,
    signal,
  )
  const device = Array.isArray(result?.devices) && result.devices.find((d) => d?.backend === e.device && d.index === 0)
  if (!device) throw failure('missing_runtime', missing)
  return device
}

/** Even an error line can quote several lines of a private script. Recognize causes, never forward the text. */
export async function run(
  e: AudioRun<AudioId | StudioAudio>,
  args: string[],
  ffmpeg: boolean | { command: string; problem: string } = false,
) {
  const name = ffmpeg ? 'FFmpeg' : 'audio.cpp'
  const command = typeof ffmpeg === 'object' ? ffmpeg.command : ffmpeg ? await e.ctx.components.need('ffmpeg') : e.command
  const { signal } = e.job
  if (signal.aborted) throw signal.reason
  let problem: RunError | undefined
  const { code } = await e.ctx.process
    .run({
      name,
      command,
      args,
      ...(!ffmpeg && { cwd: dirname(command) }),
      signal,
      log: { skip: true },
      onLine(_, line) {
        if (problem) return
        if (
          /out[ _]of[ _](?:(?:device|host|gpu)[ _])?memory|bad_alloc|(?:failed to|cannot) allocate|(?:insufficient|not enough) (?:v?ram|memory)/i.test(
            line,
          )
        )
          problem = failure('out_of_memory', `${name} 内存或显存不足，请关闭其他程序或缩短片段后重试`)
        else if (/no space left|disk (?:is )?full/i.test(line)) problem = failure('disk_full', '磁盘空间不足，请腾出空间后重试')
        else if (e.id === 'sam-audio') {
          if (/FFmpeg (6\+|library|decoder)|libav(format|codec|util)|libswscale/i.test(line))
            problem = failure(
              'missing_runtime',
              '逐帧声音引导需要 FFmpeg 6+ 动态库（libavformat、libavcodec、libavutil、libswscale），请安装后重启，或改用首帧蒙版',
            )
          else if (/token count|exceeds model context/i.test(line)) problem = failure('invalid_input', '请缩短声音描述或录音后再试')
        } else if (e.id === 'align' || e.id === 'voice') {
          if (/token count|exceeds.*(?:context|tokens)|(?:sequence|input|prompt).*(?:too long|length limit)/i.test(line))
            problem = failure('invalid_input', '内容超过模型容量，请按句拆分台词和相应的录音后重试')
        } else if (/espeak-ng/i.test(line))
          problem = failure('missing_runtime', '此 Kokoro 音色需要 eSpeak NG 和配套词典，请安装后重试或改用 Qwen3 配音')
        else if (/mecab|unidic/i.test(line))
          problem = failure('missing_runtime', 'Kokoro 日语音色需要 MeCab 和 UniDic，请安装或改用 Qwen3 配音')
        else if (/too short|empty sync sequence/.test(line) && e.id === 'controlfoley') problem = failure('invalid_input', tooShort)
        else if (/phoneme|token count|exceeds model context/.test(line))
          problem = failure('invalid_input', '配音模型无法朗读这段文字，请检查音色语言并分段朗读')
      },
    })
    .catch(() => {
      if (signal.aborted) throw signal.reason
      throw failure('start_error', `${name} 无法启动，请检查安装文件和运行权限`)
    })
  if (signal.aborted) throw signal.reason
  if (code === 0) return
  if (problem) throw problem
  if (typeof ffmpeg === 'object') throw failure('invalid_input', ffmpeg.problem)
  if (ffmpeg) throw failure('invalid_input', `FFmpeg 读不出${e.id === 'controlfoley' ? '视频画面' : '音轨'}，请检查素材是否能正常播放`)
  const exit = code === null ? '被系统终止' : `退出（代码 ${code}）`
  throw failure('engine_error', `audio.cpp ${exit}，请检查模型、可用内存和显卡驱动`)
}

async function mediaArgs(e: AudioRun, work: string, input: string) {
  const args = ['-v', 'error', '-nostdin', '-xerror', '-protocol_whitelist', 'file', '-i', input, '-map']
  if (e.id !== 'controlfoley') {
    e.job.progress({ phase: '读取音轨' })
    const speech = e.id === 'dbs-tiger'
    const audio = join(work, 'input.wav')
    await run(e, [...args, '0:a:0', '-ac', speech ? '1' : '2', '-ar', speech ? '44100' : '48000', '-c:a', 'pcm_s16le', audio], true)
    return ['--audio', audio]
  }
  e.job.progress({ phase: '提取音效参考画面' })
  // The portable CLI need not include libav. Its frame-directory reader assumes 30 fps and keeps all frames in RAM.
  const { duration } = e.request
  args.push('0:V:0', '-vf', 'fps=30:round=up,scale=512:512:force_original_aspect_ratio=decrease')
  if (duration !== undefined) args.push('-frames:v', String(Math.ceil(duration * 30)))
  args.push(join(work.replaceAll('%', '%%'), '%08d.png'))
  await run(e, args, true)
  const seconds = Math.min(duration ?? Infinity, (await readdir(work)).length / 30)
  if (seconds < 0.64) throw failure('invalid_input', tooShort)
  // Exactly 0.64 rounds down in the CLI's float32, leaving its 16-frame sync window one frame short.
  return ['--request-option', `video_file=${work}`, '--request-option', `duration_sec=${Math.max(0.640001, seconds)}`]
}

export async function generateAudio(e: AudioRun): Promise<Made> {
  const { id, request: r, job } = e
  if (job.signal.aborted) throw job.signal.reason
  const problem = audioProblem(id, r)
  if (problem) throw failure('invalid_input', problem)
  const { mode, family } = tasks[id]
  const args = ['--task', mode, '--family', family, '--model', e.model, '--backend', e.device]
  const text = r.prompt?.trim()
  const input = r.media?.[0]
  if (mode === 'tts') {
    if (!text) throw failure('invalid_input', '请填写要朗读的文字')
    const selected = r.params?.voice
    const voice = typeof selected === 'string' && selected !== 'auto' ? selected.toLowerCase() : undefined
    const chinese = !voice && /\p{Script=Han}/u.test(text)
    if (!voice) args.push('--language', chinese ? 'zh' : id === 'kokoro' ? 'en-us' : 'en')
    if (id === 'kokoro') args.push('--voice-id', voice ?? (chinese ? 'zf_xiaobei' : 'af_heart'))
    else args.push('--request-option', `voice_id=${voice ?? (chinese ? 'vivian' : 'ryan')}`, '--text-chunk-size', '240')
  } else if (!input) throw failure('invalid_input', needMedia(id))
  // The CLI also looks for flags in argument values, e.g. a script consisting of just "--help".
  if (text && (mode === 'tts' || mode === 'gen')) args.push('--text', text.startsWith('--') ? ` ${text}` : text)
  const seed = id === 'dbs-tiger' ? undefined : (r.seed ?? randomInt(2 ** 32))
  if (seed !== undefined) args.push('--seed', String(seed))
  const work = await mkdtemp(join(r.dir, 'audio-'))
  try {
    if (input) args.push(...(await mediaArgs(e, work, input)))
    const output = join(work, id === 'dbs-tiger' ? 'speech.wav' : 'sound.wav')
    if (id === 'dbs-tiger') args.push('--out-dir', work)
    else args.push('--out', output)
    job.progress({ phase: '处理音频' })
    await run(e, args)
    const duration = await wavDuration(output)
    if (job.signal.aborted) throw job.signal.reason
    const file = join(r.dir, 'audio.wav')
    await rename(output, file)
    return { outputs: [{ kind: 'audio', file, mime: 'audio/wav', duration }], seed }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}
