import type { StudioMedia } from '@picreation/kernel/shared/studio'
import { useState, type KeyboardEvent } from 'react'
import { Hand } from '../../icons'
import type { Point } from '../camera'
import type { EditorProps } from './fields'
import type { SurfaceStart } from './PictureSurface'
import { unit } from './TrackEditor'

type Box = EditorProps<'portrait'>['spec']['face']

function translate([l, t, r, b]: Box, dx: number, dy: number): Box {
  const x = Math.max(-l, Math.min(1 - r, dx))
  const y = Math.max(-t, Math.min(1 - b, dy))
  return [l + x, t + y, r + x, b + y]
}

/** Both performance editors use a fixed, normalized crop. Commit only a completed gesture to history. */
export function useFaceBox({ width, height }: StudioMedia, box: Box | undefined, setBox: (box: Box) => void) {
  const [preview, show] = useState<Box>()
  const face = preview ?? box
  const center = () => {
    const d = Math.min(width, height) / 4
    setBox([0.5 - d / width, 0.5 - d / height, 0.5 + d / width, 0.5 + d / height])
  }
  const onStart = ({ x, y, target, rect }: SurfaceStart) => {
    const corner = target.dataset?.corner
    const resize = (p: Point): Box | undefined => {
      if (box && corner === 'move') return translate(box, p.x - x, p.y - y)
      const a = box && corner ? box[corner.endsWith('w') ? 2 : 0] : x
      const b = box && corner ? box[corner.startsWith('n') ? 3 : 1] : y
      if (Math.abs(p.x - a) * rect.width < 3 || Math.abs(p.y - b) * rect.height < 3) return
      return [Math.min(a, p.x), Math.min(b, p.y), Math.max(a, p.x), Math.max(b, p.y)]
    }
    return {
      move: (p: Point) => show(resize(p)),
      cancel: () => show(undefined),
      end: (p: Point) => {
        const next = resize(p)
        show(undefined)
        if (next && (p.x !== x || p.y !== y)) setBox(next)
      },
    }
  }
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return
    const dx = Number(e.key === 'ArrowRight') - Number(e.key === 'ArrowLeft')
    const dy = Number(e.key === 'ArrowDown') - Number(e.key === 'ArrowUp')
    if (e.key === 'Enter') center()
    else if (box && (dx || dy)) {
      const [l, t, r, b] = box
      if (e.shiftKey) {
        const right = unit(r + dx / width),
          bottom = unit(b + dy / height)
        if (right > l && bottom > t) setBox([l, t, right, bottom])
      } else setBox(translate(box, dx / width, dy / height))
    } else return
    e.preventDefault()
  }
  const overlay = face && (
    <div
      aria-hidden="true"
      className="layout-region active studio-face"
      style={{
        left: `${face[0] * 100}%`,
        top: `${face[1] * 100}%`,
        width: `${(face[2] - face[0]) * 100}%`,
        height: `${(face[3] - face[1]) * 100}%`,
      }}
    >
      <i data-corner="move" className="studio-face-grip">
        <Hand />
      </i>
      {['nw', 'ne', 'sw', 'se'].map((corner) => (
        <i key={corner} className="layout-handle" data-corner={corner} />
      ))}
    </div>
  )
  return { description: '拖框选脸，回车居中选框，方向键移动，按住 Shift 调整大小', center, onStart, onKeyDown, overlay }
}
