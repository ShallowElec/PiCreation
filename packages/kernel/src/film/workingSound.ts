import { mkdtemp, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { FilmRange } from '../shared/productionFields'
import { sliceRetime, sourceAt } from '../shared/retime'
import { KernelError } from '../shared/rpc'
import { endOf, framesLeft, playedCut, type FilmSource, type PlayedClip, type PlayedCut, type PlayedSound } from '../shared/timeline'
import type { ProductionInput } from './productionInput'
import { prepareSound, probe, soundWindow } from './render'
import { analysisRuntime } from './visualAnalysis'

type Item = PlayedSound | PlayedClip

/** A muted or detached camera still has its guide recording. A freeze or an excluded take has no playing clock. */
export function playingSound(playing: PlayedCut, id: string): Item {
  const item =
    playing.sounds.find((s) => s.id === id) ?? playing.clips.find((c) => c.id === id) ?? playing.overlays?.find((c) => c.id === id)
  if (!item?.source || item.source.kind === 'image' || item.retime?.freeze) throw new KernelError('invalid', '请选择时间线上有声音的片段')
  return item
}

export const syncRate = 4000

/** Both analysis and production use the export clock, before either gain stage, speech processing, fades or placement. */
async function decode(input: ProductionInput, selection: Item | FilmSource, seconds?: number) {
  const {
    signal,
    cut: { fps },
  } = input
  signal.throwIfAborted()
  const source = 'asset' in selection ? selection : selection.source!
  const path = await input.resolve(source.asset)
  signal.throwIfAborted()
  if (!path) throw new KernelError('not-found', '找不到声音素材，请重新选择')
  const runtime = await input.runtime()
  const local = analysisRuntime(runtime)
  const info = await probe(local, path, signal)
  signal.throwIfAborted()
  if (!info?.audio) throw new KernelError('invalid', '素材没有可读取的音轨')
  const item: Item =
    'asset' in selection
      ? {
          source,
          id: input.newId(),
          inFrame: 0,
          speed: 1,
          start: 0,
          track: 'dialogue',
          volume: 1,
          fadeIn: 0,
          fadeOut: 0,
          frames: framesLeft({ source: { ...source, duration: Math.min(source.duration ?? Infinity, info.duration) }, inFrame: 0 }, fps),
        }
      : selection
  if (item.frames < 1 || item.frames > 10_000_000) throw new KernelError('invalid', '录音时长超出范围，请先截取片段')
  const frames = seconds ? Math.min(item.frames, Math.ceil(seconds * fps)) : item.frames
  const window = frames === item.frames ? item : { ...item, ...sliceRetime(item, 0, frames), frames }
  const prepared = await prepareSound({ ...input, runtime }, window, path, info.mono, fps)
  const rate = seconds ? syncRate : 48_000
  const samples = Math.round(((item.start + frames) * rate) / fps) - Math.round((item.start * rate) / fps)
  await input.room(samples * (seconds ? 2 : 4) + 4096)
  const file = join(await mkdtemp(join(input.dir, 'sound-')), seconds ? 'wave.pcm' : 'trim.wav')
  const seek = Math.floor(prepared.item.inFrame / fps)
  const filters = [
    ...soundWindow({ ...prepared.item, inFrame: prepared.item.inFrame - seek * fps }, fps),
    seconds ? 'aformat=channel_layouts=mono' : prepared.mono ? 'pan=stereo|c0=c0|c1=c0' : 'aformat=channel_layouts=stereo',
    `aresample=${rate}`,
    `apad=whole_len=${samples}`,
    `atrim=end_sample=${samples}`,
    'asetpts=N/SR/TB',
  ]
  const result = await local.process.run({
    name: 'FFmpeg',
    command: local.ffmpeg,
    signal,
    args: [
      '-nostdin',
      '-v',
      'error',
      '-xerror',
      '-threads',
      '1',
      '-filter_threads',
      '1',
      '-ss',
      String(seek),
      '-i',
      prepared.path,
      '-map',
      '0:a:0',
      '-map_metadata',
      '-1',
      '-map_chapters',
      '-1',
      '-af',
      filters.join(','),
      '-c:a',
      'pcm_s16le',
      ...(seconds ? ['-f', 's16le'] : ['-rf64', 'auto']),
      file,
    ],
  })
  signal.throwIfAborted()
  if (result.code !== 0) throw new KernelError('unavailable', '声音片段解码失败，请检查素材和 FFmpeg')
  return { file, item, asset: source.asset }
}

/** The file is private to this job; even simultaneous selections of the same item must not share an output. */
export async function soundFile(input: ProductionInput, id: string, range?: FilmRange) {
  const item = playingSound(playedCut(input.cut), id)
  const start = range ? Math.max(item.start, range.start) : item.start
  const frames = range ? Math.min(endOf(item), range.end) - start : item.frames
  if (frames < 1) throw new KernelError('invalid', '声音与选定时间没有重叠')
  // A temporary window need not quantize a fractional in-point back to a stored timeline frame.
  const window =
    item.frames === frames
      ? item
      : {
          ...item,
          start,
          frames,
          ...(item.retime ? sliceRetime(item, start - item.start, frames) : { inFrame: sourceAt(item, start - item.start) }),
        }
  const { file: path, asset } = await decode(input, window)
  return { path, start, frames, asset }
}

/** Decode only the head needed for the offset search, not a feature-length stereo WAV. */
export async function syncWave(input: ProductionInput, selection: Item | FilmSource, seconds: number) {
  const { file, item } = await decode(input, selection, seconds)
  const data = await readFile(file, { signal: input.signal })
  return { item, samples: new Int16Array(data.buffer, data.byteOffset, data.length / 2) }
}
