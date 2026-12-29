import { createHash } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { withoutChannels } from '../shared/motion'
import type { ProductionResult } from '../shared/production'
import { KernelError } from '../shared/rpc'
import type { SeparateOp } from '../shared/separate'
import { audible, detached, endOf, playedCut, silentClip, tied, type Cut, type SoundClip } from '../shared/timeline'
import type { ProductionInput } from './productionInput'
import { hasGain, probe, type FilmRuntime } from './render'
import { analysisRuntime } from './visualAnalysis'
import { playingSound, soundFile } from './workingSound'

const tracks = ['dialogue', 'music', 'effects'] as const
const labels = { dialogue: '对白', music: '配乐', effects: '环境与音效' }
const signature = '955717e8'
const checksum = '8726e21a'
const weights = `${signature}-${checksum}.th`
const setup = `请在本机安装可信的 Demucs 4 及匹配的 PyTorch、torchaudio，让 demucs 在 PATH 中可用，并将官方 HTDemucs 权重 ${weights} 放入模型库的 demucs 子目录。不会自动下载。`
const dspSetup = '快速分离需要支持 dialoguenhance、afftfilt 的 FFmpeg 和 ffprobe'
const modelFailed = '本地模型分离失败，请检查 Demucs 的音频读写支持、模型文件和可用内存。'

/** Only the pinned local checkpoint is visible to Demucs. No catalogue lookup or user-supplied model names. */
async function localModel(input: ProductionInput, dir: string) {
  if (!input.local) throw new KernelError('refused', '模型分离仅可在本机项目中运行')
  const path = join(input.models, 'demucs', weights)
  const file = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (!file?.isFile() || !file.size || file.size > 512 * 1024 * 1024) throw new KernelError('unavailable', setup)
  await input.room(file.size)
  const repo = join(dir, 'repo')
  await mkdir(repo)
  const copy = join(repo, weights)
  await copyFile(path, copy, constants.COPYFILE_FICLONE)
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(copy, { signal: input.signal })) hash.update(chunk)
  if (!hash.digest('hex').startsWith(checksum)) throw new KernelError('unavailable', `HTDemucs 权重校验失败。${setup}`)
  return repo
}

/** A four-source music separator does not identify Foley: only the tonal part of its other stem joins the rhythm section. */
async function demix(input: ProductionInput, runtime: FilmRuntime, dir: string, repo: string, path: string, samples: number) {
  const { signal } = input
  const out = join(dir, 'stems')
  const result = await runtime.process
    .run({
      name: 'Demucs',
      command: 'demucs',
      cwd: dir,
      signal,
      log: { skip: true },
      env: { OMP_NUM_THREADS: '2', MKL_NUM_THREADS: '2', HF_HUB_OFFLINE: '1' },
      args: [
        '--repo',
        repo,
        '-n',
        signature,
        '-d',
        'cpu',
        '-j',
        '0',
        '--shifts',
        '0',
        '--float32',
        '--clip-mode',
        'clamp',
        '--out',
        out,
        '--filename',
        '{stem}.{ext}',
        path,
      ],
      onLine(_stream, line) {
        const match = /\b(\d{1,3})%\|/.exec(line)
        if (match) input.progress(0.1 + Math.min(100, Number(match[1])) * 0.005)
      },
    })
    .catch(() => {
      signal.throwIfAborted()
      throw new KernelError('unavailable', `无法启动 Demucs。${setup}`)
    })
  signal.throwIfAborted()
  if (result.code !== 0) throw new KernelError('unavailable', `${modelFailed}${setup}`)
  const files = ['vocals', 'drums', 'bass', 'other'].map((stem) => join(out, signature, `${stem}.wav`))
  for (const file of files) {
    const info = await probe(analysisRuntime(runtime), file, signal)
    if (!info?.audio || info.mono || Math.abs(info.duration * 48_000 - samples) > 3)
      throw new KernelError('unavailable', 'Demucs 输出不完整或与原声不同步，未替换原声')
  }
  return files
}

// Both FFT stages at 48 kHz have a 2048-sample window and a 512-sample hop. Flush the final window
// and remove exactly the lookahead before subtraction, otherwise the residual contains a delayed copy.
const aligned = (filter: string) => `apad=pad_len=1536,${filter},atrim=start_sample=1536,asetpts=N/SR/TB`
const magnitude = (bin: string) => `hypot(real(${bin},ch),imag(${bin},ch))`
// A soft ridge mask keeps narrow harmonic peaks and sends broadband transients and room noise to the residual.
const neighbours = `${magnitude('max(0,b-4)')}+${magnitude('min(nb-1,b+4)')}`
const ridge = `pow(hypot(re,im)/(hypot(re,im)+1.2*(${neighbours})+1e-10),2)`
const spectrum = (mask: string) => aligned(`afftfilt=win_size=2048:overlap=0.75:real='re*${mask}':imag='im*${mask}'`)
const centre = [
  aligned('dialoguenhance=original=0.75:enhance=0'),
  'pan=mono|c0=c2',
  spectrum(`clip((b-3)/3,0,1)*clip((384-b)/128,0,1)*(0.25+0.75*${ridge})`),
  'pan=stereo|c0=c0|c1=c0',
].join(',')

/** Compute the last stem by subtraction from the dry signal, not a second unrelated noise estimate. */
function graph(samples: number, model: boolean) {
  const format = 'aformat=sample_rates=48000:sample_fmts=fltp:channel_layouts=stereo'
  const fit = `${format},apad=whole_len=${samples},atrim=end_sample=${samples},asetpts=N/SR/TB`
  const levels =
    'astats=metadata=1:measure_perchannel=none:measure_overall=Peak_level,ametadata=mode=print:key=lavfi.astats.Overall.Peak_level:file=-'
  const dry = `[0:a]${format},${levels}`
  const remove = 'amix=inputs=2:duration=first:normalize=0'
  return [
    ...(model
      ? [
          `${dry}[dry]`,
          `[1:a]${fit}[v]`,
          `[2:a]${fit}[drums]`,
          `[3:a]${fit}[bass]`,
          `[4:a]${fit},${spectrum(ridge)}[tonal]`,
          '[drums][bass][tonal]amix=inputs=3:normalize=0[m]',
        ]
      : [`${dry},asplit[dry][input]`, `[input]${centre}[v]`]),
    '[v]asplit[dialogue][voice]',
    '[voice]volume=-1[minusVoice]',
    ...(model ? [`[dry][minusVoice]${remove}[rest]`] : [`[dry][minusVoice]${remove},asplit[rest][bed]`, `[bed]${spectrum(ridge)}[m]`]),
    '[m]asplit[music][score]',
    '[score]volume=-1[minusScore]',
    `[rest][minusScore]${remove}[effects]`,
  ].join(';')
}

async function render(input: ProductionInput, runtime: FilmRuntime, dir: string, path: string, samples: number, stems: string[]) {
  const { signal } = input
  const outputs = tracks.map((track) => join(dir, `${track}.wav`))
  let sound = false
  const result = await runtime.process.run({
    name: 'FFmpeg',
    command: runtime.ffmpeg,
    signal,
    args: [
      '-nostdin',
      '-v',
      'error',
      '-xerror',
      '-progress',
      'pipe:1',
      ...[path, ...stems].flatMap((file) => ['-protocol_whitelist', 'file', '-f', 'wav', '-i', file]),
      '-filter_complex_threads',
      '1',
      '-filter_complex',
      graph(samples, !!stems.length),
      ...tracks.flatMap((track, i) => ['-map', `[${track}]`, '-map_metadata', '-1', '-c:a', 'pcm_f32le', outputs[i]!]),
    ],
    onLine(stream, line) {
      if (stream !== 'stdout') return
      if (line.startsWith('lavfi.astats.Overall.Peak_level=') && Number.isFinite(Number(line.split('=')[1]))) sound = true
      if (line.startsWith('out_time_us=')) {
        const fraction = (Number(line.slice(12)) * 0.048) / samples
        const start = stems.length ? 0.6 : 0.1
        if (fraction > 0) input.progress(start + (0.9 - start) * Math.min(1, fraction))
      }
    },
  })
  signal.throwIfAborted()
  if (result.code !== 0) throw new KernelError('unavailable', `无法分离声音。${dspSetup}`)
  if (!sound) throw new KernelError('invalid', '所选片段没有可分离的声音')
  for (const file of outputs) {
    const info = await probe(analysisRuntime(runtime), file, signal)
    if (!info?.audio || info.mono || Math.round(info.duration * 48_000) !== samples)
      throw new KernelError('unavailable', '分离音轨长度或声道不符，未替换原声')
  }
  return outputs
}

/** Exercise the actual filters and checkpoint with a short local signal, never a project asset. */
async function inspect(input: ProductionInput): Promise<ProductionResult> {
  const runtime = await input.runtime()
  const dir = await mkdtemp(join(input.dir, 'separate-'))
  const path = join(dir, 'probe.wav')
  const result = await runtime.process.run({
    name: 'FFmpeg',
    command: runtime.ffmpeg,
    signal: input.signal,
    args: ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=sample_rate=48000:duration=0.25', '-ac', '2', path],
  })
  input.signal.throwIfAborted()
  if (result.code !== 0) throw new KernelError('unavailable', dspSetup)
  await render({ ...input, progress: (value) => input.progress(value / 4) }, runtime, dir, path, 12_000, [])
  const notices = ['本地快速分离可用，按声像与频谱估算，不需要模型。']
  try {
    const repo = await localModel(input, dir)
    await demix({ ...input, progress: (value) => input.progress(0.25 + value) }, runtime, dir, repo, path, 12_000)
    notices.push('HTDemucs 本机推理已通过。人声与乐器由模型分离，环境和音效按剩余频谱估算。')
  } catch (error) {
    input.signal.throwIfAborted()
    if (!(error instanceof KernelError) || !['refused', 'unavailable'].includes(error.code)) throw error
    notices.push(error.message)
  }
  return { notices, points: [] }
}

function selection(cut: Cut, id: string) {
  const playing = playedCut(cut)
  const item = playingSound(playing, id)
  const sound = cut.sounds.find((s) => s.id === id)
  const track = sound?.track ?? 'dialogue'
  const link = sound && tied(sound.start)
  const anchor = sound && typeof sound.start !== 'number' ? sound.start[0] : id
  const picture = playing.clips.find((clip) => clip.id === anchor)
  if (!sound && detached(cut).has(id)) throw new KernelError('invalid', '原声已分离，请选择对应的声音片段')
  if ((!sound?.source && picture?.protected) || ('protected' in item && item.protected))
    throw new KernelError('refused', '不能分离受保护镜头的原声')
  if ((!sound?.source && cut.locked.includes('picture')) || [...tracks, track].some((t) => cut.locked.includes(t)))
    throw new KernelError('refused', '请先解锁原片段和对白、配乐、音效轨')
  if (!hasGain(item) || [...tracks, track].some((t) => !audible(cut, t)))
    throw new KernelError('refused', '请先取消原片段及目标音轨的静音或独听限制')
  if (item.frames > 600 * cut.fps) throw new KernelError('invalid', '每次最多分离 10 分钟，请先拆分片段')

  // Rebase J/L cuts at the first heard frame. A derived recording is linked but not the camera's own sound.
  let start: SoundClip['start'] = item.start
  if (picture && (!sound || link)) {
    const offset = item.start - picture.start
    const keeps = link?.[2] ?? 'cut'
    start = [picture.id, keeps === 'apart' && offset >= picture.frames ? offset - picture.frames : offset, keeps]
  } else if (picture && sound && typeof sound.start !== 'number') start = [picture.id, item.start - picture.start]
  const gains = item.keyframes?.flatMap((key) => withoutChannels(key, ['x', 'y', 'scale', 'rotation', 'opacity']) ?? [])
  const positions = tracks.map((track) => {
    const occupied = new Set(
      playing.sounds.filter((s) => s.track === track && s.start < endOf(item) && endOf(s) > item.start).map((s) => s.lane ?? 0),
    )
    let lane = 0
    while (occupied.has(lane)) lane++
    if (lane > 999) throw new KernelError('refused', '此处没有可用的声音轨道')
    return { track, ...(lane && { lane }) }
  })
  const mix = {
    start,
    frames: item.frames,
    inFrame: 0,
    volume: item.volume,
    ...((sound?.cutEnd || (!sound && picture)) && { cutEnd: true as const }),
    fadeIn: sound?.fadeIn ?? 0,
    fadeOut: sound?.fadeOut ?? 0,
    ...(gains?.length && { keyframes: gains }),
    ...(item.master && { master: item.master }),
    ...(item.spatial && { spatial: item.spatial }),
  }
  return { item, mix, positions }
}

export async function separate(input: ProductionInput, op: SeparateOp): Promise<ProductionResult> {
  const { signal, cut } = input
  signal.throwIfAborted()
  if (op.action === 'inspect') return inspect(input)
  const { item, mix, positions } = selection(cut, op.id)
  const dir = await mkdtemp(join(input.dir, 'separate-'))
  const repo = op.mode === 'model' ? await localModel(input, dir) : undefined
  const { path, frames, start, asset } = await soundFile(input, op.id)
  const samples = Math.round(((start + frames) * 48_000) / cut.fps) - Math.round((start * 48_000) / cut.fps)
  await input.room(samples * 8 * (repo ? 7 : 3) + 65536)
  input.progress(0.1)
  const runtime = await input.runtime()
  const model = repo ? await demix(input, runtime, dir, repo, path, samples) : []
  const files = await render(input, runtime, dir, path, samples, model)
  const stems: SoundClip[] = []
  const points: ProductionResult['points'] = []
  for (const [index, position] of positions.entries()) {
    signal.throwIfAborted()
    const id = input.newId()
    const label = labels[position.track]
    const name = `${item.source!.name} · ${label}`
    const source = { kind: 'audio' as const, name, duration: samples / 48_000, asset: await input.put(files[index]!, [asset]) }
    stems.push({ ...position, ...mix, id, source })
    points.push({ frame: start, end: start + frames, item: id, label })
  }
  signal.throwIfAborted()
  const mute = <T extends Pick<SoundClip, 'id' | 'volume' | 'keyframes'>>(value: T) => (value.id === op.id ? silentClip(value) : value)
  const next = {
    ...cut,
    clips: cut.clips.map(mute),
    ...(cut.overlays && { overlays: cut.overlays.map(mute) }),
    sounds: [...cut.sounds.map(mute), ...stems],
  }
  const heard = playedCut(next).sounds
  if (!stems.every((stem) => heard.some((s) => s.id === stem.id && s.start === start && s.frames === frames)))
    throw new KernelError('conflict', '分离轨道无法与原片段对齐，未替换原声')
  return {
    cut: next,
    points,
    notices: [
      '保留原片段并静音；对白、配乐、环境与音效可独立编辑。撤销可恢复原混音。',
      repo
        ? 'HTDemucs 将人声归入对白，环境与音效由伴奏残余估算，可能有串音。'
        : '快速分离依据居中声像和谐波估算，单声道或重叠声源可能有串音。',
    ],
  }
}
