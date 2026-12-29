import { filmLength, type PlayedCut } from '@picreation/kernel/shared/timeline'
import { useMemo, useState, type CSSProperties } from 'react'
import { Headphones } from '../icons'
import { Monitor, type MonitorProps } from './Monitor'
import type { Comparison } from './Versions'
import './versions.css'

type Props = Pick<MonitorProps, 'frame' | 'playing' | 'onSeek' | 'onPause' | 'loop'> & {
  left: PlayedCut
  right: PlayedCut
  mode: Comparison['mode']
  resolution: number
}

/** The audible monitor drives A's clock. A shorter B goes quiet without stopping it or falling back to A's mix. */
export function CompareMonitor({ left, right, mode, ...transport }: Props) {
  const { frame, playing, loop } = transport
  const [audio, listen] = useState<'A' | 'B'>('A')
  const end = useMemo(() => filmLength(right), [right])
  const at = playing && loop && (frame < loop.start || frame >= loop.end) ? loop.start : frame
  const other = Math.floor((at * right.fps) / left.fps)
  const [position, setPosition] = useState(50)
  const min = mode === 'split' ? 10 : 0
  const max = 100 - min
  const bound = (value: number) => Math.max(min, Math.min(max, value))
  const split = bound(position)
  return (
    <div
      className="film-compare"
      role="group"
      aria-label="版本对比"
      data-mode={mode}
      style={{ '--film-divider': `${split}%` } as CSSProperties}
    >
      <div className="film-compare-left">
        <Monitor {...transport} cut={left} frame={at} passive={audio !== 'A'} />
        <span className="film-compare-name">A · {left.name}</span>
      </div>
      <div className="film-compare-right">
        {(other < end || audio === 'B') && <Monitor {...transport} cut={right} frame={at} timebase={left} passive={audio !== 'B'} />}
        <span className="film-compare-name">B · {other < end ? right.name : end ? '已结束' : '暂无内容'}</span>
      </div>
      <div className="film-compare-audio" role="group" aria-label="对比声音">
        <Headphones />
        {(['A', 'B'] as const).map((side) => (
          <button
            key={side}
            type="button"
            aria-label={`试听 ${side} 版`}
            aria-pressed={side === audio}
            disabled={side === 'B' && !end}
            onClick={() => listen(side)}
          >
            {side} 声音
          </button>
        ))}
      </div>
      <div
        role="separator"
        tabIndex={0}
        aria-label="调整对比分界线"
        aria-orientation="vertical"
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={split}
        aria-valuetext={`A ${split}%，B ${100 - split}%`}
        className="film-compare-divider"
        data-tip="拖动或按左右方向键调整，双击居中"
        onDoubleClick={() => setPosition(50)}
        onPointerDown={(event) => {
          if (!event.button) event.currentTarget.setPointerCapture(event.pointerId)
        }}
        onPointerMove={(event) => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
          const { left, width } = event.currentTarget.parentElement!.getBoundingClientRect()
          if (width) setPosition(bound(Math.round(((event.clientX - left) * 100) / width)))
        }}
        onKeyDown={(event) => {
          const step = event.shiftKey ? 10 : 1
          if (event.key === 'ArrowLeft') setPosition(bound(split - step))
          else if (event.key === 'ArrowRight') setPosition(bound(split + step))
          else if (event.key === 'Home') setPosition(min)
          else if (event.key === 'End') setPosition(max)
          else if (event.key === 'Enter') setPosition(50)
          else return
          event.preventDefault()
        }}
      />
    </div>
  )
}
