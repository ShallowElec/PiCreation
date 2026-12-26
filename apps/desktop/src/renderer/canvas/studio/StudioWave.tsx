import type { StudioMedia } from '@picreation/kernel/shared/studio'
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import { mediaUrl, type EditorProps } from './fields'
import './studioWave.css'

type Anchor = EditorProps<'separate'>['spec']['anchors'][number]
export type Span = [number, number]
const bars = 512
const byteLimit = 256 * 2 ** 20

/** Include both sides of a stereo recording. Shorter soundtracks leave silence at the end of the video. */
export function wavePath(audio: Pick<AudioBuffer, 'getChannelData' | 'numberOfChannels' | 'sampleRate' | 'duration'>, seconds: number) {
  const peaks = new Float32Array(bars)
  const step = ((seconds || audio.duration) * audio.sampleRate) / bars
  let max = 0
  for (let channel = 0; channel < audio.numberOfChannels; channel++) {
    const data = audio.getChannelData(channel)
    let point = 0
    for (let i = 0; i < bars; i++) {
      const until = Math.min(data.length, Math.round((i + 1) * step))
      let peak = peaks[i]!
      while (point < until) peak = Math.max(peak, Math.abs(data[point++]!))
      max = Math.max(max, peak)
      peaks[i] = peak
    }
  }
  let path = ''
  if (max)
    peaks.forEach((peak, i) => {
      const height = Math.round((peak / max) * 30)
      if (height) path += `M${i + 0.5} ${32 - height}V${32 + height}`
    })
  return path
}

/** Like the film timeline, don't buffer large videos. Only the tiny display path survives decoding. */
async function decode(asset: string, duration: number, kind: StudioMedia['kind'], signal: AbortSignal) {
  if (!duration || duration > (kind === 'audio' ? 300 : 60) || typeof AudioContext === 'undefined') return null
  const response = await fetch(mediaUrl(asset), { signal })
  const size = Number(response.headers.get('content-length'))
  if (!response.ok || !size || size > byteLimit) {
    await response.body?.cancel()
    return null
  }
  const bytes = await response.arrayBuffer()
  if (signal.aborted) return null
  const context = new AudioContext({ sampleRate: 16000 })
  try {
    const audio = await context.decodeAudioData(bytes)
    return signal.aborted ? null : wavePath(audio, duration)
  } finally {
    await context.close()
  }
}

interface Props {
  source: StudioMedia
  time?: number
  anchors?: Anchor[]
  seek?(seconds: number): void
  select?(span: Span): void
  positive?: boolean
}

export function StudioWave({ source, time = 0, anchors, seek, select, positive = true }: Props) {
  const { asset, kind, duration = 0 } = source
  const [wave, show] = useState<string | null>()
  const [draft, draw] = useState<Span>()
  const drag = useRef<{ id: number; x: number; start: number } | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    const done = (path: string | null) => {
      if (!controller.signal.aborted) show(path)
    }
    show(undefined)
    void decode(asset, duration, kind, controller.signal).then(done, () => done(null))
    return () => controller.abort()
  }, [asset, duration, kind])
  const cancel = () => {
    drag.current = null
    draw(undefined)
  }
  useLayoutEffect(cancel, [asset, anchors, positive])
  const active = !!seek && !!duration
  const bound = (value: number) => Math.min(duration, Math.max(0, Math.round(value * 1000) / 1000))
  const percent = (value: number) => `${duration ? (100 * value) / duration : 0}%`
  const at = (e: PointerEvent) => {
    const rect = e.currentTarget.getBoundingClientRect()
    return bound(((e.clientX - rect.left) * duration) / rect.width)
  }
  const mark = (a: number, b: number) => {
    cancel()
    if (a === b || !select) seek?.(b)
    else select([Math.min(a, b), Math.max(a, b)])
  }
  return (
    <div
      className="studio-wave"
      role={active ? 'slider' : 'img'}
      aria-label="声音波形"
      aria-description={active ? (select ? '左右键定位，按回车标记起点，再按回车确认终点，Esc 取消' : '拖动或按左右键定位') : undefined}
      tabIndex={active ? 0 : undefined}
      aria-valuemin={active ? 0 : undefined}
      aria-valuemax={active ? duration : undefined}
      aria-valuenow={active ? time : undefined}
      aria-valuetext={active ? `${time.toFixed(3)} 秒` : undefined}
      onPointerDown={(e) => {
        if (!active || !e.isPrimary || e.button || drag.current) return
        e.currentTarget.focus({ preventScroll: true })
        e.currentTarget.setPointerCapture(e.pointerId)
        const start = at(e)
        drag.current = { id: e.pointerId, x: e.clientX, start }
        if (select) draw([start, start])
        seek(start)
      }}
      onPointerMove={(e) => {
        const g = drag.current
        if (g?.id !== e.pointerId) return
        if (select) draw([g.start, at(e)])
        else seek?.(at(e))
      }}
      onPointerUp={(e) => {
        const g = drag.current
        if (g?.id === e.pointerId) mark(g.start, Math.abs(e.clientX - g.x) < 2 ? g.start : at(e))
      }}
      onPointerCancel={cancel}
      onLostPointerCapture={(e) => {
        if (drag.current?.id === e.pointerId) cancel()
      }}
      onKeyDown={(e) => {
        if (!active || drag.current || e.metaKey || e.ctrlKey || e.altKey) return
        const step = e.shiftKey ? 1 : 0.04
        if (e.key === 'Escape' && draft) cancel()
        else if (select && e.key === 'Enter' && !e.repeat) {
          if (draft) mark(draft[0], draft[1])
          else {
            seek(time)
            draw([time, time])
          }
        } else {
          const direction = Number(e.key === 'ArrowRight') - Number(e.key === 'ArrowLeft')
          if (!direction && e.key !== 'Home' && e.key !== 'End') return
          const next = e.key === 'Home' ? 0 : e.key === 'End' ? duration : bound(time + direction * step)
          seek(next)
          if (draft) draw([draft[0], next])
        }
        e.preventDefault()
        e.stopPropagation()
      }}
    >
      {wave ? (
        <svg viewBox={`0 0 ${bars} 64`} preserveAspectRatio="none" aria-hidden="true">
          <path d={wave} />
        </svg>
      ) : (
        <span>
          {wave === undefined
            ? '正在读取波形…'
            : wave === ''
              ? '静音'
              : active
                ? `无法解码波形，仍可按时间${select ? '选区' : '定位'}`
                : '无法解码波形'}
        </span>
      )}
      {anchors?.map(({ start, end, positive }, i) => (
        <i key={i} data-positive={positive} style={{ left: percent(start), width: percent(end - start) }}>
          {positive ? '+' : '−'}
          {i + 1}
        </i>
      ))}
      {draft && (
        <i
          className="drawing"
          data-positive={positive}
          style={{ left: percent(Math.min(...draft)), width: percent(Math.abs(draft[0] - draft[1])) }}
        />
      )}
      {(active || time > 0) && <b style={{ left: percent(time) }} />}
      {draft && (
        <output>
          {Math.min(...draft).toFixed(3)} – {Math.max(...draft).toFixed(3)} 秒
        </output>
      )}
    </div>
  )
}

export function CueInputs({ span, duration, label, set }: { span: Span; duration: number; label: string; set(span: Span): void }) {
  return (
    <div className="studio-cue">
      {(['起点', '终点'] as const).map((name, i) => (
        <label key={name}>
          {name}
          <input
            type="number"
            min={0}
            max={duration}
            step={0.001}
            aria-label={`${label}${name}（秒）`}
            aria-invalid={span[0] < 0 || span[0] >= span[1] || span[1] > duration}
            value={span[i]}
            onChange={(e) => {
              const value = Number(e.target.value)
              set(i ? [span[0], value] : [value, span[1]])
            }}
          />
        </label>
      ))}
      秒
    </div>
  )
}
