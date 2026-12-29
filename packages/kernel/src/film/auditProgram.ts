import { mkdtemp, open, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { auditStory } from '../shared/auditProgram'
import { visualRisk } from '../shared/film'
import { exportMedia } from '../shared/filmExport'
import { findingLabels, localFindings } from '../shared/filmReview'
import type { Finding } from '../shared/finish'
import { luma } from '../shared/grade'
import type { ProductionResult } from '../shared/production'
import type { FilmRange } from '../shared/productionFields'
import { saying } from '../shared/reason'
import { KernelError } from '../shared/rpc'
import { wordsIn } from '../shared/shotLength'
import { clipAt, endOf, fadeFrames, filmLength, playedCut, type FilmSource, type PlayedClip, type PlayedCut } from '../shared/timeline'
import { VIDEO_ENCODERS } from './encoders'
import type { ProductionInput } from './productionInput'
import { preflightCut, renderCut, type FilmRuntime, type RenderedFilm } from './render'
import { compareLight, measureGrid } from './visualAnalysis'

const width = 40
const height = 24
const bytes = width * height * 4
const duration = (range: FilmRange) => range.end - range.start
const hard = (clip: PlayedClip) => !clip.transitionFrames || clip.transition === 'cut' || clip.transition === 'match'
type Code = Finding['code']
interface Report {
  findings: Finding[]
  notices: string[]
  checked: Set<Code>
  reuseMotion?: boolean
  interval?(black: boolean, start: number, end: number): void
  focus?: number
  image?: FilmSource
}

function difference(a: Buffer, b: Buffer) {
  let light = 0
  let change = 0
  for (let p = 0; p < bytes; p += 4) {
    const r = b[p]! - a[p]!
    const g = b[p + 1]! - a[p + 1]!
    const blue = b[p + 2]! - a[p + 2]!
    light += r * luma[0] + g * luma[1] + blue * luma[2]
    change += Math.abs(r) + Math.abs(g) + Math.abs(blue)
  }
  return { light: light / (width * height * 255), change: change / (width * height * 255 * 3) }
}

/** A flash returns to the preceding image, a jump leaves it behind. Never compare across an authored edit. */
function detector(cut: PlayedCut, range: FilmRange, { findings, checked, focus }: Report) {
  const breaks = new Set<number>()
  const layers = new Map<number, number>()
  function edge(frame: number, delta = 0) {
    breaks.add(frame)
    if (delta) layers.set(frame, (layers.get(frame) ?? 0) + delta)
  }
  for (const layer of cut.overlays ?? []) {
    if (endOf(layer) <= range.start || layer.start >= range.end) continue
    edge(Math.max(range.start, layer.start), 1)
    edge(endOf(layer), -1)
  }
  for (const cue of [...cut.captions, ...(cut.adjustments ?? [])]) {
    edge(cue.start)
    edge(endOf(cue))
  }
  const transitions = new Map<number, number>()
  for (const [i, clip] of cut.clips.entries()) {
    if (hard(clip)) continue
    const fade = fadeFrames(clip, cut.clips[i - 1])
    const start = Math.max(range.start, clip.start - fade)
    const end = clip.start + (clip.transition === 'fade' ? fade : Math.min(clip.transitionFrames, clip.frames))
    if (start < end) transitions.set(start, Math.max(end, transitions.get(start) ?? 0))
  }
  let composite = 0
  let blendingUntil = 0
  let clip: PlayedClip | undefined
  let previous: Buffer | undefined
  let before: Buffer | undefined
  let last: ReturnType<typeof difference> | undefined
  let prior = 0
  let lastFlash = -2
  let stable = range.start
  let held: number | undefined
  const minimum = Math.max(3, Math.ceil(cut.fps * 0.75))
  function flush(end: number) {
    if (held !== undefined && clip && end - held >= minimum)
      findings.push({ code: 'frozen', frame: held, item: clip.id, text: `成片连续 ${end - held} 帧几乎不变，请核对是否卡帧或有意停留。` })
    held = undefined
  }
  return (frame: number, pixels: Buffer) => {
    const now = clipAt(cut.clips, frame)
    const layered = composite
    composite += layers.get(frame) ?? 0
    blendingUntil = Math.max(blendingUntil, transitions.get(frame) ?? 0)
    if (now !== clip || breaks.has(frame) || frame < blendingUntil) {
      flush(frame)
      if (previous && clip && now && now !== clip && !layered && !composite && hard(now)) {
        const a = measureGrid([{ frame: frame - 1, pixels: previous }], width, height)!
        const b = measureGrid([{ frame, pixels }], width, height)!
        const colour = compareLight(a, b, { frame, item: now.id, reference: clip.id }, findings)
        if (focus === frame) {
          checked.add('light')
          if (colour) checked.add('colour')
        }
      }
      previous = before = last = undefined
      prior = 0
      stable = Math.max(frame, blendingUntil)
      clip = now
    }
    if (frame < blendingUntil) return
    if (previous) {
      const delta = difference(previous, pixels)
      if (!composite && clip?.source?.kind === 'video' && !clip.retime?.freeze) {
        if (delta.change <= 0.0015) held ??= frame - 1
        else flush(frame)
        if (focus !== undefined && focus >= stable && frame >= focus && frame - stable + 1 >= minimum) checked.add('frozen')
      }
      if (before && last) {
        const at = frame - 1
        if (at === focus && !composite && clip) {
          checked.add('flicker')
          checked.add('motion')
        }
        const item = !composite && clip ? { item: clip.id } : {}
        const returned = Math.min(last.change, delta.change) >= 0.07 && difference(before, pixels).change < last.change * 0.35
        if (returned && last.light * delta.light < 0 && Math.min(Math.abs(last.light), Math.abs(delta.light)) >= 0.09) {
          if (lastFlash !== at - 1)
            findings.push({
              ...item,
              code: 'flicker',
              frame: at,
              text: `成片亮度突变 ${Math.round(Math.abs(last.light) * 100)} 个百分点后回跳，请核对闪烁或有意闪光。`,
            })
          lastFlash = at
        } else if (last.change >= 0.09 && (returned || Math.max(prior, delta.change) < last.change / 3)) {
          findings.push({
            ...item,
            code: 'motion',
            frame: at,
            text: `镜内画面突变，网格平均色差 ${Math.round(last.change * 100)}%，请逐帧核对跳帧、运动断点或素材内剪接。`,
          })
        }
      }
      prior = last?.change ?? 0
      last = delta
    }
    before = previous
    previous = pixels
    if (frame + 1 === range.end) flush(range.end)
  }
}

/** Read complete, sequential frames, retaining only the current and preceding blocks even on long films. */
async function readGrids(
  path: string,
  range: FilmRange,
  signal: AbortSignal,
  frameAt: ReturnType<typeof detector>,
  progress: (n: number) => void,
) {
  const file = await open(path, 'r')
  try {
    for (let start = range.start; start < range.end;) {
      signal.throwIfAborted()
      const block = Buffer.allocUnsafe(Math.min(256, range.end - start) * bytes)
      for (let offset = 0; offset < block.length;) {
        const { bytesRead } = await file.read(block, offset, block.length - offset)
        if (!bytesRead) throw new KernelError('unavailable', '审片解码帧数不足，无法验证时间码')
        offset += bytesRead
      }
      for (let offset = 0; offset < block.length; offset += bytes) frameAt(start++, block.subarray(offset, offset + bytes))
      progress((start - range.start) / duration(range))
    }
  } finally {
    await file.close()
  }
}

async function decode(
  input: ProductionInput,
  runtime: FilmRuntime,
  cut: PlayedCut,
  range: FilmRange,
  film: RenderedFilm,
  dir: string,
  report: Report,
) {
  const { signal } = input
  const { focus, findings, checked } = report
  const { framesAt, audio, frames } = film.inspection
  const scanMotion = !report.reuseMotion || focus !== undefined
  if (!scanMotion && !audio) return
  const raw = join(dir, 'frames.rgba')
  if (scanMotion) await input.room(bytes * frames)
  const index = focus === undefined ? undefined : focus - range.start
  const still =
    index === 0 ? framesAt.first : index === frames - 1 ? framesAt.last : index === Math.floor(frames / 2) ? framesAt.middle : undefined
  const png = still ?? join(dir, 'comparison.png')
  const peaks =
    'aresample=48000,asetnsamples=n=2400:p=0,astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=Peak_level,ametadata=mode=print:key=lavfi.astats.Overall.Peak_level:file=-'
  let windows = 0
  let high = false
  const result = await runtime.process.run({
    name: 'FFmpeg',
    command: runtime.ffmpeg,
    signal,
    args: [
      '-nostdin',
      '-v',
      'error',
      '-i',
      film.output,
      ...(scanMotion
        ? [
            '-map',
            '0:v:0',
            '-vf',
            `scale=${width}:${height}:flags=area,format=rgba`,
            '-threads',
            '1',
            '-fps_mode',
            'passthrough',
            '-f',
            'rawvideo',
            raw,
          ]
        : []),
      ...(index !== undefined && !still ? ['-map', '0:v:0', '-vf', `select=eq(n\\,${index})`, '-frames:v', '1', '-threads', '1', png] : []),
      ...(audio ? ['-map', '0:a:0', '-af', peaks, '-f', 'null', '-'] : []),
    ],
    onLine(stream, line) {
      if (stream !== 'stdout') return
      const peak = /^lavfi\.astats\.Overall\.Peak_level=(-inf|[-\d.]+)$/.exec(line)
      if (!peak) return
      const db = peak[1] === '-inf' ? -Infinity : Number(peak[1])
      const frame = range.start + Math.floor((windows++ * cut.fps) / 20)
      if (frame < range.end && !high && db > 0)
        findings.push({ code: 'audio', frame, text: `成片 50 毫秒内采样峰值 ${db.toFixed(1)} dBFS，存在削波风险，请降低混音增益并试听。` })
      high = db > 0
    },
  })
  signal.throwIfAborted()
  if (result.code !== 0 || (audio && !windows)) throw new KernelError('unavailable', '无法完整分析成片，请检查 FFmpeg 和磁盘空间')
  if (audio) checked.add('audio')
  if (scanMotion) await readGrids(raw, range, signal, detector(cut, range, report), (n) => input.progress(0.9 + 0.1 * n))
  if (focus !== undefined) {
    const { pictures } = exportMedia(cut, { start: focus, end: focus + 1 })
    const origins = [...new Set(pictures.flatMap((item) => item.source?.asset ?? []))]
    report.image = {
      kind: 'image',
      name: `审片第 ${focus + 1} 帧`,
      asset: await input.put(png, origins),
      width: cut.width,
      height: cut.height,
    }
  }
}

async function measure(input: ProductionInput, runtime: FilmRuntime, cut: PlayedCut, range: FilmRange, report: Report) {
  const dir = await mkdtemp(join(input.dir, 'audit-'))
  try {
    const format = VIDEO_ENCODERS.mp4.some(({ name }) => runtime.encoders.includes(name)) ? 'mp4' : 'webm'
    const rendered = await renderCut({
      runtime,
      dir,
      range,
      format,
      cut: input.cut,
      captions: cut.muted.includes('captions') ? 'none' : 'burn',
      signal: input.signal,
      resolve: input.resolve,
      room: input.room,
      progress: (n) => input.progress(n * 0.85),
    })
    for (const warning of rendered.inspection.warnings) {
      if (visualRisk(warning.code)) {
        const frame = Math.min(range.end - 1, range.start + Math.round((warning.start ?? 0) * cut.fps))
        const clip = clipAt(cut.clips, frame)
        report.findings.push({
          code: warning.code === 'caption-cover' ? 'caption' : 'space',
          frame,
          ...(clip && { item: clip.id }),
          text: warning.message,
        })
      } else if (warning.start !== undefined && warning.end !== undefined) {
        const frame = Math.min(range.end - 1, range.start + Math.round(warning.start * cut.fps))
        const end = Math.max(frame + 1, Math.min(range.end, range.start + Math.round(warning.end * cut.fps)))
        const black = warning.code === 'black'
        if (report.interval) {
          report.interval(black, frame, end)
          continue
        }
        const clip = clipAt(cut.clips, frame)
        report.findings.push({
          code: black ? 'gap' : 'audio',
          frame,
          ...(black && clip && { item: clip.id }),
          text: `成片${black ? '黑场' : '静音'}约 ${end - frame} 帧，请确认是否有意保留。`,
        })
      } else if (warning.code === 'incomplete-media' || warning.code === 'duration-drift') {
        if (report.focus !== undefined) throw new KernelError('unavailable', warning.message)
        report.findings.push({ code: warning.code === 'incomplete-media' ? 'missing' : 'sync', frame: range.start, text: warning.message })
      } else report.notices.push(warning.message)
    }
    await decode(input, runtime, cut, range, rendered, dir, report)
    if (!rendered.inspection.audio) {
      report.notices.push(`第 ${range.start + 1} 至 ${range.end} 帧成片无音轨，未测静音和峰值。`)
      const spoken = new Set(input.episode.story.shots.filter((shot) => wordsIn(shot.sound).length).map((shot) => shot.id))
      for (const clip of cut.clips) {
        if (clip.shotId && clip.start < range.end && endOf(clip) > range.start && spoken.delete(clip.shotId))
          report.findings.push({
            code: 'sync',
            item: clip.id,
            frame: Math.max(clip.start, range.start),
            text: '分镜含对白，但这段成片没有音轨，请核对配音、原声和静音设置。',
          })
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** Leave missing sources out of the render, never substitute black footage or verify a repair against a partial render. */
async function windows(input: ProductionInput, cut: PlayedCut, range: FilmRange, report: Report) {
  const { pictures, sounds, captions } = exportMedia(cut, range)
  const items = new Map([...pictures, ...sounds, ...captions].map((item) => [item.id, item]))
  const check = await preflightCut(input.cut, input.resolve, { range, captions: cut.muted.includes('captions') ? 'none' : 'burn' })
  const blocked: FilmRange[] = []
  for (const issue of check.errors) {
    if (report.focus !== undefined) throw new KernelError('invalid', issue.message)
    const item = issue.item && items.get(issue.item)
    const start = item ? Math.max(range.start, item.start) : range.start
    let end = item ? endOf(item) : range.end
    // The outgoing clip is still read under the next picture during a dissolve or wipe.
    const next = clipAt(cut.clips, end)
    if (item && 'transition' in item && !('lane' in item) && next && next.transition !== 'fade' && !hard(next))
      end += Math.min(next.frames, next.transitionFrames)
    blocked.push({ start, end: Math.min(range.end, end) })
    report.findings.push({ code: 'missing', frame: start, ...(issue.item && { item: issue.item }), text: issue.message })
  }
  for (const warning of check.warnings) {
    if (warning.code === 'source-range') continue
    const item = warning.item && items.get(warning.item)
    const frame = item ? Math.max(range.start, item.start) : range.start
    const code =
      warning.code === 'caption-review' || warning.code === 'empty-caption' ? 'caption' : warning.code === 'muted-sound' ? 'audio' : 'sync'
    report.findings.push({ code, frame, ...(warning.item && { item: warning.item }), text: warning.message })
  }
  const spans: FilmRange[] = []
  let start = range.start
  for (const part of blocked.sort((a, b) => a.start - b.start)) {
    if (start < part.start) spans.push({ start, end: part.start })
    start = Math.max(start, part.end)
  }
  if (start < range.end) spans.push({ start, end: range.end })
  return spans
}

/** A range is reusable only when it was actually decoded. Project and story checks are always recomputed. */
export async function measureRange(input: ProductionInput, cut: PlayedCut, range: FilmRange, report: Report): Promise<FilmRange[]> {
  const paths = new Map<string, string | undefined>()
  const job = {
    ...input,
    async resolve(asset: string) {
      input.signal.throwIfAborted()
      if (!paths.has(asset)) paths.set(asset, await input.resolve(asset))
      return paths.get(asset)
    },
  }
  const spans = await windows(job, cut, range, report)
  if (!spans.length) return []
  const runtime = await job.runtime().catch((error: unknown) => {
    if (report.focus !== undefined || input.signal.aborted || !(error instanceof KernelError) || error.code !== 'unavailable') throw error
    report.notices.push(saying('仅完成时间线与分镜检查', error))
  })
  if (!runtime) return []
  for (const span of spans) {
    input.signal.throwIfAborted()
    await measure(
      { ...job, progress: (n) => input.progress((span.start - range.start + n * duration(span)) / duration(range)) },
      runtime,
      cut,
      span,
      report,
    )
  }
  return spans
}

async function review(input: ProductionInput, requested?: FilmRange, focus?: number) {
  input.signal.throwIfAborted()
  const cut = playedCut(input.cut)
  const end = filmLength(cut)
  const range = requested ?? { start: 0, end }
  if (
    (requested &&
      (!Number.isSafeInteger(range.start) ||
        !Number.isSafeInteger(range.end) ||
        range.start < 0 ||
        range.start >= range.end ||
        range.end > end)) ||
    (focus !== undefined && (!Number.isSafeInteger(focus) || focus < range.start || focus >= range.end))
  )
    throw new KernelError('invalid', '请选择剪辑内的审片范围和对比帧')
  const findings = localFindings(input.cut, input.episode, range, input.entities)
  const notices: string[] = []
  const report: Report = { findings, notices, focus, checked: new Set(['gap', 'missing', 'sync', 'caption']) }
  auditStory(input.episode, cut, range, findings, notices)
  if (!end) {
    findings.push({ code: 'missing', frame: 0, text: '剪辑中没有可播放片段，请先装配镜头或添加媒体。' })
    notices.push('空剪辑仅核对剧本和分镜，未渲染。')
  } else {
    const spans = await measureRange(input, cut, range, report)
    const measured = spans.reduce((total, span) => total + duration(span), 0)
    if (measured) notices.unshift(`已渲染并逐帧检查 ${measured} 帧，按画面变化标记疑似定格、运动跳变与闪烁；切点比较明暗和色彩。`)
    if (measured < duration(range)) notices.unshift(`${duration(range) - measured} 帧因素材缺失或无法渲染，未实测，请修复后重查。`)
  }
  input.signal.throwIfAborted()
  // One editable note per event. The same evidence may come from the timeline, preflight and the rendered film.
  const events = Map.groupBy(findings, ({ frame, code, item, reference }) => JSON.stringify([frame, code, item, reference]))
  report.findings = [...events.values()]
    .map((event) => (event.length === 1 ? event[0]! : { ...event[0]!, text: [...new Set(event.map((f) => f.text))].join(' ') }))
    .sort((a, b) => a.frame - b.frame)
  return report
}

export async function auditProgram(input: ProductionInput, range?: FilmRange): Promise<ProductionResult> {
  const { findings, notices } = await review(input, range)
  notices.push('本地检查不识别人物、形体或剧情含义。如需看画面判断接戏，请另行确认模型和范围。')
  const points = findings.map(({ frame, code, item, text }) => ({
    frame,
    ...(item && { item }),
    label: `${findingLabels[code]} · ${text}`,
  }))
  return { findings, points, notices }
}

/** The repair loop only accepts evidence from a complete render of this exact candidate and comparison frame. */
export async function inspectProgram(input: ProductionInput, range: FilmRange, frame: number) {
  const { findings, notices, image, checked } = await review(input, range, frame)
  if (!image) throw new KernelError('unavailable', '无法生成修复对比帧')
  return { findings, notices, image, checked }
}
