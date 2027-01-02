import { assetUrl } from '@picreation/kernel/shared/api'
import { clipAt, type PlayedClip, type PlayedCut } from '@picreation/kernel/shared/timeline'
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject, type SyntheticEvent } from 'react'
import { ArrowBack, ArrowForward, BeforeAfter, Compare, Headphones, Sort } from '../icons'
import { stillUrl } from '../storyboard/shotPresentation'
import { Monitor, type MonitorProps } from './Monitor'
import { visualSource } from './playback'
import { pictureFit } from './previewCanvas'
import './proofStage.css'

type LoadState = 'loading' | 'ready' | 'failed'
interface Props extends Pick<MonitorProps, 'cut' | 'frame' | 'playing' | 'onSeek' | 'onPause'> {
  alternative: PlayedCut | undefined
  index: number
  viewing: boolean
  trial: boolean
  onJump(frame: number): void
  onReturn(): void
  text: string
  sound: string
  note: string
  reference: number
  onLoad(state: LoadState): void
}

const shotNumber = (index: number) => String(index + 1).padStart(2, '0')
const nameOf = (clip: PlayedClip) => (clip.source ? clip.source.name.trim() || clip.name || '未命名素材' : '待补画面')

function seek(player: HTMLVideoElement | null, clip: PlayedClip, frame: number, fps: number) {
  if (!player?.readyState) return
  const { time } = visualSource({ clip, start: clip.start }, frame, fps, player.duration)
  if (Math.abs(player.currentTime - time) > 0.00001) player.currentTime = time
}

interface PictureProps {
  clip: PlayedClip
  video: RefObject<HTMLVideoElement | null>
  align(event: SyntheticEvent<HTMLVideoElement>): void
  onLoad?: Props['onLoad']
}

function Still({ clip, video, align, onLoad }: PictureProps) {
  const { source } = clip
  const [state, setState] = useState<LoadState>('loading')
  useLayoutEffect(() => onLoad?.(state), [state, onLoad])

  if (!source || source.kind === 'audio') return <div className="proof-layer">待补画面</div>
  const name = nameOf(clip)
  const src = assetUrl(source.asset)
  const { cover, x, y, zoom } = pictureFit(clip)
  const fit = { '--proof-fit': cover ? 'cover' : 'contain', '--proof-anchor': `${x * 100}% ${y * 100}%`, '--proof-zoom': zoom }
  const failed = () => setState('failed')
  const ready = () => {
    if (!video.current?.seeking) setState('ready')
  }
  return (
    <div className="proof-layer" style={fit as CSSProperties} aria-busy={state === 'loading'}>
      {state === 'loading' && '正在读取画面…'}
      {state === 'failed' ? (
        <span role="alert">
          「{name}」{source.kind === 'image' ? '图片未加载' : '视频无法读取'}，请检查源文件
        </span>
      ) : source.kind === 'image' ? (
        <img src={src} alt={name} draggable={false} onLoad={ready} onError={failed} />
      ) : (
        <video
          ref={video}
          src={src}
          aria-label={name}
          muted
          playsInline
          preload="auto"
          onLoadedMetadata={align}
          onLoadedData={ready}
          onSeeked={(event) => {
            ready()
            align(event)
          }}
          onError={failed}
        />
      )}
    </div>
  )
}

function Identity({ label, clip }: { label: string; clip: PlayedClip }) {
  const name = nameOf(clip)
  return (
    <span className="proof-name">
      <small>{label}</small>
      <b data-tip={name}>{name}</b>
    </span>
  )
}

export function ProofStage({
  cut,
  alternative,
  index,
  frame,
  viewing,
  trial,
  playing,
  onSeek,
  onPause,
  onJump,
  onReturn,
  text,
  sound,
  note,
  reference,
  onLoad,
}: Props) {
  const [split, setSplit] = useState(50)
  const [paired, setPaired] = useState(false)
  const { clips } = cut
  const current = clips[index]!
  const candidate = alternative?.clips[index]
  const compare = !viewing && alternative
  const left = useRef<HTMLVideoElement>(null)
  const right = useRef<HTMLVideoElement>(null)
  const queued = useRef(false)
  // Neither picture free-runs with the soundtrack. If one decoder is busy, send both the latest frame when it catches up.
  const align = useCallback(
    (event?: SyntheticEvent<HTMLVideoElement>) => {
      if (!compare || !candidate || (event?.type === 'seeked' && !queued.current)) return
      queued.current = !!(left.current?.seeking || right.current?.seeking)
      if (queued.current) return
      seek(left.current, current, frame, cut.fps)
      seek(right.current, candidate, frame, compare.fps)
    },
    [compare, candidate, current, frame, cut.fps],
  )
  useLayoutEffect(align, [align])
  const wipe = !!current.source && !paired
  const played = trial && alternative ? alternative : cut
  const visible = viewing ? clipAt(played.clips, frame) : current
  const at = useMemo(
    () => (viewing ? (visible ? played.clips.indexOf(visible) : clips.length) : index),
    [viewing, visible, played, clips, index],
  )
  const last = clips.length - 1
  const jump = clips[reference]
  const destination = reference === last ? '结尾' : reference === 0 ? '片头' : `第 ${reference + 1} 镜`
  const wing = (previous: boolean) => {
    if (!last) return null
    const position = previous ? (at ? at - 1 : last) : at >= last ? 0 : at + 1
    const label = previous ? (at ? '前一镜' : '看片尾') : at >= last ? '看片头' : '后一镜'
    const clip = (viewing ? played : cut).clips[position]!
    const src = clip.source && stillUrl(clip.source)
    return (
      <button type="button" className="proof-wing" onClick={() => onJump(clip.start)} data-tip={nameOf(clip)}>
        {src && <img src={src} alt="" draggable={false} />}
        {previous && <ArrowBack />}
        <span>
          <small>
            {label} / {shotNumber(position)}
          </small>
          <b>{nameOf(clip)}</b>
        </span>
        {!previous && <ArrowForward />}
      </button>
    )
  }

  return (
    <section className="take-stage" aria-label="画面监看">
      <div className="proof-cinema">
        {wing(true)}
        <div
          className="proof-screen"
          onErrorCapture={({ target }) => {
            if (!viewing && !playing) return
            onPause()
            if (
              (trial || !viewing) &&
              candidate?.source &&
              target instanceof Element &&
              target.getAttribute('src') === assetUrl(candidate.source.asset)
            ) {
              onLoad('failed')
            }
          }}
        >
          {compare && candidate ? (
            <div className="proof-images">
              <div
                className="proof-frame"
                data-wipe={wipe}
                style={{ '--proof-split': `${split}%`, '--film-aspect': `${cut.width} / ${cut.height}` } as CSSProperties}
              >
                <Still key={`${current.id}:${current.source?.asset}`} clip={current} video={left} align={align} />
                <Still key={`${candidate.id}:${candidate.source?.asset}`} clip={candidate} video={right} align={align} onLoad={onLoad} />
                {playing && <Monitor cut={played} timebase={cut} frame={frame} playing audioOnly onSeek={onSeek} onPause={onPause} />}
                {wipe && (
                  <>
                    <input
                      type="range"
                      aria-label="在用与备选的分割线"
                      aria-valuetext={`在用 ${split}%，备选 ${100 - split}%`}
                      min={0}
                      max={100}
                      value={split}
                      onChange={(event) => setSplit(event.currentTarget.valueAsNumber)}
                      onDoubleClick={() => setSplit(50)}
                    />
                    <span className="proof-seam" aria-hidden="true">
                      <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" strokeWidth={1.7}>
                        <path d="m9 8-4 4 4 4m6-8 4 4-4 4" />
                      </svg>
                    </span>
                  </>
                )}
              </div>
            </div>
          ) : (
            <Monitor cut={played} frame={frame} playing={playing} passive={!viewing} onSeek={onSeek} onPause={onPause} />
          )}
          <div className="proof-readout">
            {compare && candidate ? (
              <>
                <Identity label="在用" clip={current} />
                {current.source && (
                  <div className="proof-modes" role="group" aria-label="对比方式">
                    <button type="button" aria-pressed={!paired} onClick={() => setPaired(false)}>
                      <BeforeAfter />
                      滑动对比
                    </button>
                    <button type="button" aria-pressed={paired} onClick={() => setPaired(true)}>
                      <Compare />
                      并排
                    </button>
                  </div>
                )}
                <Identity label="备选" clip={candidate} />
              </>
            ) : visible ? (
              <Identity label={`第 ${shotNumber(at)} 镜 · ${at === index && trial && candidate ? '预览备选' : '在用'}`} clip={visible} />
            ) : (
              '主画面已结束'
            )}
          </div>
        </div>
        {wing(false)}
      </div>
      <div className="proof-cue">
        <small>{text.trim() ? '原文' : '片段'}</small>
        <span className="proof-text">{text.trim() || visible?.name || visible?.source?.name || cut.name}</span>
        {sound && (
          <span className="proof-sound" data-tip={sound}>
            <Headphones />
            {sound}
          </span>
        )}
        <span className="proof-note" data-tip={note}>
          {note}
        </span>
        {(viewing || (jump && reference !== index)) && (
          <button type="button" onClick={viewing ? onReturn : () => onJump(jump!.start)}>
            <Sort />
            {viewing ? '返回对比' : `对照${destination}`}
          </button>
        )}
      </div>
    </section>
  )
}
