/** A handoff is an allow-list of deliverables, never a copy of the project or of a render directory. */
import { lstat, open, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { BUNDLE_LIMIT } from '../bundle'
import { BUNDLE_EXTENSION } from '../shared/calls/bundle'
import { exportMedia } from '../shared/filmExport'
import { MEDIA_ID } from '../shared/mediaId'
import { textStyle } from '../shared/motion'
import { KernelError } from '../shared/rpc'
import { audible, cutSources, filmLength, playedCut, type Cut } from '../shared/timeline'
import type { HandoffOptions, HandoffReport } from '../shared/workprint'
import { ZipWriter } from '../zip'
import { otio, portability } from './otio'
import { portableCut } from './portableCut'
import { hasGain, preflightCut, renderCut, renderStems, srtOf, type FilmRuntime, type ResolveFilmAsset } from './render'

interface Handoff {
  cut: Cut
  options: HandoffOptions
  resolve: ResolveFilmAsset
}

interface WriteHandoff extends Handoff {
  runtime: () => Promise<FilmRuntime>
  room: (bytes?: number) => Promise<void>
  dir: string
  signal: AbortSignal
  progress: (value: number) => void
  version: string
  label?: string
}

const reference = { format: 'mp4', captions: 'burn' } as const
const tooLarge = '交接包超过 4 GB，请分开导出'

async function original(resolve: ResolveFilmAsset, asset: string) {
  if (!MEDIA_ID.test(asset)) throw new KernelError('invalid', '素材编号无效')
  try {
    const path = await resolve(asset)
    if (!path) return
    const file = await lstat(path)
    if (file.isFile() && file.size) return { path, size: file.size }
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
  }
}

async function plan({ cut, options, resolve }: Handoff, signal?: AbortSignal) {
  const report: HandoffReport = { files: 0, bytes: 0, missing: [], errors: [], warnings: [] }
  const { errors, warnings, missing } = report
  const { project, otio, subtitles, stems = [] } = options
  const played = playedCut(cut)
  const frames = filmLength(played)
  const srt = subtitles ? srtOf(played) : ''
  const entries = Number(!!project) + Number(!!otio) + Number(!!subtitles) + Number(!!options.reference) + stems.length
  if (!entries) errors.push('请至少选择一项交接内容')
  if (!frames && (otio || options.reference || stems.length)) errors.push('没有可交接的片段')
  if (subtitles && !srt) errors.push('没有可导出的对白字幕，画面文字不写入 SRT')
  if (otio) warnings.push(...portability(cut))

  // The native edit can restore an excluded item. OTIO only names laid-out media, including its muted tracks.
  const timeline = new Set<string>()
  if (otio) {
    for (const items of [played.clips, played.overlays ?? [], played.sounds])
      for (const { source } of items) if (source) timeline.add(source.asset)
  }
  const bundled = project ? new Set(cutSources(cut).map(({ asset }) => asset)) : timeline
  if (bundled.size) {
    warnings.push(
      `将交付完整原片，含未使用的片段、原声和文件元数据${project ? '，也保留已排除和静音的素材' : '，也保留静音素材'}。请确认可分享。`,
    )
    if (project && timeline.size) warnings.push('原生工程和 OTIO 各带一份原片，压缩包会更大。')
  }
  if (project || otio) {
    const fonts = { sans: '无衬线体', serif: '衬线体', mono: '等宽体' }
    const used = new Set<string>()
    for (const cue of project ? cut.captions : played.captions) if (cue.text.trim()) used.add(fonts[textStyle(cut, cue).font])
    if (used.size) warnings.push(`不打包系统字体（${[...used].join('、')}），请在接收设备核对文字排版。`)
  }

  // Rendering needs its sources, but selecting a reference or a stem never grants it a copy of those files in the zip.
  const renderingOnly = !project && !otio && (options.reference || stems.length)
  const needed = renderingOnly ? new Set<string>() : bundled
  if (renderingOnly) {
    const { pictures, sounds } = exportMedia(played, undefined)
    const dialogue = stems.includes('dialogue') && audible(played, 'dialogue')
    for (const clip of pictures) {
      if (clip.source && (options.reference || (dialogue && clip.source.kind === 'video' && hasGain(clip)))) needed.add(clip.source.asset)
    }
    for (const sound of sounds) if (options.reference || stems.includes(sound.track)) needed.add(sound.source.asset)
  }
  if (stems.some((track) => !audible(played, track))) warnings.push('受静音或独听影响，部分分轨将导出为等长静音。')
  let timelineBytes = 0
  for (const asset of needed) {
    signal?.throwIfAborted()
    const file = await original(resolve, asset)
    if (!file) missing.push(asset)
    else if (bundled.has(asset)) {
      report.files++
      report.bytes += file.size
      if (timeline.has(asset)) timelineBytes += file.size
    }
  }
  if (missing.length) errors.push(`找不到 ${missing.length} 份原片，请重新连接素材`)
  const nativeBytes = project ? report.bytes : 0
  const stemBytes = stems.length * Math.round((frames / cut.fps) * 48_000) * 8
  if (nativeBytes + timelineBytes + stemBytes > BUNDLE_LIMIT) errors.push(tooLarge)
  if (timeline.size + entries > 0xffff || (project && bundled.size + 2 > 0xffff)) errors.push('交接包文件过多，请分开导出')
  return { report, timeline, nativeBytes, timelineBytes, srt }
}

export async function checkHandoff(input: Handoff & { runtime?: FilmRuntime }): Promise<HandoffReport> {
  const { report } = await plan(input)
  if (input.options.reference && !report.errors.length) {
    const { errors, warnings } = await preflightCut(input.cut, input.resolve, { ...reference, runtime: input.runtime })
    for (const { message } of errors) report.errors.push(message)
    for (const { message } of warnings) report.warnings.push(message)
  }
  return report
}

export async function writeHandoff(input: WriteHandoff, write: (chunk: Uint8Array) => Promise<void>): Promise<void> {
  const { cut, options, dir, signal, room, progress, label } = input
  signal.throwIfAborted()
  const { report, timeline, nativeBytes, timelineBytes, srt } = await plan(input, signal)
  if (report.errors.length) throw new KernelError('invalid', report.errors.join('；'))
  const resolve = async (asset: string) => {
    signal.throwIfAborted()
    const file = await original(input.resolve, asset)
    if (!file) throw new KernelError('not-found', '找不到交接所需的原片，请重新连接素材')
    return file.path
  }
  const outputs = new Map<string, string>()
  const stages = 1 + Number(!!options.project) + Number(!!options.reference) + Number(!!options.stems?.length)
  let done = 0
  const advance = (fraction: number) => progress((done + fraction) / stages)
  await room(nativeBytes)
  signal.throwIfAborted()
  if (options.reference || options.stems?.length) {
    const runtime = await input.runtime()
    const render = { cut, runtime, resolve, signal, room }
    if (options.reference) {
      const { output } = await renderCut({
        ...render,
        ...reference,
        review: false,
        dir: join(dir, 'reference'),
        label,
        mark: label !== undefined,
        progress: advance,
      })
      outputs.set('reference.mp4', output)
      progress(++done / stages)
    }
    if (options.stems?.length) {
      const stems = await renderStems({ ...render, dir: join(dir, 'stems') }, options.stems)
      for (const { track, path } of stems) outputs.set(`stems/${track}.wav`, path)
      progress(++done / stages)
    }
  }
  if (options.project) {
    // ZipWriter needs a size and CRC before an entry. Spool only the inner archive, never the full handoff.
    const name = `project.${BUNDLE_EXTENSION}`
    const path = join(dir, name)
    const file = await open(path, 'wx', 0o600)
    try {
      await portableCut(cut, input.version, resolve, (chunk) => {
        signal.throwIfAborted()
        return file.writeFile(chunk)
      })
    } finally {
      await file.close()
    }
    outputs.set(name, path)
    progress(++done / stages)
  }
  let bytes = timelineBytes
  for (const path of outputs.values()) bytes += (await stat(path)).size
  if (bytes > BUNDLE_LIMIT) throw new KernelError('refused', tooLarge)
  await room(bytes)
  let written = 0
  const zip = new ZipWriter(async (chunk) => {
    signal.throwIfAborted()
    await write(chunk)
    signal.throwIfAborted()
    written += chunk.byteLength
    if (bytes) advance(Math.min(0.99, written / bytes))
  })
  if (options.otio) await zip.add('timeline.otio', Buffer.from(JSON.stringify(otio(cut))), true)
  if (srt) await zip.add('dialogue.srt', Buffer.from(srt), true)
  for (const asset of timeline) await zip.addFile(`media/${asset}`, await resolve(asset))
  for (const [name, path] of outputs) await zip.addFile(name, path)
  await zip.finish()
  signal.throwIfAborted()
  progress(1)
}
