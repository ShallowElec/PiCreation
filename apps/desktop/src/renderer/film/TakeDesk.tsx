import { editCut, lockText, type EditAction } from '@picreation/kernel/shared/editCut'
import type { Episode } from '@picreation/kernel/shared/film'
import { shotVersions } from '@picreation/kernel/shared/shots'
import {
  clipAt,
  endOf,
  filmLength,
  playedCut,
  type Cut,
  type FilmSource,
  type PlayedClip,
  type PlayedCut,
} from '@picreation/kernel/shared/timeline'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { wordsOf } from '../../shared/failure'
import { Back } from '../icons'
import { held } from '../modal'
import { useStore, type Store } from '../store'
import type { FilmEditor } from './project'
import { ProofControls } from './ProofControls'
import { ProofStage } from './ProofStage'
import { canvasMedia } from './settingPictures'
import './takeDesk.css'

interface Props {
  store: Store
  editor: FilmEditor
  episode: Episode
  cut: Cut
  played: PlayedCut
  index: number
  readOnly: boolean
  onSelect(id: string): void
  onEdit(action: EditAction): boolean
  onChange(next: Cut): boolean
  onClose(): void
}

interface Take {
  source: FilmSource
  label: string
}

// Only another result of this shot is a candidate by default. Unrelated material requires an explicit pick.
function options(store: Store, doc: FilmEditor['doc'], materials: FilmEditor['film']['materials'], clip: PlayedClip, former?: FilmSource) {
  const versions = clip.shotId ? shotVersions(doc, clip.shotId) : []
  const sources = new Map<string, Take>()
  const add = (source: FilmSource, label: string) => {
    if (source.kind !== 'audio' && source.asset !== clip.source?.asset && !sources.has(source.asset)) {
      sources.set(source.asset, { source, label })
    }
  }
  const name = (source: FilmSource, i: number) => `${source.name} · 版本 ${i + 1}`
  versions.forEach(({ source }, i) => add(source, name(source, i)))
  const suggested = sources.values().next().value
  if (former) add(former, `原画面 · ${former.name}`)
  for (const { source } of materials) add(source, `素材 · ${source.name}`)
  for (const source of canvasMedia(store)) add(source, `画布 · ${source.name}`)
  const index = versions.findIndex((v) => v.source.asset === clip.source?.asset)
  const current = clip.source && index >= 0 ? name(clip.source, index) : clip.source?.name
  return { sources, suggested, current }
}

/** Audition the very edit the project will receive. A failed trim, retime or lock must not turn into a different preview. */
function replacement(cut: Cut, id: string, source: FilmSource | undefined) {
  if (!source) return
  try {
    const next = editCut(cut, { type: 'replaceTake', clip: id, source })
    return { next, played: playedCut(next) }
  } catch (error) {
    return { problem: wordsOf(error, '无法用这个版本替换画面').message }
  }
}

interface Viewing {
  cut: PlayedCut
  frame: number
  playing: boolean
  // The out point of a three-shot pass. Unlike full playback, it returns to the lightbox.
  end?: number
}

export function TakeDesk({ store, editor, episode, cut, played, index, readOnly, onSelect, onEdit, onChange, onClose }: Props) {
  const { clips } = played
  const clip = clips[index]!
  const [picked, setPicked] = useState<string>()
  const [former, setFormer] = useState<FilmSource>()
  const [audition, setAudition] = useState<string>()
  const [load, setLoad] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [view, setView] = useState<Viewing>()
  // What was chosen is for one shot. The desk around it stays, with its focus and its way of comparing.
  const [shown, setShown] = useState(clip.id)
  if (shown !== clip.id) {
    setShown(clip.id)
    setPicked(undefined)
    setFormer(undefined)
    setAudition(undefined)
    setLoad('loading')
    setView(undefined)
  }
  const away = useStore(store, (s) => s.place.place !== 'canvas' || !!s.exportDialog)
  const { current, suggested, sources } = useMemo(
    () => options(store, editor.doc, editor.film.materials, clip, former),
    [store, editor.doc, editor.film.materials, clip, former],
  )
  // Adoption and undo change the roles of the two assets, not the asset chosen for playback.
  const candidate = picked === undefined ? suggested : sources.get(picked === clip.source?.asset ? (former?.asset ?? '') : picked)
  const change = useMemo(() => replacement(cut, clip.id, candidate?.source), [cut, clip.id, candidate?.source])
  const failed = !!change?.played && load === 'failed'
  const problem = failed ? '备选画面加载失败，请检查素材或选择其他版本' : change?.problem
  const block = readOnly ? '仅查看' : clip.protected ? '镜头已保护' : cut.locked.includes('picture') ? lockText('picture') : undefined
  const trying = audition === undefined || audition === candidate?.source.asset
  const trial = !!change?.played && trying && !problem
  const length = useMemo(() => filmLength(played), [played])
  const first = clips[index - 1] ?? clip
  const last = clips[index + 1] ?? clip
  const playing = !!view?.playing
  const position = view?.frame ?? clip.start
  // Use the ruler's exclusive out point, not the last picture held on screen. A context pass auditions the whole edit.
  const together =
    !view?.end &&
    !failed &&
    clip.source?.kind === 'video' &&
    change?.played?.clips[index]?.source?.kind === 'video' &&
    position >= clip.start &&
    position < endOf(clip)
  const viewing = !!view && !together
  const unready = change?.played && !viewing && load === 'loading' ? '正在加载备选' : problem
  const wait = trial ? unready : undefined
  if (view && (away || view.cut !== played || (failed && trying))) setView(undefined)

  // The programme monitor owns the frame clock. Seeking this private transport never moves the edit target.
  const pause = useCallback(() => setView((v) => (v?.playing ? { ...v, playing: false } : v)), [])
  const advance = useCallback((frame: number) => {
    setView((v) => {
      if (!v?.playing || frame === v.frame) return v
      if (v.end !== undefined && frame >= v.end) return undefined
      return { ...v, frame }
    })
  }, [])
  const home = () => setView(undefined)
  const jump = (frame: number) => setView({ cut: played, frame, playing: false })
  // Scrubbing inside the three-shot pass pauses it; leaving its half-open range starts a free seek.
  const scrub = (frame: number) => {
    if (view?.end !== undefined && frame >= first.start && frame < view.end) setView({ ...view, frame, playing: false })
    else jump(frame)
  }
  const play = () => {
    if (playing) pause()
    else if (wait) return
    else if (view && view.frame < length) setView({ ...view, playing: true })
    else setView({ cut: played, frame: view ? 0 : clip.start, playing: true })
  }
  useEffect(() => {
    if (!playing) return
    store.set({ filmPlays: true })
    document.addEventListener('visibilitychange', pause)
    return () => {
      store.set({ filmPlays: false })
      document.removeEventListener('visibilitychange', pause)
    }
  }, [store, playing, pause])
  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if (away || held() || event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return
      if (
        event.target instanceof Element &&
        event.target.closest('textarea,select,[contenteditable=true],input:not([type=range]),.agent-line')
      )
        return
      if (event.key === 'Escape') {
        if (view) home()
        else onClose()
      } else if (event.key === ' ') play()
      else return
      event.preventDefault()
      event.stopPropagation()
    }
    window.addEventListener('keydown', handle, true)
    return () => window.removeEventListener('keydown', handle, true)
  })

  const frame = Math.min(position, length - 1)
  const visible = clipAt(clips, frame)
  const shot = useMemo(
    () => (visible?.shotId ? episode.story.shots.find((s) => s.id === visible.shotId) : undefined),
    [episode.story.shots, visible],
  )
  const match = useMemo(
    () =>
      clips.findIndex(
        (c) => c !== clip && c.source && (c.source.asset === clip.source?.asset || c.source.asset === candidate?.source.asset),
      ),
    [clips, clip, candidate?.source.asset],
  )
  const reference = match >= 0 ? match : index === clips.length - 1 ? 0 : clips.length - 1
  const role = clips[reference]?.source?.asset === candidate?.source.asset ? '备选' : '在用'
  const same = match < 0 ? '' : `${role}与${match === clips.length - 1 ? '片尾' : ''}第 ${match + 1} 镜同图`
  const note = view?.end
    ? `连看第 ${Math.max(1, index)} – ${Math.min(clips.length, index + 2)} 镜`
    : viewing
      ? `编辑第 ${index + 1} 镜`
      : same
  const use = () => {
    if (viewing || playing || !trial || load !== 'ready' || block || !candidate || !change?.next || !onChange(change.next)) return
    setFormer(clip.source)
    setPicked(candidate.source.asset)
    setAudition(candidate.source.asset)
  }

  return (
    <main className="film-workspace take-desk" aria-label="对比画面">
      <div className="take-header">
        <button type="button" className="film-tool" onClick={onClose}>
          <Back />
          返回剪辑
        </button>
        <span className="take-cut">{cut.name}</span>
        <strong>第 {index + 1} 镜</strong>
        <span aria-label="在用画面">在用 · {current ?? '待补画面'}</span>
        {(block || problem) && (
          <span role="status" data-tip={problem ?? block}>
            {problem ?? block}
          </span>
        )}
        {sources.size > 0 ? (
          <select
            aria-label="备选画面"
            value={candidate?.source.asset ?? ''}
            onChange={(event) => {
              home()
              setPicked(event.currentTarget.value)
              setAudition(event.currentTarget.value)
              setLoad('loading')
            }}
          >
            <option value="">选择备选画面</option>
            {Array.from(sources, ([asset, take]) => (
              <option key={asset} value={asset}>
                {take.label}
              </option>
            ))}
          </select>
        ) : (
          <span className="take-empty">暂无备选画面</span>
        )}
      </div>
      <ProofStage
        cut={played}
        alternative={change?.played}
        index={index}
        frame={frame}
        viewing={viewing}
        playing={playing}
        trial={trial}
        onSeek={advance}
        onPause={pause}
        onJump={jump}
        onReturn={home}
        reference={reference}
        note={note}
        onLoad={setLoad}
        text={shot?.source || shot?.action || visible?.name || ''}
        sound={shot?.sound ?? ''}
      />
      <ProofControls
        cut={played}
        index={index}
        frame={position}
        length={length}
        hasTake={!!candidate}
        trial={trial}
        viewing={viewing}
        playing={playing}
        context={!!view?.end}
        block={block}
        problem={unready}
        wait={wait}
        onSelect={onSelect}
        onTrial={(useTake) => setAudition(useTake ? candidate?.source.asset : (clip.source?.asset ?? ''))}
        onJump={scrub}
        onPlay={play}
        onStart={() => setView({ cut: played, frame: 0, playing: true })}
        onContext={() => setView({ cut: played, frame: first.start, playing: true, end: endOf(last) })}
        onLength={(delta) => {
          if (!block && onEdit({ type: 'rippleTrim', clip: clip.id, frames: Math.max(1, clip.frames + delta * cut.fps) })) home()
        }}
        onUse={use}
      />
    </main>
  )
}
