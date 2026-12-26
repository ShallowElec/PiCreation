import { readImage, type Result } from '@picreation/kernel/shared/image'
import { editFrames, type StudioMedia } from '@picreation/kernel/shared/studio'
import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState, type SyntheticEvent } from 'react'
import { Play, Sound } from '../../icons'
import { useStore, type Store } from '../../store'
import { MediaPicker, mediaUrl, type EditorProps } from './fields'
import { FrameBar } from './TrackEditor'
import './filmEditors.css'

type Edit = EditorProps<'videoEdit'>['spec']
type Remake = EditorProps<'remake'>['spec']
type MediaEvent = SyntheticEvent<HTMLMediaElement>

/** Match fps=24:round=near, including ties and the final partial frame. Never expose synthetic tail frames as pins. */
export function sampleTime(frame: number, fps: number, duration: number) {
  return Math.max(0, Math.min(duration, (frame + 0.5) / fps) - 0.000001)
}

export function useClip(source: StudioMedia, timeline = source, initial = 0) {
  const player = useRef<HTMLMediaElement>(null)
  const ref = useCallback((element: HTMLMediaElement | null) => {
    player.current = element
  }, [])
  const duration = source.duration ?? 0
  const rate = timeline.fps ?? 0
  const last = Math.max(0, Math.round((timeline.duration ?? 0) * rate) - 1)
  const sample = (frame: number) => sampleTime(frame, rate, duration)
  const [time, move] = useState(() => (timeline === source ? 0 : sample(initial)))
  const [playing, play] = useState(false)
  const [muted, mute] = useState(false)
  const [status, report] = useState<'loading' | 'ready' | 'error'>('loading')
  const [failure, fail] = useState(false)
  const frameAt = (seconds: number) => Math.min(last, Math.floor(seconds * rate))
  const seek = (seconds: number) => {
    const el = player.current
    el?.pause()
    play(false)
    move(seconds)
    if (el?.readyState && !el.error && el.currentTime !== seconds) {
      report('loading')
      el.currentTime = seconds
    }
  }
  const toFrame = (n: number) => seek(sample(n))
  const toggle = () => {
    const el = player.current
    if (!el) return
    if (playing) {
      if (timeline !== source) toFrame(frameAt(el.currentTime))
      else seek(el.currentTime)
    } else {
      fail(false)
      if (el.ended || el.currentTime >= duration) el.currentTime = 0
      void el.play().catch(() => fail(true))
    }
  }
  const decoded = ({ currentTarget: el }: MediaEvent) => {
    if (!el.seeking) report('ready')
  }
  const events = {
    ref,
    muted,
    src: mediaUrl(source.asset),
    onLoadedMetadata: ({ currentTarget: el }: MediaEvent) => {
      if (time) el.currentTime = time
    },
    onLoadedData: decoded,
    onSeeked: decoded,
    onError: () => report('error'),
    onPlay: () => play(true),
    onPause: () => play(false),
    onTimeUpdate: ({ currentTarget: el }: MediaEvent) => {
      if (!el.paused && !el.seeking) move(Math.min(el.currentTime, duration))
    },
    onEnded: () => (timeline === source ? move(duration) : toFrame(last)),
  }
  return {
    source,
    timeline,
    player,
    events,
    playing,
    toggle,
    muted,
    mute,
    time,
    duration,
    seek,
    frame: frameAt(time),
    toFrame,
    status,
    failure,
  }
}

/** A still pinned to a time, or a second video following the source. During playback only correct visible drift. */
export function FilmFrame({
  source,
  time,
  label,
  playing = false,
  filter,
}: {
  source: StudioMedia
  time: number
  label: string
  playing?: boolean
  filter?: string | undefined
}) {
  const video = useRef<HTMLVideoElement>(null)
  const [status, report] = useState<'loading' | 'ready' | 'error'>('loading')
  const follow = useCallback(() => {
    const el = video.current
    if (!el?.readyState || el.error) return
    if (!playing) el.pause()
    if (Math.abs(el.currentTime - time) > (playing ? 0.08 : 0.0001)) {
      if (!playing) report('loading')
      el.currentTime = time
    }
    if (playing && el.paused && !el.ended) void el.play().catch(() => report('error'))
  }, [time, playing])
  useLayoutEffect(follow, [follow])
  const decoded = ({ currentTarget: el }: MediaEvent) => {
    if (!el.seeking) report('ready')
  }
  const common = {
    src: mediaUrl(source.asset),
    style: { filter, visibility: status === 'ready' ? ('visible' as const) : ('hidden' as const) },
    onError: () => report('error'),
  }
  return (
    <>
      {source.kind === 'video' ? (
        <video
          {...common}
          ref={video}
          muted
          playsInline
          preload="auto"
          aria-label={label}
          onLoadedMetadata={follow}
          onLoadedData={decoded}
          onSeeked={decoded}
        />
      ) : (
        <img {...common} alt={label} draggable={false} onLoad={() => report('ready')} />
      )}
      {status !== 'ready' && (
        <span className="studio-frame-note" role={status === 'error' ? 'alert' : 'status'}>
          {status === 'error' ? `${label}无法读取` : `正在读取${label}…`}
        </span>
      )}
    </>
  )
}

/** The mask is a greyscale movie, not its poster. Specify radii relative to the displayed source, not CSS pixels. */
function MaskFilter({
  id,
  mask,
  settings,
  monochrome,
}: {
  id: string
  mask: StudioMedia
  settings: Edit | undefined
  monochrome: boolean
}) {
  const { invert, grow, feather } = settings ?? { invert: false, grow: 0, feather: 0 }
  const radius = (n: number) => `${n / mask.width} ${n / mask.height}`
  return (
    <svg width="0" height="0" aria-hidden="true">
      <filter id={id} x="0" y="0" width="1" height="1" primitiveUnits="objectBoundingBox" colorInterpolationFilters="sRGB">
        <feColorMatrix values={`0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  ${invert ? '-0.299 -0.587 -0.114 0 1' : '0.299 0.587 0.114 0 0'}`} />
        {grow > 0 && <feMorphology operator="dilate" radius={radius(grow)} />}
        {feather > 0 && <feGaussianBlur stdDeviation={radius(feather)} edgeMode="duplicate" />}
        <feColorMatrix
          values={
            monochrome
              ? '0 0 0 1 0  0 0 0 1 0  0 0 0 1 0  0 0 0 0 1'
              : settings
                ? '0 0 0 0 0.24  0 0 0 0 0.94  0 0 0 0 0.8  0 0 0 0.55 0'
                : '0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 -1 1'
          }
        />
      </filter>
    </svg>
  )
}

export function FilmPreview({
  clip,
  mask,
  settings,
  frames = true,
  edited,
}: {
  clip: ReturnType<typeof useClip>
  mask?: StudioMedia | undefined
  settings?: Edit
  frames?: boolean
  edited?: StudioMedia | undefined
}) {
  const { source, time, duration, playing, muted, status } = clip
  const [view, choose] = useState<'original' | 'mask' | 'result'>('result')
  const [compare, show] = useState(false)
  const id = useId()
  const visible = mask && view !== 'original'
  const first = visible && !settings && mask.kind === 'image'
  const picture = source.kind === 'video'
  return (
    <>
      <div className="layout-tools" role="group" aria-label="预览控制">
        <button type="button" aria-label={playing ? '暂停原片' : '播放原片'} disabled={status === 'error'} onClick={clip.toggle}>
          <Play playing={playing} />
        </button>
        <button type="button" aria-label={muted ? '打开声音' : '静音'} onClick={() => clip.mute(!muted)}>
          <Sound on={!muted} />
        </button>
        {mask && (
          <>
            <button type="button" aria-pressed={view === 'original'} onClick={() => choose('original')}>
              原片
            </button>
            <button type="button" aria-pressed={view === 'result'} onClick={() => choose('result')}>
              {settings ? '叠加选区' : '提取主体'}
            </button>
            <button type="button" aria-pressed={view === 'mask'} onClick={() => choose('mask')}>
              黑白蒙版
            </button>
          </>
        )}
        {edited && !playing && (
          <button type="button" aria-pressed={compare} onClick={() => show(!compare)}>
            查看修改图
          </button>
        )}
        <small>
          {time.toFixed(2)} / {duration.toFixed(2)} 秒
        </small>
      </div>
      {picture ? (
        <div className="studio-surface">
          <div
            className="studio-surface-board film-screen"
            style={{ width: `min(100cqw, ${(100 * source.width) / source.height}cqh)`, aspectRatio: `${source.width} / ${source.height}` }}
          >
            <video {...clip.events} playsInline preload="auto" aria-label="原片画面" />
            {first && <FilmFrame source={source} label="原片首帧" time={0} />}
            {visible && (
              <>
                <MaskFilter id={id} mask={mask} settings={settings} monochrome={view === 'mask'} />
                <FilmFrame key={mask.asset} source={mask} label="蒙版画面" filter={`url(#${id})`} time={time} playing={playing} />
              </>
            )}
            {edited && !playing && compare && <FilmFrame key={edited.asset} source={edited} time={0} label="修改图" />}
            {status === 'loading' && (
              <span className="studio-frame-note" role="status">
                正在读取原片…
              </span>
            )}
          </div>
          {first && <span className="film-first">仅取首帧</span>}
        </div>
      ) : (
        <audio {...clip.events} aria-label="原始音频" preload="auto" />
      )}
      {status === 'error' || clip.failure ? <small role="alert">原素材无法播放，请检查格式或重新导入。</small> : null}
      {frames && <FrameBar source={clip.timeline} frame={clip.frame} seek={clip.toFrame} />}
    </>
  )
}

export function MaskPicker({
  store,
  mask,
  result,
  pick,
}: {
  store: Store
  mask: StudioMedia | undefined
  result: Result | undefined
  pick(mask?: StudioMedia): void
}) {
  const nodes = useStore(store, (s) => s.doc.nodes)
  const tracked = useMemo(() => {
    const list = new Map<string, { name: string; file: StudioMedia }>()
    const add = (file: StudioMedia, name: string) => {
      if (!list.has(file.asset)) list.set(file.asset, { name, file })
    }
    if (result?.tracking) add(result.tracking.mask, '当前结果')
    for (const node of Object.values(nodes)) {
      const picture = readImage(node)
      picture?.results.forEach((r, i) => {
        if (r.tracking) add(r.tracking.mask, `${picture.name} · 结果 ${i + 1}`)
      })
    }
    return list
  }, [nodes, result])
  return (
    <>
      {tracked.size > 0 && (
        <select
          aria-label="复用追踪蒙版"
          value={mask && tracked.has(mask.asset) ? mask.asset : ''}
          onChange={(e) => pick(tracked.get(e.target.value)!.file)}
        >
          <option value="" disabled>
            复用追踪蒙版
          </option>
          {Array.from(tracked, ([asset, { name }]) => (
            <option key={asset} value={asset}>
              {name}
            </option>
          ))}
        </select>
      )}
      <div className="studio-picture-row">
        <MediaPicker store={store} kinds={['video', 'image']} label={mask ? '更换蒙版' : '选择蒙版'} onPick={pick} />
        {mask && (
          <button type="button" className="btn" onClick={() => pick()}>
            移除蒙版
          </button>
        )}
      </div>
      {mask && (
        <small>
          {mask.kind === 'image' ? '静态' : '动态'}蒙版 · {mask.width} × {mask.height}
          {mask.duration ? ` · ${+mask.duration.toFixed(3)} 秒` : ''}
        </small>
      )}
    </>
  )
}

export function FilmFormat({ source, spec, change }: { source: StudioMedia; spec: Edit | Remake; change(conform: boolean): void }) {
  const { width, height, duration = 0, fps = 0 } = source
  const count = editFrames(duration, true)
  const pad = (n: number) => 32 * Math.ceil(n / 32)
  const extra = 5 + 17 * Math.max(0, Math.ceil((count - 5) / 17)) - count
  const dub = spec.kind === 'videoEdit' && spec.mode === 'dub'
  const license = spec.kind === 'videoEdit' ? 'MiniMaxAI/MiniMax-H3' : 'Viggle/Viggle-Remake'
  return (
    <section>
      <strong>
        原片 · {width} × {height} · {+fps.toFixed(3)} 帧/秒
      </strong>
      <label className="studio-picture-row">
        <input type="checkbox" aria-label="适配非标准片段" checked={!!spec.conform} onChange={(e) => change(e.target.checked)} />
        适配非标准片段
      </label>
      {Math.min(width, height) < 64 || Math.max(width, height) > 4096 || duration > 27.125 || fps > 60 ? (
        <small role="alert">请使用宽高 64–4096 像素、最长 27.125 秒、最高 60 帧/秒的原片。</small>
      ) : spec.conform ? (
        <small>
          推理时按 24 帧/秒重采样，可能跳帧或重复帧。补边至 {pad(width)} × {pad(height)}，片尾补 {extra} 帧。
        </small>
      ) : (
        <small>原生要求恒定 24 帧/秒，宽高均为 32 的倍数，总帧数为 5 + 17 × 整数（5–651）。</small>
      )}
      <small>{dub ? '仅替换音轨，原视频流不改动。' : '输出保留原尺寸、时长、帧率和原声。'}</small>
      <small>
        <a className="link" href={`https://huggingface.co/${license}/blob/main/LICENSE`} target="_blank" rel="noreferrer">
          MiniMax H3 社区许可
        </a>
        不覆盖欧盟、英国、韩国和美国，限制也适用于输出。请核对授权后自行导入权重。
      </small>
    </section>
  )
}
