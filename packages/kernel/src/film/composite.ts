/** Local frame windows, then the FFmpeg graph for one part of the film. All times in the plan are project frames. */
import { holdsDissolve } from '../shared/filmExport'
import type { Grade } from '../shared/finish'
import { gradeMatrix } from '../shared/grade'
import { easePolynomial, identity, motionAt, type Keyframe, type Transform } from '../shared/motion'
import { sourceAt, sourceStart, travel } from '../shared/retime'
import { endOf, fadeFrames, type Overlay, type PlayedClip, type PlayedCut } from '../shared/timeline'
import { blendLayer, effectStack } from './effectFilters'
import type { VideoEncoder } from './encoders'

export interface Interval {
  start: number
  end: number
}

export const intersects = (item: { start: number; frames: number }, range: Interval): boolean =>
  item.start < range.end && endOf(item) > range.start

export const decimal = (value: number): string => {
  if (!Number.isFinite(value)) throw new Error('无效的时间线数值')
  return String(Math.round(value * 1_000_000) / 1_000_000)
}

/** Each channel has its own keys. A balanced expression keeps long volume envelopes within the evaluator's nesting limit. */
export function channel(
  item: Pick<PlayedClip, 'volume' | 'keyframes' | 'transform'>,
  name: keyof Transform | 'volume',
  frame: string,
): string {
  const keys = item.keyframes?.filter((key) => key[name] !== undefined)
  if (!keys?.length) {
    if (name === 'volume') return decimal(item.volume)
    return decimal((item.transform ?? identity)[name])
  }
  const at = (key: Keyframe) => decimal(key[name]!)
  const segment = (lo: number, hi: number): string => {
    const a = keys[lo]!
    if (lo === hi) return at(a)
    if (lo + 1 === hi) {
      const b = keys[hi]!
      if (a[name] === b[name]) return at(a)
      const [x, y, z] = easePolynomial(a, name)
      const t = `clip((${frame}-${a.frame})/${b.frame - a.frame},0,1)`
      const ease = z ? `${t}*(${x}+${t}*(${y}+${t}*${z}))` : y ? `${t}*(${x}+${t}*${y})` : t
      return `lerp(${at(a)},${at(b)},${ease})`
    }
    const mid = (lo + hi) >> 1
    return `if(lt(${frame},${keys[mid]!.frame}),${segment(lo, mid)},${segment(mid, hi)})`
  }
  return segment(0, keys.length - 1)
}

/** After changing speed, n/s is local playback time in seconds, independent of the input packet size. */
export function gainFilter(item: Pick<PlayedClip, 'volume' | 'keyframes'>, fps: number): string {
  const gain = channel(item, 'volume', `n*${fps}/s`)
  return Number.isFinite(Number(gain)) ? `volume=${gain}` : `aeval=exprs='val(ch)*(${gain})':c=same`
}

/** Only scale the part of the rotated canvas that could be visible. A full 8× intermediate at 4K is over a gigabyte. */
function framing(cut: PlayedCut, clip: PlayedClip, lane: number, range: Interval) {
  const visual = (key: Keyframe) =>
    key.x !== undefined || key.y !== undefined || key.scale !== undefined || key.rotation !== undefined || key.opacity !== undefined
  if (!clip.transform && !clip.keyframes?.some(visual)) return
  const sliding = lane && (clip.transition === 'push' || clip.transition === 'pull') ? 1 : 0
  let width = 0,
    height = 0,
    scale = 0
  let rotated = false,
    opaque = true
  const extent = (pose: Transform) => {
    width = Math.max(width, (cut.width * (1 + 2 * (Math.abs(pose.x) + sliding))) / pose.scale)
    height = Math.max(height, (cut.height * (1 + 2 * Math.abs(pose.y))) / pose.scale)
  }
  let previous: Transform | undefined
  let at = 0
  const measure = (frame: number) => {
    const pose = motionAt(clip, frame)
    extent(pose)
    if (previous && frame > at + 1 && previous.scale !== pose.scale && (previous.x !== pose.x || previous.y !== pose.y)) {
      // Pan and zoom may ease differently. Their ratio stays inside the ratios at the four cubic Bézier controls
      // (all scale weights are positive), even when an interior frame sees more than either endpoint.
      const third = (frame - at) / 3
      extent(motionAt(clip, at, third))
      extent(motionAt(clip, frame, -third))
    }
    previous = pose
    at = frame
    scale = Math.max(scale, pose.scale)
    if (pose.rotation) rotated = true
    if (pose.opacity !== 1) opaque = false
  }
  const from = Math.min(clip.frames - 1, Math.max(0, range.start - clip.start))
  const last = Math.min(clip.frames, range.end - clip.start) - 1
  measure(from)
  if (clip.keyframes) {
    for (const key of clip.keyframes) if (key.frame > from && key.frame < last && visual(key)) measure(key.frame)
    if (last > from) measure(last)
  }
  const side = rotated ? 2 * Math.ceil(Math.hypot(cut.width, cut.height) / 2) : 0
  // A zoom that stays inside an opaque source can sample the moving viewport directly, at the final size.
  const zoom = !lane && !rotated && opaque && scale >= 2 && width <= cut.width + 1e-6 && height <= cut.height + 1e-6
  const w = Math.min(side || cut.width, 2 * Math.ceil(width / 2) + 4)
  const h = Math.min(side || cut.height, 2 * Math.ceil(height / 2) + 4)
  const crop = w < (side || cut.width) || h < (side || cut.height) ? `crop=${w}:${h}:(iw-ow)/2:(ih-oh)/2:exact=1` : undefined
  const oversized = !zoom && (w * h * scale ** 2 > 2 * 7680 * 4320 || Math.max(w, h) * scale > 32768)
  return { side, crop, oversized, zoom }
}

interface Picture {
  clip: PlayedClip
  geometry: ReturnType<typeof framing>
  lane: number
  order: number
  fadeIn: number
  fadeOut: number
  /** Spare source frames shown silently under the next transition, not counted in the main sequence. */
  tail: number
  hold?: boolean
}

const overlap = (clip?: PlayedClip): number =>
  !clip || clip.transition === 'cut' || clip.transition === 'match' || clip.transition === 'fade'
    ? 0
    : Math.min(clip.transitionFrames, clip.frames)

export function picturesOf(cut: PlayedCut, selected: (PlayedClip | Overlay)[], range: Interval): Picture[] {
  // A range selects a contiguous run of the main sequence followed by its visible layers.
  const first = selected.length ? cut.clips.indexOf(selected[0]!) : 0
  return selected.map((clip, order) => {
    if ('lane' in clip) {
      const fadeIn = ['dissolve', 'zoom', 'blur', 'flash'].includes(clip.transition) ? overlap(clip) : fadeFrames(clip)
      return { clip, order, lane: clip.lane, geometry: framing(cut, clip, clip.lane, range), fadeIn, fadeOut: 0, tail: 0 }
    }
    const next = cut.clips[first + order + 1]
    const tail = overlap(next)
    return {
      clip,
      order,
      lane: 0,
      geometry: framing(cut, clip, 0, range),
      fadeIn: fadeFrames(clip, cut.clips[first + order - 1]),
      fadeOut: fadeFrames(next, clip),
      tail,
      hold: tail > 0 && holdsDissolve(clip, cut.fps),
    }
  })
}

export interface ClipInput extends Picture {
  path: string
  audio: boolean
  mono: boolean
  /** End of the file's picture in seconds; zero when unknown. */
  pictureEnd: number
  /** An untagged HD video a player takes for BT.709, where FFmpeg assumes BT.601. */
  hd: boolean
  alpha: boolean
}

interface WindowedInput extends ClipInput {
  from: number
  frames: number
}

interface Part extends Interval {
  offset: number
  frames: number
  read: WindowedInput[]
}

/** Each video decoder keeps some 18 MB at 1080p, even while it is waiting its turn. */
const OPEN_CLIPS = 8

/** Divide at source starts, retaining only inputs that cross each seam. Simultaneous layers must be drawn together. */
export function partsOf(inputs: ClipInput[], range: Interval, maxFrames = Infinity): Part[] {
  const ordered = inputs.toSorted((a, b) => a.clip.start - b.clip.start)
  const count = Math.max(1, Math.ceil(ordered.length / OPEN_CLIPS))
  const ends = new Set([range.end])
  // A lossless sequence is spooled and drained in bounded runs, even for one long shot.
  for (let seam = range.start + maxFrames; seam < range.end; seam += maxFrames) ends.add(seam)
  for (let n = 1; n < count; n++) {
    const seam = ordered[Math.round((n * ordered.length) / count)]!.clip.start
    if (seam > range.start && seam < range.end) ends.add(seam)
  }
  // FFmpeg buffers the entire reverse input, including any footage under the next transition.
  for (const { clip, tail } of ordered) {
    if (clip.source?.kind !== 'video' || !clip.retime?.reverse) continue
    const step = reverseFrames(clip)
    const stop = Math.min(range.end, endOf(clip) + tail)
    for (let seam = Math.max(range.start, clip.start) + step; seam < stop; seam += step) ends.add(seam)
  }
  const parts: Part[] = []
  let start = range.start
  let cursor = 0
  let active: ClipInput[] = []
  for (const end of [...ends].sort((a, b) => a - b)) {
    while (cursor < ordered.length && ordered[cursor]!.clip.start < end) active.push(ordered[cursor++]!)
    // Each held tail needs the preceding composite's last frame. Trace it before dropping expired inputs at the seam.
    let mainStart = start
    for (let i = active.length - 1; i >= 0; i--) {
      const { clip, lane, hold, tail } = active[i]!
      if (lane) continue
      const stop = endOf(clip)
      if (stop > mainStart) continue
      if (!hold || stop + tail <= mainStart) break
      mainStart = stop - 1
    }
    active = active.filter(({ clip, tail, lane }) => endOf(clip) + tail > (lane ? start : mainStart))
    active.sort((a, b) => a.lane - b.lane || a.order - b.order)
    const read = active.map((input) => {
      const { clip, tail } = input
      const from = Math.max(0, (input.lane ? start : mainStart) - clip.start)
      return { ...input, from, frames: Math.min(end - clip.start, clip.frames + tail) - from }
    })
    parts.push({ start, end, offset: start - range.start, frames: end - start, read })
    start = end
  }
  return parts
}

type SourceWindow = Pick<WindowedInput, 'clip' | 'pictureEnd' | 'from' | 'frames'>

/** FFmpeg reverses only the final project frames in each read, never all the decoded frames in a long source. */
export function reverseFrames(clip: PlayedClip): number {
  const { width = 3840, height = 2160 } = clip.source ?? {}
  return Math.max(2, Math.min(32, Math.floor((128 * 1024 ** 2) / (width * height * 2))))
}

/** Seek the earliest sample in a backwards read, and no later than the last picture in a held tail. */
function seekOf({ clip, pictureEnd, from, frames }: SourceWindow, fps: number): number {
  const time = sourceAt(clip, clip.retime?.reverse ? from + frames - 1 : from) / fps
  return Math.max(0, Math.floor(pictureEnd ? Math.min(time, Math.max(0, pictureEnd - 1 / fps)) : Math.min(time, clip.inFrame / fps)))
}

export const inputOf = (input: SourceWindow & { path: string; alpha?: boolean }, { fps }: Pick<PlayedCut, 'fps'>): string[] =>
  input.clip.source!.kind === 'image'
    ? ['-framerate', String(fps), '-i', input.path]
    : [
        // The native VP9 decoder drops WebM's separate alpha bitstream.
        ...(input.alpha ? ['-c:v', 'libvpx-vp9'] : []),
        '-threads',
        '1',
        '-noaccurate_seek',
        '-ss',
        String(seekOf(input, fps)),
        '-i',
        input.path,
      ]

/** Inverse of the integrated speed ramp, in project frames. ld(0) is the distance consumed from the leading edge. */
function rampTime(clip: PlayedClip): string {
  const keys = clip.retime?.curve
  if (!keys) return `ld(0)/${clip.speed}`
  const last = keys.at(-1)!
  let expr = `${last.frame}+(ld(0)-${travel(clip, last.frame)})/${last.speed}`
  for (let i = keys.length - 1; i > 0; i--) {
    const a = keys[i - 1]!
    const b = keys[i]!
    const distance = `(ld(0)-${travel(clip, a.frame)})`
    const slope = (b.speed - a.speed) / (b.frame - a.frame)
    const local = `${a.frame}+2*${distance}/(${a.speed}+sqrt(max(0,${a.speed ** 2}+${2 * slope}*${distance})))`
    expr = `if(lt(ld(0),${travel(clip, b.frame)}),${local},${expr})`
  }
  return `if(lt(ld(0),0),ld(0)/${keys[0]!.speed},${expr})`
}

/** Each film frame takes the last source picture whose time has come, even if it predates the in-point. */
export function videoFrames(input: SourceWindow, fps: number): string[] {
  const { clip, from, frames } = input
  const { reverse, freeze } = clip.retime ?? {}
  const seek = seekOf(input, fps)
  // One millisecond early for WebM's rounded timestamps; trim immediately after sampling to bound both padding and reverse.
  const raw = `((PTS*TB+${seek}-0.001)*${fps}-${sourceStart(clip)})`
  let time: string
  if (freeze) time = raw
  else if (reverse) time = `st(0,${travel(clip, clip.frames)}-${raw});${from + frames}-(${rampTime(clip)})`
  else if (clip.retime?.curve) time = `st(0,${raw});${rampTime(clip)}-${from}`
  else time = `${raw}/${clip.speed}-${from}`
  const filters = [
    'settb=AVTB',
    'tpad=stop_mode=clone:stop=-1',
    `setpts='(${time})/(${fps}*TB)'`,
    `fps=${fps}:start_time=0:round=up`,
    `trim=end_frame=${freeze ? 1 : frames}`,
  ]
  if (freeze && frames > 1) filters.push(`tpad=stop_mode=clone:stop=${frames - 1}`)
  if (reverse && frames > 1) filters.push('reverse', 'setpts=N')
  return filters
}

function gradeFilter(grade: Grade, alpha: boolean): string {
  const matrix = gradeMatrix(grade)
  const rgb = ['r', 'g', 'b']
  // On opaque pictures the constant alpha plane supplies the affine offset to FFmpeg's fast channel mixer.
  if ((!alpha || !matrix[4]) && matrix.every((n) => Math.abs(n) <= 2)) {
    const gains = rgb.flatMap((to, row) =>
      [...rgb, 'a'].map((from, col) => `${to}${from}=${decimal(matrix[row * 5 + (col === 3 ? 4 : col)]!)}`),
    )
    return `colorchannelmixer=${gains.join(':')}`
  }
  // Strong grades exceed the mixer's ±2 range. Clip once, after all channels and the contrast bias have been added.
  const rows = rgb.map((name, row) => {
    const terms = rgb.map((input, col) => `${input}(X,Y)*${decimal(matrix[row * 5 + col]!)}`)
    return `${name}='clip(round(${decimal(255 * matrix[row * 5 + 4]!)}+${terms.join('+')}),0,255)'`
  })
  return `geq=${rows.join(':')}:a='alpha(X,Y)':i=nearest`
}

const layered = ({ lane, clip }: Picture) =>
  !!lane || (clip.blend ?? 'normal') !== 'normal' || !!clip.effects?.some((effect) => !effect.disabled)

/** Size the untransformed picture once for a still. Transparent letterboxing must not cover the lanes below. */
export function clipPictures(input: WindowedInput, cut: PlayedCut, transparent = false): string[] {
  const { clip, hd, alpha } = input
  const image = clip.source!.kind === 'image'
  const filters = image ? [] : videoFrames(input, cut.fps)
  const grade = clip.grade
  const preserve = transparent || layered(input)
  if (alpha && !preserve && !grade) filters.push('format=gbrap', 'premultiply=inplace=1')
  const size = `scale=${cut.width}:${cut.height}`
  const format = preserve ? 'format=yuva420p' : 'format=yuv420p'
  // The scaler's fast arithmetic makes a JPEG or a WebP darker.
  const exact = 'flags=bicubic+accurate_rnd+full_chroma_int'
  const output = `out_color_matrix=bt709:out_range=tv:${exact}`
  const colours = `${hd ? 'in_color_matrix=bt709:' : ''}${grade ? `out_range=full:${exact}` : output}`
  let crop: string | undefined
  if (clip.fit === 'cover') {
    const x = decimal(((clip.panX ?? 0) + 1) / 2)
    const y = decimal(((clip.panY ?? 0) + 1) / 2)
    if (clip.zoom && clip.zoom > 1) {
      const zoom = decimal(clip.zoom)
      filters.push(`crop=iw/${zoom}:ih/${zoom}:(iw-ow)*${x}:(ih-oh)*${y}:exact=1`)
    }
    crop = `crop=${cut.width}:${cut.height}:(iw-ow)*${x}:(ih-oh)*${y}`
  }
  filters.push(`${size}:force_original_aspect_ratio=${crop ? 'increase' : 'decrease'}:${colours}`)
  if (grade) {
    filters.push('format=gbrap')
    if (crop) filters.push(crop)
    filters.push(gradeFilter(grade, alpha || preserve))
    if (alpha && !preserve) filters.push('premultiply=inplace=1')
    filters.push(`scale=iw:ih:${output}`)
  }
  filters.push(format)
  if (!crop) filters.push(`pad=${cut.width}:${cut.height}:(ow-iw)/2:(oh-ih)/2${preserve ? ':color=black@0' : ''}`)
  else if (!grade) filters.push(crop)
  filters.push('setsar=1', 'setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709')
  if (image) filters.push(`fps=${cut.fps}`, `tpad=stop_mode=clone:stop=${input.frames}`, `trim=end_frame=${input.frames}`)
  return filters
}

/** The trim can leave keys beyond the cut. An outgoing transition rolls the source, not its last pose. */
const poseFrame = (input: WindowedInput, clock: string) => (input.tail ? `min(${clock},${input.clip.frames - 1})` : clock)

/** Attach a transformed picture to a backing stream. The backing clock, unlike the source clock, includes the layer's offset. */
function place(graph: string[], input: WindowedInput, cut: PlayedCut, i: number, source: string, base: string, offset?: number): string {
  const { clip, from, lane } = input
  const local = (variable: string) => poseFrame(input, from ? `${variable}+${from}` : variable)
  // Some FFmpeg filters count the first frame as 1. The normalized timestamps all start at zero.
  const clock = local(`round(t*${cut.fps})`)
  const frame = offset ? `${clock}-${offset}` : clock
  const rotation = channel(clip, 'rotation', clock)
  const scale = channel(clip, 'scale', clock)
  const opacity = channel(clip, 'opacity', local(`round(T*${cut.fps})`))
  const filters = ['format=yuva420p']
  if (opacity !== '1') {
    if (Number.isFinite(Number(opacity))) filters.push(`lut=a=val*${opacity}`)
    else {
      // Evaluate only the alpha plane; the colour and the original transparent pixels stay intact.
      filters.push(
        `split[colour${i}][alpha${i}];[alpha${i}]alphaextract,geq=lum='lum(X,Y)*(${opacity})':i=nearest[mask${i}];[colour${i}][mask${i}]alphamerge`,
      )
    }
  }
  const side = input.geometry?.side
  if (side) filters.push(`rotate=angle='(${rotation})*PI/180':ow=${side}:oh=${side}:c=black@0`)
  if (input.geometry?.crop) filters.push(input.geometry.crop)
  if (scale !== '1') filters.push(`scale=w='max(2,2*round(iw*(${scale})/2))':h='max(2,2*round(ih*(${scale})/2))':eval=frame`)
  if (offset) filters.push(`setpts=PTS+${offset}`)
  const slide = lane && (clip.transition === 'push' || clip.transition === 'pull') ? overlap(clip) : 0
  const shift = slide ? `${clip.transition === 'push' ? '+' : '-'}W*clip(1-(${frame})/${slide},0,1)` : ''
  const x = `(W-w)/2+W*(${channel(clip, 'x', frame)})${shift}`
  const y = `(H-h)/2+H*(${channel(clip, 'y', frame)})`
  const timing =
    offset === undefined ? 'shortest=1' : `eof_action=pass:repeatlast=0:enable='between(n,${offset},${offset + input.frames - 1})'`
  graph.push(`[${source}]${filters.join(',')}[layer${i}]`, `[${base}][layer${i}]overlay=x='${x}':y='${y}':${timing}[placed${i}]`)
  return `placed${i}`
}

/** Zoom the finished canvas, not the source rectangle inside the clip. */
function zoomIn(graph: string[], cut: PlayedCut, input: WindowedInput, label: string, i: number) {
  const zoom = `max(1,1.3-0.3*(on+${input.from})/${overlap(input.clip)})`
  graph.push(`[${label}]zoompan=z='${zoom}':x='(iw-iw/zoom)/2':y='(ih-ih/zoom)/2':d=1:s=${cut.width}x${cut.height}:fps=${cut.fps}[in${i}]`)
  return `in${i}`
}

/** The pulse affects the main crossfade as a whole, but never the backing of an overlay. */
function pulse(graph: string[], cut: PlayedCut, input: WindowedInput, label: string, i: number, start: number, transparent = false) {
  const { clip, lane } = input
  if (clip.transition !== 'blur' && clip.transition !== 'flash') return label
  const duration = overlap(clip)
  const enable = `enable='between(n,${start},${start + duration - 1})'`
  const weight = `1-abs(2*(round(T*${cut.fps})-(${start}))/${duration}-1)`
  if (clip.transition === 'blur') {
    const sigma = decimal(0.02 * Math.min(cut.width, cut.height))
    const span = `${decimal(Math.max(start, 0) / cut.fps)}-${decimal((start + duration) / cut.fps)}`
    const name = `gblur@pulse${i}`
    // Animate the radius, not a blend with a fixed blurred copy. Leave a transparent layer's alpha intact.
    graph.push(
      `[${label}]sendcmd=c='${span} [expr] ${name} sigma ${sigma}*(${weight})',${name}=sigma=0:steps=3:planes=7:${enable}[pulse${i}]`,
    )
  } else {
    const white = ['lum', 'cb', 'cr'].map((plane, n) => `${plane}='lerp(${plane}(X,Y),${n ? 128 : 235},${weight})'`)
    if (lane || transparent) white.push("a='alpha(X,Y)'")
    graph.push(`[${label}]geq=${white.join(':')}:i=nearest:${enable}[pulse${i}]`)
  }
  return `pulse${i}`
}

function over(graph: string[], cut: PlayedCut, input: WindowedInput, i: number, source: string, base: string, offset: number) {
  const { clip, from } = input
  const mode = clip.blend ?? 'normal'
  const entrance = from < overlap(clip) ? clip.transition : 'cut'
  const isolated = ['wipe', 'zoom', 'blur', 'flash'].includes(entrance)
  if (!isolated && mode === 'normal') return place(graph, input, cut, i, source, base, offset)
  // A blend or a spatial entrance needs the moving picture in canvas coordinates with its original alpha.
  let label = source
  if (input.geometry || entrance === 'push' || entrance === 'pull') {
    graph.push(`color=black@0:s=${cut.width}x${cut.height}:r=${cut.fps},format=yuva420p[clear${i}]`)
    label = place(graph, input, cut, i, label, `clear${i}`)
  }
  if (entrance === 'wipe') {
    const duration = overlap(clip)
    graph.push(
      `[${label}]split[fill${i}][matte${i}]`,
      `[matte${i}]alphaextract,geq=lum='lum(X,Y)*lt(X,W*(N+${from})/${duration})':i=nearest:enable='lt(n,${duration - from})'[edge${i}]`,
      `[fill${i}][edge${i}]alphamerge[wipe${i}]`,
    )
    label = `wipe${i}`
  } else if (entrance === 'zoom') label = zoomIn(graph, cut, input, label, i)
  else if (isolated) label = pulse(graph, cut, input, label, i, -from)
  if (offset) {
    graph.push(`[${label}]setpts=PTS+${offset}[timed${i}]`)
    label = `timed${i}`
  }
  return blendLayer(graph, base, label, mode, `mix${i}`)
}

/** Split around each adjustment, in stack order. Even an overlap needs only one copy of each layer's filters. */
function adjust(graph: string[], cut: PlayedCut, part: Part, label: string, format: string) {
  if (!cut.adjustments) return label
  for (const [i, layer] of cut.adjustments.entries()) {
    if (layer.disabled || !intersects(layer, part) || !layer.effects.some((effect) => !effect.disabled)) continue
    const start = Math.max(0, layer.start - part.start)
    const end = Math.min(part.frames, endOf(layer) - part.start)
    const before = start > 0
    const after = end < part.frames
    const count = 1 + Number(before) + Number(after)
    const name = `adj${i}`
    if (count > 1) {
      graph.push(`[${label}]split=${count}${before ? `[${name}b]` : ''}[${name}m]${after ? `[${name}a]` : ''}`)
      if (before) graph.push(`[${name}b]trim=end_frame=${start}[${name}before]`)
      if (after) graph.push(`[${name}a]trim=start_frame=${end},setpts=N[${name}after]`)
      label = `${name}m`
    }
    const trim = count > 1 ? `trim=start_frame=${start}:end_frame=${end},setpts=N,` : ''
    graph.push(`[${label}]${trim}format=yuva420p[${name}in]`)
    const result = effectStack(graph, `${name}in`, layer.effects, cut, part.start + start - layer.start, `${name}fx`)
    graph.push(`[${result}]${format}[${name}out]`)
    label = `${name}out`
    if (count > 1) {
      const inputs = `${before ? `[${name}before]` : ''}[${label}]${after ? `[${name}after]` : ''}`
      graph.push(`${inputs}concat=n=${count}:v=1:a=0,settb=1/${cut.fps},setpts=N[${name}]`)
      label = name
    }
  }
  return label
}

export interface Burnt {
  file: string
  /** SRT uses a forced style; an ASS file supplies styles and exact frame times of its own. */
  style?: string
}

/** GB 45438—2025 asks for two seconds from the start of the delivered film. */
const MARK_SECONDS = 3

// Mix coverage-weighted channels, not hidden RGB under transparent pixels. Keep the blend in one colour space.
const associated = 'format=gbrap,premultiply=inplace=1'
const straight = 'format=gbrap,unpremultiply=inplace=1,format=yuva420p'

// Recover straight ink from the premultiplied colours on black before blending over translucent footage.
const ink = ['r', 'g', 'b'].map((c) => `${c}='min(255,${c}(X,Y)*255/max(1,alpha(X,Y)))'`).join(':')

export function pictureOf(
  part: Part,
  cut: PlayedCut,
  encoder: Pick<VideoEncoder, 'upload'> & { alpha?: boolean },
  burn: readonly Burnt[],
  mark: boolean | 'everyFrame',
): string {
  const { read, offset, frames } = part
  const start = read[0]?.lane === 0 ? read[0].clip.start + read[0].from : part.start
  const { width, height, fps } = cut
  const transparent = !!encoder.alpha
  const format = transparent ? 'format=yuva420p' : 'format=yuv420p'
  const background = transparent ? 'black@0' : 'black'
  const black = `color=${background}:s=${width}x${height}:r=${fps},${format},setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709`
  const graph: string[] = []
  const sources = read.map((input, i) => {
    const { clip, lane, from, fadeIn, fadeOut } = input
    graph.push(`[${i}:v]${clipPictures(input, cut, transparent).join(',')}[v${i}]`)
    let source = `v${i}`
    if (clip.effects?.length) source = effectStack(graph, source, clip.effects, cut, from, `fx${i}`)
    if (!transparent && !lane && layered(input)) {
      graph.push(`${black},trim=end_frame=${input.frames}[ground${i}]`)
      source = blendLayer(graph, `ground${i}`, source, clip.blend ?? 'normal', `flat${i}`)
    }
    if (fadeIn || fadeOut) {
      const filters = []
      if (from) filters.push(`setpts=PTS+${from}`)
      const alpha = lane || transparent ? ':alpha=1' : ''
      if (fadeIn) filters.push(`fade=t=in:st=0:d=${decimal(fadeIn / fps)}${alpha}`)
      if (fadeOut) filters.push(`fade=t=out:st=${decimal((clip.frames - fadeOut) / fps)}:d=${decimal(fadeOut / fps)}${alpha}`)
      if (from) filters.push('setpts=PTS-STARTPTS')
      graph.push(`[${source}]${filters.join(',')}[faded${i}]`)
      source = `faded${i}`
    }
    return source
  })
  let label = ''
  let last = start
  for (const [i, input] of read.entries()) {
    const { clip, lane } = input
    if (lane) break
    let current = sources[i]!
    if (input.geometry?.zoom) {
      const frame = poseFrame(input, `on+${input.from}`)
      const zoom = channel(clip, 'scale', frame)
      const x = `iw/2-iw*(0.5+(${channel(clip, 'x', frame)}))/zoom`
      const y = `ih/2-ih*(0.5+(${channel(clip, 'y', frame)}))/zoom`
      graph.push(`[${current}]zoompan=z='${zoom}':x='${x}':y='${y}':d=1:s=${width}x${height}:fps=${fps}[zoom${i}]`)
      current = `zoom${i}`
    } else if (input.geometry) {
      graph.push(`${black}[back${i}]`)
      current = place(graph, input, cut, i, current, `back${i}`)
    }
    last = endOf(clip)
    if (!label) {
      label = current
      continue
    }
    const duration = overlap(clip)
    if (duration) {
      const transition =
        clip.transition === 'push'
          ? 'slideleft'
          : clip.transition === 'pull'
            ? 'slideright'
            : clip.transition === 'wipe'
              ? 'wiperight'
              : 'fade'
      if (read[i - 1]!.hold && clip.start > start) {
        graph.push(`[${label}]trim=end_frame=${clip.start - start},tpad=stop_mode=clone:stop=${duration}[hold${i}]`)
        label = `hold${i}`
      }
      if (clip.transition === 'zoom') current = zoomIn(graph, cut, input, current, i)
      const mixAlpha = transparent && transition === 'fade'
      if (mixAlpha) {
        graph.push(`[${label}]${associated}[outgoing${i}]`, `[${current}]${associated}[incoming${i}]`)
        label = `outgoing${i}`
        current = `incoming${i}`
      }
      // A negative offset resumes an in-progress transition without decoding any earlier frames.
      graph.push(
        `[${label}][${current}]xfade=transition=${transition}:duration=${decimal(duration / fps)}:offset=${decimal((clip.start - start) / fps)}${mixAlpha ? `,${straight}` : ''}[join${i}]`,
      )
    } else {
      // concat counts in microseconds, which xfade does not take; a single frame also needs an explicit duration.
      graph.push(`[${label}][${current}]concat=n=2:v=1:a=0,settb=1/${fps},setpts=N[join${i}]`)
    }
    label = duration ? pulse(graph, cut, input, `join${i}`, i, clip.start - start, transparent) : `join${i}`
  }
  if (!label) graph.push(`${black},trim=end_frame=${frames}[main]`)
  else {
    const filters = [format]
    if (start < part.start) filters.push(`trim=start_frame=${part.start - start}`, 'setpts=N')
    if (last < part.end) filters.push(`tpad=stop=${part.end - last}:color=${background}`)
    graph.push(`[${label}]${filters.join(',')}[main]`)
  }
  label = 'main'
  for (const [i, input] of read.entries()) {
    if (input.lane) label = over(graph, cut, input, i, sources[i]!, label, Math.max(0, input.clip.start - part.start))
  }
  label = adjust(graph, cut, part, label, format)
  if (burn.length) {
    const draw = burn
      .map(({ file, style }) => {
        // ASS times are centiseconds. Giving it one tick per frame keeps even a one-frame title exact at 120 fps.
        const clock = style ? fps : 100
        const subtitles = `subtitles=filename=${file}${style ? `:force_style='${style}'` : ''}`
        return `settb=1/${clock},setpts=N+${offset},${subtitles},settb=1/${fps},setpts=N`
      })
      .join(',')
    if (transparent) {
      // subtitles=alpha=1 can apply opacity twice. On white vs black, any one channel differs by
      // the uncovered fraction of the background, even under overlapping coloured glyphs.
      const paper = (color: string) => `color=${color}:s=${width}x${height}:r=${fps},format=gbrp,trim=end_frame=${frames},${draw}`
      graph.push(
        `${paper('black')},split[inkRgb][inkBlack]`,
        '[inkBlack]extractplanes=r[inkDark]',
        `${paper('white')},extractplanes=r[inkLight]`,
        '[inkLight][inkDark]blend=all_mode=difference,negate[inkAlpha]',
        `[inkRgb][inkAlpha]alphamerge,geq=${ink}:a='alpha(X,Y)':i=nearest,scale=iw:ih:out_color_matrix=bt709:in_range=full:out_range=tv,format=yuva420p[ink]`,
        `[${label}][ink]overlay=alpha=straight:shortest=1[lettered]`,
      )
    } else graph.push(`[${label}]${draw}[lettered]`)
    label = 'lettered'
  }
  const marked = mark === 'everyFrame' ? frames : mark ? MARK_SECONDS * fps - offset : 0
  if (marked > 0) {
    graph.push('movie=mark.png[mark]', `[${label}][mark]overlay=W-w:0:enable='lt(n,${marked})'[marked]`)
    label = 'marked'
  }
  graph.push(
    `[${label}]${transparent ? 'format=yuva420p,scale=iw:ih:in_color_matrix=bt709:in_range=tv:out_range=full,format=rgba' : (encoder.upload?.filter ?? 'null')}[picture]`,
  )
  return graph.join(';')
}
