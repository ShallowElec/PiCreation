/**
 * One picture on the canvas: a stack of its results with the current one on top. A healthy picture shows nothing but
 * itself; one that is waiting, running, failed or out of date says so underneath, with the one action that fixes it.
 * Opened in depth, it is the top layer of the stack its details spread into (see Layers). While a line is dragged near
 * it, the sockets the line can land on slide out of its left edge. A video shows its poster until the picture is
 * hovered or selected, then plays muted, with a scrubber along its bottom and its length in the corner.
 */
import type { NodeRecord } from '@picreation/core'
import type { MediaKind } from '@picreation/plugin-api'
import { NoiseVeil } from '@picreation/starry'
import { memo, useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { assetUrl, previewUrl, thumbUrl, type RunState } from '@picreation/kernel/shared/api'
import {
  isStale,
  shownResult,
  roleName,
  rolesFor,
  stillOf,
  type Freshness,
  type ImageParams,
  type Role,
} from '@picreation/kernel/shared/image'
import { steppedWidth, THUMB_WIDTHS } from '@picreation/kernel/shared/thumbs'
import { CancelButton, RunButton } from '../icons'
import { roleHue } from '@picreation/kernel/shared/roles'
import { duration } from '../motion'
import type { Store } from '../store'
import { FACING, LAYER_WIDTH, type Rect } from './camera'
import type { Frame } from './EditLayer'
import { STATUS_GAP } from './geometry'
import type { Lod } from './lod'
import type { Pulse } from './view'
import { runLabel, statusOf } from './RecipeBar'
import { RunStatus } from './RunStatus'

export interface NodeActions {
  run(id: string): void
  cancel(id: string): void
  /** Makes fix `index` of those the picture's failed run lists, and runs it again. */
  fix(id: string, index: number): void
}

/** What the status line under a picture says, or null when it shows none: only a recipe has runs to report on. */
export const statusLine = (p: ImageParams, run: RunState | undefined, fresh: Freshness) => (p.recipe ? statusOf(run, fresh) : null)

/**
 * Whether picture `asset` of `p` is one a step left see-through, such as 去背景 onto transparency, so it shows over a
 * checkerboard instead of the card's dark. Told by the step that made it having `background: 'transparent'`: the page
 * does not decode pictures to look for alpha.
 */
export function seeThrough(p: ImageParams, asset: string | undefined): boolean {
  if (!asset?.endsWith('.png')) return false
  return Object.values(p.outputs).some((o) => o.asset === asset && o.made.step.settings['background'] === 'transparent')
}

/** A line being dragged onto this picture: the socket it would land on, and why each role cannot be taken. */
export interface DropZones {
  zone: Role
  blockers: Record<Role, string | null>
}

interface Props {
  /** For the links in its status to the settings the status names. */
  store: Store
  node: NodeRecord
  p: ImageParams
  rect: Rect
  freshness: Freshness
  run: RunState | undefined
  selected: boolean
  /** The only selected picture: its recipe bar says everything, so nothing else is said underneath. */
  solo: boolean
  open: boolean
  /** The open picture's layer in front of the camera is this one. */
  focused: boolean
  drop: DropZones | null
  actions: NodeActions
  /**
   * The camera's zoom as of when it last settled, roughly: a picture loads the narrowest thumbnail as wide as it is on
   * screen then, or its full file.
   */
  zoom: number
  /** How much of it is drawn for its size on screen. */
  lod: Lod
  /** Edited on its own: the state of the picture its timeline shows, instead of what its edit steps make of it. */
  show?: Frame | undefined
  /** A picture is being made on this machine's GPU: the veil's noise stands still. */
  quiet: boolean
  /** The flash that says "here" (navigation.ts), while this picture has one. */
  pulse: Pulse | null
  /** A search is open that does not find it: it steps back, so what it finds stands out. */
  dimmed: boolean
  /** The agent's running turn has written to it, so it wears the agent's contour. */
  agent: boolean
}

/** Below this width on screen, in pixels, a video is too small for its scrubber and clock, and shows its poster still. */
const CLIP_STILL_BELOW = 360

/** A length in seconds as a clock shows it, e.g. 0:04. */
const clock = (seconds: number): string => {
  const s = Math.max(0, Math.round(seconds))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/**
 * A video: its poster while small on screen and still, else the video itself, playing muted while `playing`. The scrubber
 * takes the pointer before the canvas does, so dragging along it seeks instead of moving the picture. `src` is the address of
 * a still at the size the picture is shown.
 */
export function Clip({
  result,
  name,
  small,
  playing,
  hidden,
  src,
}: {
  result: Pick<Frame, 'asset' | 'duration' | 'poster'>
  name: string
  small: boolean
  playing: boolean
  hidden: boolean
  src: (asset: string) => string
}) {
  const video = useRef<HTMLVideoElement>(null)
  const [time, setTime] = useState(0)
  const [seeking, setSeeking] = useState(false)
  const length = result.duration ?? 0
  const { poster } = result
  useEffect(() => {
    const v = video.current
    if (!v) return
    if (!playing || seeking) {
      v.pause()
      return
    }
    // A pause that comes before playback starts interrupts play(); that is the pause wanted, not a failure.
    v.play().catch((error: unknown) => {
      if (!(error instanceof DOMException && error.name === 'AbortError')) throw error
    })
  }, [playing, seeking])
  const seek = (e: React.PointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect()
    const at = Math.min(1, Math.max(0, (e.clientX - box.left) / box.width)) * length
    if (video.current) video.current.currentTime = at
    setTime(at)
  }
  const style = hidden ? { visibility: 'hidden' as const } : undefined
  if (small && poster && !playing) return <img src={src(poster)} alt={name} draggable={false} style={style} />
  return (
    <>
      <video
        ref={video}
        src={assetUrl(result.asset)}
        poster={poster && src(poster)}
        aria-label={name}
        muted
        loop
        playsInline
        preload="metadata"
        style={style}
        onTimeUpdate={(e) => !seeking && setTime(e.currentTarget.currentTime)}
      />
      <span className="clip-length">{clock(length - (playing ? time : 0))}</span>
      <div
        className="scrub"
        role="slider"
        aria-label="播放位置"
        aria-valuemin={0}
        aria-valuemax={length}
        aria-valuenow={time}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId)
          setSeeking(true)
          seek(e)
        }}
        onPointerMove={(e) => seeking && seek(e)}
        onPointerUp={() => setSeeking(false)}
        onPointerCancel={() => setSeeking(false)}
      >
        <span className="scrub-done" style={{ width: `${length ? (time / length) * 100 : 0}%` }} />
      </div>
    </>
  )
}

/**
 * `url`, the address of picture `asset` at some size. Another size of the same picture takes its place only once it is
 * decoded, and the size before stays shown until then: swapping at once would blank the picture while the new size
 * loads, and then decode it inside a frame.
 */
export function useDecodedSrc(asset: string | undefined, url: string | undefined): string | undefined {
  const [shown, setShown] = useState({ asset, url })
  // Another picture, such as a new result, shows at once: the veil develops it from the element as it is.
  const same = shown.asset === asset
  if (!same) setShown({ asset, url })
  useEffect(() => {
    if (!same || !url || url === shown.url) return
    let wanted = true
    const swap = () => {
      if (wanted) setShown({ asset, url })
    }
    const next = new Image()
    next.src = url
    // A size that does not decode is swapped in all the same, so the picture fails where everyone sees it.
    next.decode().then(swap, swap)
    return () => {
      wanted = false
    }
  }, [same, asset, url, shown.url])
  return same ? shown.url : url
}

/** Older results that peek out from under the current one. */
const PEEK = 2
function ImageNodeView({
  node,
  store,
  p,
  rect,
  freshness,
  run,
  selected,
  solo,
  open,
  focused,
  drop,
  actions,
  zoom,
  lod,
  show,
  quiet,
  pulse,
  dimmed,
  agent,
}: Props) {
  // Opened or edited on its own, a picture is looked at closely and shows its full file. A block takes the smallest
  // thumbnail whatever the screen's density: at that size it only has to say which picture it is.
  const thumb = open || show ? null : lod === 'block' ? THUMB_WIDTHS[0] : steppedWidth(rect.w * zoom, window.devicePixelRatio)
  const src = (asset: string) => (thumb ? thumbUrl(asset, thumb) : assetUrl(asset))
  const result = show ?? shownResult(p)
  const clip = result?.kind === 'video' ? result : undefined
  // What the picture's <img> shows: a block's still, or a full picture's result (a video plays in Clip instead).
  const still = lod === 'block' ? (clip ? clip.poster : result?.asset) : clip ? undefined : result?.asset
  const stillSrc = useDecodedSrc(still, still && src(still))
  const busy = run?.state === 'running' || run?.state === 'queued'
  const preview = run?.state === 'running' ? run.preview : undefined
  const [hovered, setHovered] = useState(false)
  const imgRef = useRef<HTMLImageElement>(null)
  const veil = useRef<NoiseVeil | null>(null)
  const seen = useRef<{ asset?: string; busy: boolean }>({ asset: result?.asset, busy })
  const [veiled, setVeiled] = useState(busy || !result)
  const quietRef = useRef(quiet)
  quietRef.current = quiet

  // Selected on its own, a picture is the one that opens in depth, where it shows its full file. Decoding that file now
  // keeps the decode out of the first frames of the camera's turn.
  const opensNext = solo && !open && !clip && store.state.preferences.depthView ? result?.asset : undefined
  useEffect(() => {
    if (!opensNext) return
    const image = new Image()
    image.src = assetUrl(opensNext)
    // Only a head start: the picture, once open, loads the file itself and shows when it cannot.
    image.decode().catch(() => undefined)
  }, [opensNext])

  // A veil lives only while it is needed. Reusing one after hiding it left it blank under GPU compositing, so each
  // covering gets a fresh canvas.
  const veilRef = useCallback((canvas: HTMLCanvasElement | null) => {
    veil.current?.destroy()
    veil.current = null
    if (!canvas) return
    veil.current = new NoiseVeil(canvas)
    if (quietRef.current) veil.current.freeze()
    veil.current.cover()
  }, [])

  useEffect(() => {
    if (quiet) veil.current?.freeze()
    else veil.current?.thaw()
  }, [quiet])

  // The picture is covered in star-noise while it is made and develops out of it when it arrives.
  useEffect(() => {
    const before = seen.current
    seen.current = { asset: result?.asset, busy }
    if (busy || !result) setVeiled(true)
    else if (before.busy && before.asset !== result.asset && veil.current)
      void veil.current.develop(imgRef.current, duration('develop', 1800)).then(() => {
        // A new run may have started while the picture developed; its veil stays.
        if (!seen.current.busy) setVeiled(false)
      })
    else setVeiled(false)
  }, [busy, result])

  // Each preview thins the veil a little more, so the picture comes out of the noise as it is made.
  useEffect(() => {
    if (preview) veil.current?.thin(0.25 + 0.55 * 0.75 ** (preview - 1), duration('develop', 600))
  }, [preview])

  const currentLiked = !!p.results[p.current]?.liked
  const older = lod === 'full' ? p.results.filter((_, i) => i !== p.current).slice(-PEEK) : []
  const said = statusLine(p, run, freshness)
  const style = {
    transform: `translate(${rect.x}px, ${rect.y}px)`,
    width: rect.w,
    height: rect.h,
    // CSS pixels of a detail card laid out at LAYER_WIDTH, in this picture's world units.
    '--k': rect.w / LAYER_WIDTH,
  } as CSSProperties

  const peek = (i: number) => ({
    transform: `translate(${(older.length - i) * 7}px, ${-(older.length - i) * 7}px) rotate(${i % 2 ? 1.6 : -1.6}deg)`,
  })

  const shell = {
    className: `node ${lod}${selected ? ' selected' : ''}${currentLiked ? ' is-liked' : ''}${open ? ' open' : ''}${drop ? ' drop' : ''}${isStale(freshness) && !busy ? ' stale' : ''}${busy ? ' busy' : ''}${run?.state === 'failed' ? ' failed' : ''}${!clip && seeThrough(p, result?.asset) ? ' see-through' : ''}${dimmed ? ' dimmed' : ''}${agent ? ' agent' : ''}`,
    'data-node': node.id,
    style,
    onPointerEnter: () => setHovered(true),
    onPointerLeave: () => setHovered(false),
  }
  const ring = pulse && <PulseRing key={pulse.n} pulse={pulse} />
  // A dot is only where the picture is and what state it is in; it still takes the pointer, so it can be picked and moved.
  if (lod === 'dot') return <div {...shell}>{ring}</div>
  // A block is the picture, small: no veil to develop through, no previews and nothing said underneath.
  if (lod === 'block') {
    return (
      <div {...shell}>
        <div className="pile">
          <div className="card">{stillSrc && <img src={stillSrc} alt={p.name} draggable={false} />}</div>
        </div>
        {ring}
      </div>
    )
  }

  return (
    <div {...shell}>
      <div className={`pile${focused ? ' focused' : ''}`} data-layer={open ? '0' : undefined}>
        {older.map((r, i) => {
          const still = stillOf(r)
          return still ? (
            <img key={r.asset + i} className="older" src={thumbUrl(still, 128)} alt="" draggable={false} style={peek(i)} />
          ) : (
            <span key={r.asset + i} className="older" style={peek(i)} />
          )
        })}
        <div className="card">
          {/* Hidden while the veil covers it: with GPU compositing the picture can otherwise draw over the veil. */}
          {clip ? (
            <Clip
              // Another video, such as another step's chosen on the timeline, plays from its own start.
              key={clip.asset}
              result={clip}
              name={p.name}
              small={rect.w * zoom < CLIP_STILL_BELOW && !open}
              playing={(hovered || selected) && !busy}
              hidden={busy}
              src={src}
            />
          ) : (
            stillSrc && (
              <img ref={imgRef} src={stillSrc} alt={p.name} draggable={false} style={busy ? { visibility: 'hidden' } : undefined} />
            )
          )}
          {preview && (
            <img
              className="preview"
              src={previewUrl(node.id, preview)}
              alt=""
              draggable={false}
              style={{ position: 'absolute', inset: 0 }}
            />
          )}
          {veiled && <canvas ref={veilRef} className="veil" aria-hidden="true" />}
        </div>
        {open && (
          <span className="layer-label" style={{ transform: FACING }}>
            01 画面
          </span>
        )}
      </div>
      {ring}
      {drop && <Sockets drop={drop} output={p.recipe?.output ?? 'image'} />}
      {currentLiked && !open && <span className="liked" aria-label="喜欢" />}
      {!open && <span className="port" data-port={node.id} title="拖到另一张图上作为它的输入，拖到空白处用它画新图" />}
      {!open && !solo && said && (
        <div className="below" style={{ top: rect.h + STATUS_GAP }}>
          <RunStatus store={store} status={said} run={run} className="status" onFix={(i) => actions.fix(node.id, i)} />
          {busy ? (
            <CancelButton small onClick={() => actions.cancel(node.id)} />
          ) : (
            <RunButton small label={runLabel(run, freshness)} onClick={() => actions.run(node.id)} />
          )}
        </div>
      )}
    </div>
  )
}

export const ImageNode = memo(ImageNodeView)

/** The sockets a line being dragged onto a picture that makes `output` can land on, along the picture's left edge. */
export function Sockets({ drop, output }: { drop: DropZones; output: MediaKind }) {
  const sockets = rolesFor(output)
  return (
    <div className="sockets">
      {sockets.map((role, i) => (
        <div
          key={role}
          className={`socket${drop.zone === role ? ' on' : ''}${drop.blockers[role] ? ' blocked' : ''}`}
          style={{ top: `${((i + 0.5) / sockets.length) * 100}%`, '--hue': roleHue[role] } as CSSProperties}
        >
          <span className="socket-label">
            {roleName[role]}
            {drop.blockers[role] && drop.zone === role && <small>{drop.blockers[role]}</small>}
          </span>
          <span className="socket-dot" />
        </div>
      ))}
    </div>
  )
}

/**
 * The glow round a picture or frame that flashes once to say "here". Its parent keys it by `pulse.n`, so a second flash
 * on the same one plays from the start.
 */
export function PulseRing({ pulse }: { pulse: Pulse }) {
  return <span className={`pulse${pulse.still ? ' still' : ''}`} style={{ animationDuration: `${pulse.ms}ms` }} aria-hidden="true" />
}
