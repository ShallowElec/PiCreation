import { assetUrl } from '@picreation/kernel/shared/api'
import { lengthText } from '@picreation/kernel/shared/shotLength'
import type { PlayedClip, PlayedCut } from '@picreation/kernel/shared/timeline'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Check, Minus, Play, Plus } from '../icons'
import { stillUrl } from '../storyboard/shotPresentation'
import { timecode } from './assemble'
import { timelineRulerTime } from './Timeline'
import './proofControls.css'

interface Props {
  cut: PlayedCut
  index: number
  frame: number
  length: number
  hasTake: boolean
  trial: boolean
  viewing: boolean
  playing: boolean
  context: boolean
  block: string | undefined
  problem: string | undefined
  /** Why nothing can be played yet. */
  wait: string | undefined
  onSelect: (id: string) => void
  onTrial: (trial: boolean) => void
  onJump: (frame: number) => void
  onPlay: () => void
  onStart: () => void
  onContext: () => void
  onLength: (delta: number) => void
  onUse: () => void
}

function Cells({ clip, fps, width }: { clip: PlayedClip; fps: number; width: number }) {
  const [failed, setFailed] = useState(false)
  const { source } = clip
  if (!source || source.kind === 'audio') return '待补画面'
  if (failed) return '画面未加载'
  const still = stillUrl(source)
  if (!still)
    return (
      <video
        muted
        playsInline
        preload="metadata"
        src={assetUrl(source.asset)}
        onLoadedMetadata={(event) => {
          event.currentTarget.currentTime = clip.inFrame / fps || 0.001
        }}
        onError={() => setFailed(true)}
      />
    )
  const count = width < 160 ? 1 : Math.min(Math.ceil(clip.frames / fps), Math.floor(width / 60))
  return Array.from({ length: count }, (_, i) => <img key={i} src={still} alt="" draggable={false} onError={() => setFailed(true)} />)
}

function Reel({ cut, index, frame, length, hasTake, trial, viewing, playing, problem, onSelect, onJump, onPlay }: Props) {
  const { clips, fps } = cut
  const reel = useRef<HTMLDivElement>(null)
  const chosen = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => chosen.current?.focus({ preventScroll: true }), [])
  const [width, setWidth] = useState(960)
  const [page, setPage] = useState(0)
  useLayoutEffect(() => {
    const node = reel.current!
    const measure = () => {
      const size = node.clientWidth || 960
      setWidth(size)
      setPage(Math.floor(node.scrollLeft / size))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  // Keep short shots clickable without exceeding the browser's layout width on long, frame-accurate cuts.
  const shortest = useMemo(() => clips.reduce((min, clip) => Math.min(min, clip.frames), Infinity), [clips])
  const pixels = Math.min(16_000_000, Math.max(width, (length * 22) / fps, (length * 54) / shortest))
  const scale = pixels / length
  const cursor = frame * scale
  useLayoutEffect(() => {
    const node = reel.current!
    if (pixels <= width) return
    const start = node.scrollLeft
    if (cursor < start || cursor >= start + width) {
      node.scrollLeft = cursor - width / 3
      setPage(Math.floor(node.scrollLeft / width))
    }
  }, [cursor, pixels, width])

  // Keep every button in the tab order. Only draw ticks and decode media near the visible page.
  const left = (page - 1) * width
  const right = (page + 2) * width
  const unit = fps * Math.ceil(22 / (fps * scale))
  const ticks = useMemo(() => {
    const labels = []
    const step = 2 * unit
    for (let at = Math.max(0, Math.ceil(left / (step * scale))) * step; at < length && at * scale < right; at += step) {
      labels.push(
        <span key={at} style={{ left: at * scale }}>
          {timelineRulerTime(at, fps)}
        </span>,
      )
    }
    return labels
  }, [fps, left, length, right, scale, unit])
  const trying = hasTake && trial && viewing && !problem
  const shots = useMemo(
    () =>
      clips.map((clip, i) => {
        const x = clip.start * scale
        const size = clip.frames * scale
        const name = clip.source?.name || clip.name
        const badge = i === index && trying
        const label = `第 ${i + 1} 镜，${name}，${clip.frames} 帧${badge ? '，试播备选' : ''}`
        return (
          <button
            key={clip.id}
            ref={i === index ? chosen : undefined}
            type="button"
            className="take-clip"
            data-clip={clip.id}
            data-tip={label}
            aria-label={label}
            aria-pressed={i === index}
            style={{ left: x, width: size }}
          >
            <span className="take-strip" style={{ maxWidth: width }}>
              <span className="take-cells" aria-hidden="true">
                {x < right && x + size > left && (
                  <Cells key={clip.source?.poster ?? clip.source?.asset} clip={clip} fps={fps} width={Math.min(width, size)} />
                )}
              </span>
              {badge && <span className="take-badge">试播备选</span>}
              <span className="take-legend">
                <b className="ui-mono">{String(i + 1).padStart(2, '0')}</b>
                {size >= 114 && <span>{name}</span>}
                <span className="ui-mono">{lengthText(clip.frames / fps)}</span>
              </span>
            </span>
          </button>
        )
      }),
    [clips, fps, index, left, right, scale, trying, width],
  )
  const interval = unit * scale
  return (
    <div className="take-reel" ref={reel} onScroll={(event) => setPage(Math.floor(event.currentTarget.scrollLeft / width))}>
      <div className="take-rail" style={{ width: pixels }}>
        <div className="take-ruler ui-mono" style={{ backgroundSize: `${interval}px 8px, ${interval / 5}px 4px` }}>
          {ticks}
          <input
            type="range"
            aria-label="播放位置"
            min={0}
            max={length}
            step={1}
            value={frame}
            aria-valuetext={timecode(frame, fps)}
            onPointerDown={playing ? onPlay : undefined}
            onChange={(event) => onJump(event.currentTarget.valueAsNumber)}
          />
        </div>
        <div
          className="take-shots"
          role="group"
          aria-label="选择编辑镜头"
          onClick={(event) => {
            const id = event.target instanceof Element && event.target.closest<HTMLButtonElement>('.take-clip')?.dataset.clip
            if (id) onSelect(id)
          }}
        >
          {shots}
        </div>
        <i className="film-playhead" style={{ left: Math.min(cursor, pixels - 1) }} />
      </div>
    </div>
  )
}

const unavailable = (reason: string | undefined) => ({ disabled: !!reason, 'data-tip': reason, 'aria-description': reason })

export function ProofControls(props: Props) {
  const { cut, index, frame, length, hasTake, trial, viewing, playing, context, block, problem, wait } = props
  const { onStart, onPlay, onTrial, onContext, onLength, onUse } = props
  const { frames } = cut.clips[index]!
  const edit = block || (viewing ? (hasTake ? '请先返回比稿' : `请先回到第 ${index + 1} 镜`) : undefined)
  const shorter = edit || (frames === 1 ? '最短为一帧' : undefined)
  const use = edit || problem || (!trial ? '先在试播中选择备选' : undefined)
  return (
    <div className="take-controls">
      <div className="film-transport">
        <span className="film-clock">
          {timecode(frame, cut.fps)} <small>/ {timecode(length, cut.fps)}</small>
        </span>
        <div className="take-playback">
          <button type="button" className="film-tool" aria-label="从头播放" {...unavailable(wait)} onClick={onStart}>
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
              <path d="M5 5v14m14-14L9 12l10 7z" />
            </svg>
            <span>从头播放</span>
          </button>
          <button
            type="button"
            className="film-tool play"
            aria-label={playing ? '暂停' : '播放'}
            {...unavailable(playing ? undefined : wait)}
            onClick={onPlay}
          >
            <Play playing={playing} />
          </button>
          {hasTake && (
            <div className="take-audition" role="group" aria-label={`第 ${index + 1} 镜试播用稿`}>
              <span>试播</span>
              <button type="button" className="film-tool" aria-label="在用" aria-pressed={!trial} onClick={() => onTrial(false)}>
                在用
              </button>
              <button
                type="button"
                className="film-tool"
                aria-label="备选"
                aria-pressed={trial}
                {...unavailable(problem)}
                onClick={() => onTrial(true)}
              >
                备选
              </button>
            </div>
          )}
          <button
            type="button"
            className="film-tool take-context"
            aria-label="连看前后"
            aria-pressed={context}
            {...unavailable(wait)}
            onClick={onContext}
          >
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
              <path d="M6 4H3v16h3M18 4h3v16h-3M10 8v8l5-4z" />
            </svg>
            连看前后
          </button>
        </div>
        <div className="take-adjust">
          <div className="take-duration" role="group" aria-label={`第 ${index + 1} 镜时长`}>
            <button type="button" className="film-tool" aria-label="缩短一秒" {...unavailable(shorter)} onClick={() => onLength(-1)}>
              <Minus />
            </button>
            <b data-tip={`${frames} 帧`}>{frames === 1 ? '1 帧' : lengthText(frames / cut.fps).replace('s', ' 秒')}</b>
            <button type="button" className="film-tool" aria-label="延长一秒" {...unavailable(edit)} onClick={() => onLength(1)}>
              <Plus />
            </button>
          </div>
          {hasTake && (
            <button type="button" className="film-export-button" aria-label="选用此稿" {...unavailable(use)} onClick={onUse}>
              <Check />
              选用此稿
            </button>
          )}
        </div>
      </div>
      <Reel {...props} />
    </div>
  )
}
