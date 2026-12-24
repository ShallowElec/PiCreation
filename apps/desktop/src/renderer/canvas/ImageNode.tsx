/**
 * The picture being edited on its own (EditLayer.tsx), drawn as the picture alone, filling the editor, where the cards
 * (NodeCard.tsx) draw every other: the state looked at, alone, with no older result peeking out behind it. A video shows
 * its poster until the picture is hovered or selected, then plays muted, with a scrubber along its bottom and its length
 * in the corner. Its pieces (the video, the decoded source, the pulse) are the cards' too.
 */
import type { NodeRecord } from '@picreation/core'
import { NoiseVeil } from '@picreation/starry'
import { memo, useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { assetUrl, previewUrl, thumbUrl } from '@picreation/kernel/shared/api'
import { shownResult, type ImageParams, type Socket } from '@picreation/kernel/shared/image'
import { resultsOf } from '@picreation/kernel/shared/steps'
import { steppedWidth } from '@picreation/kernel/shared/thumbs'
import { duration } from '../motion'
import type { Rect } from './camera'
import type { Frame } from './EditLayer'
import type { Lod } from './lod'
import type { SaidCost } from './prices'
import type { RunningState } from './stepState'
import type { Pulse } from './view'

export interface NodeActions {
  run(id: string): void
  cancel(id: string): void
  /** Makes fix `index` of those the picture's failed run lists, and runs it again at what its button `said` that costs. */
  fix(id: string, index: number, said?: SaidCost): void
}

/**
 * Whether picture `asset` of `p` is one a step left see-through, such as 去背景 onto transparency, so it shows over a
 * checkerboard instead of the card's dark. Told by the step that made it having `background: 'transparent'`: the page
 * does not decode pictures to look for alpha.
 */
export function seeThrough(p: ImageParams, asset: string | undefined): boolean {
  if (!asset?.endsWith('.png')) return false
  return Object.values(p.outputs).some((o) =>
    resultsOf(o).some((r) => r.asset === asset && r.made.step.settings['background'] === 'transparent'),
  )
}

/** A line being dragged onto this picture: the socket it would land on, and why each one cannot be taken. */
export interface DropZones {
  choose?: boolean
  zone: Socket
  blockers: Record<Socket, string | null>
}

interface Props {
  node: NodeRecord
  p: ImageParams
  rect: Rect
  /** The run that makes what it shows. */
  run: RunningState | undefined
  /** The state of it looked at, by its step; null for the picture as made. */
  state: string | null
  selected: boolean
  /**
   * The camera's zoom as of when it last settled, roughly: a picture loads the narrowest thumbnail as wide as it is on
   * screen then, or its full file.
   */
  zoom: number
  /** How much of it is drawn for its size on screen. It is being worked on, so never less than `thumb` (lodOf's `held`). */
  lod: Lod
  /** Edited on its own: the state of the picture looked at, instead of what its edit steps make of it. */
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

/** While edit steps run, their noise veil stays thin enough for the picture they read to remain clear. */
const STEP_VEIL = 0.35

/** How much of the veil is left over the `n`th preview of the picture being made. */
const thinned = (n: number): number => 0.25 + 0.55 * 0.75 ** (n - 1)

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
  // A result made without its length recorded, as a file brought in, has it from the video once its metadata loads.
  const [loaded, setLoaded] = useState(0)
  const length = result.duration ?? loaded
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
        onLoadedMetadata={(e) => Number.isFinite(e.currentTarget.duration) && setLoaded(e.currentTarget.duration)}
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
        // The click a drag along it ends in only seeks: over a focus view's picture it would choose the picture.
        onClick={(e) => e.stopPropagation()}
      >
        <span className="scrub-done" style={{ width: `${length ? (time / length) * 100 : 0}%` }} />
      </div>
    </>
  )
}

/**
 * `url`, the address of picture `asset` at some size. Another size of the same picture takes its place only once it is
 * decoded, and the size before stays shown until then: swapping at once would blank the picture while the new size
 * loads, and then decode it inside a frame. So does the first size that of `first`, where the page has the picture already.
 */
export function useDecodedSrc(asset: string | undefined, url: string | undefined, first = url): string | undefined {
  const [shown, setShown] = useState({ asset, url: first })
  // Another picture, such as a new result, shows at once: the veil develops it from the element as it is.
  const same = shown.asset === asset
  if (!same) setShown({ asset, url: first })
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
  return same ? shown.url : first
}

function ImageNodeView({ node, p, rect, run, state, selected, zoom, lod, show, quiet, pulse, dimmed, agent }: Props) {
  // Edited on its own, a picture is looked at closely and shows its full file.
  const thumb = show ? null : steppedWidth(rect.w * zoom, window.devicePixelRatio)
  const src = (asset: string) => (thumb ? thumbUrl(asset, thumb) : assetUrl(asset))
  const result = show ?? shownResult(p)
  const clip = result?.kind === 'video' ? result : undefined
  // What the picture's <img> shows: its result, unless a video plays it in Clip instead.
  const still = clip ? undefined : result?.asset
  const stillSrc = useDecodedSrc(still, still && src(still))
  const busy = run !== undefined
  // A step being made shows what it reads, or made last.
  const stepping = !!run?.step
  const turn = show?.turn
  const quarterTurn = !!turn && Math.abs(turn.rotate) % 180 === 90
  // A quarter turn needs a box whose sides are swapped before it turns: otherwise the browser stretches it to its
  // turned box. Flip comes after the turn, as CropTool describes it.
  const stillStyle: CSSProperties | undefined =
    turn && (turn.rotate || turn.flip)
      ? {
          position: 'absolute',
          left: '50%',
          top: '50%',
          width: quarterTurn ? `${(show.height / show.width) * 100}%` : '100%',
          height: quarterTurn ? `${(show.width / show.height) * 100}%` : '100%',
          transform: `translate(-50%, -50%)${turn.flip ? ' scaleX(-1)' : ''} rotate(${turn.rotate}deg)`,
        }
      : busy && !stepping
        ? { visibility: 'hidden' }
        : undefined
  const veilStyle: CSSProperties | undefined =
    stepping && show?.mask
      ? {
          maskImage: `url(${assetUrl(show.mask)})`,
          maskMode: 'luminance',
          maskSize: '100% 100%',
          maskRepeat: 'no-repeat',
          WebkitMaskImage: `url(${assetUrl(show.mask)})`,
          WebkitMaskSize: '100% 100%',
          WebkitMaskRepeat: 'no-repeat',
        }
      : undefined
  const preview = run?.preview
  const [hovered, setHovered] = useState(false)
  const imgRef = useRef<HTMLImageElement>(null)
  const veil = useRef<NoiseVeil | null>(null)
  const seen = useRef({ asset: result?.asset, busy, state })
  const [veiled, setVeiled] = useState(busy || !result)
  const quietRef = useRef(quiet)
  quietRef.current = quiet
  const steppingRef = useRef(stepping)
  steppingRef.current = stepping
  const previewRef = useRef(preview)
  previewRef.current = preview

  // A veil lives only while it is needed. Reusing one after hiding it left it blank under GPU compositing, so each
  // covering gets a fresh canvas.
  const veilRef = useCallback((canvas: HTMLCanvasElement | null) => {
    veil.current?.destroy()
    veil.current = null
    if (!canvas) return
    veil.current = new NoiseVeil(canvas)
    if (quietRef.current) veil.current.freeze()
    veil.current.cover()
    if (steppingRef.current) veil.current.thin(STEP_VEIL, 0)
    if (previewRef.current) veil.current.thin(thinned(previewRef.current), 0)
  }, [])

  useEffect(() => {
    if (quiet) veil.current?.freeze()
    else veil.current?.thaw()
  }, [quiet])

  // The picture is covered in star-noise while it is made and develops out of it when it arrives.
  useEffect(() => {
    const before = seen.current
    seen.current = { asset: result?.asset, busy, state }
    if (busy || !result) setVeiled(true)
    // Another state looked at was not made just now.
    else if (before.busy && before.state === state && before.asset !== result.asset && veil.current)
      void veil.current.develop(imgRef.current, duration('develop', 1800)).then(() => {
        // A new run may have started while the picture developed; its veil stays.
        if (!seen.current.busy) setVeiled(false)
      })
    else setVeiled(false)
  }, [busy, result, state])

  // Each preview thins the veil a little more, so the picture comes out of the noise as it is made.
  useEffect(() => {
    if (preview) veil.current?.thin(thinned(preview), duration('develop', 600))
  }, [preview])

  const currentLiked = !!p.results[p.current]?.liked
  const style = {
    transform: `translate(${rect.x}px, ${rect.y}px)`,
    width: rect.w,
    height: rect.h,
  } as CSSProperties

  // Out of date or not, the picture edited shows at full strength: its row of states says which are not made yet.
  const shell = {
    className: `node ${lod}${selected ? ' selected' : ''}${currentLiked ? ' is-liked' : ''}${busy ? ' busy' : ''}${!clip && seeThrough(p, result?.asset) ? ' see-through' : ''}${dimmed ? ' dimmed' : ''}${agent ? ' agent' : ''}`,
    'data-node': node.id,
    // Takes the keys' focus from a tool put away (`toPicture`).
    tabIndex: -1,
    style,
    onPointerEnter: () => setHovered(true),
    onPointerLeave: () => setHovered(false),
  }
  const ring = pulse && <PulseRing key={pulse.n} pulse={pulse} />
  return (
    <div {...shell}>
      <div className="pile">
        <div className="card">
          {/* Hidden while the veil covers it: with GPU compositing the picture can otherwise draw over the veil. */}
          {clip ? (
            <Clip
              // Another video, such as another step's, plays from its own start.
              key={clip.asset}
              result={clip}
              name={p.name}
              small={rect.w * zoom < CLIP_STILL_BELOW}
              playing={(hovered || selected) && !busy}
              hidden={busy && !stepping}
              src={src}
            />
          ) : (
            stillSrc && (
              <img
                ref={imgRef}
                className={turn && (turn.rotate || turn.flip) ? 'turned' : undefined}
                src={stillSrc}
                alt={p.name}
                draggable={false}
                style={stillStyle}
              />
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
          {veiled && <canvas ref={veilRef} className="veil" style={veilStyle} aria-hidden="true" />}
        </div>
      </div>
      {ring}
      {currentLiked && <span className="liked" aria-label="喜欢" />}
    </div>
  )
}

export const ImageNode = memo(ImageNodeView)

/**
 * The glow round a picture or frame that flashes once to say "here". Its parent keys it by `pulse.n`, so a second flash
 * on the same one plays from the start.
 */
export function PulseRing({ pulse }: { pulse: Pulse }) {
  return <span className={`pulse${pulse.still ? ' still' : ''}`} style={{ animationDuration: `${pulse.ms}ms` }} aria-hidden="true" />
}
