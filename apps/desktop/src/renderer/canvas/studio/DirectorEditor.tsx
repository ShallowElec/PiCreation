import type { ProjectDocument } from '@picreation/core'
import { thumbUrl } from '@picreation/kernel/shared/api'
import { activeEpisode, filmId, type OpenFilm } from '@picreation/kernel/shared/film'
import { shotRuns } from '@picreation/kernel/shared/followCut'
import { readImage, shownResult } from '@picreation/kernel/shared/image'
import { kindOf } from '@picreation/kernel/shared/media'
import { lengthText, linesOf } from '@picreation/kernel/shared/shotLength'
import { shotShows } from '@picreation/kernel/shared/shots'
import { shotWords } from '@picreation/kernel/shared/shotWords'
import type { StoryShot } from '@picreation/kernel/shared/story'
import { shotDisplayNumber } from '@picreation/kernel/shared/storyboard'
import { directorFrames, studioMedia, studioSize, type StudioMedia } from '@picreation/kernel/shared/studio'
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useFilm } from '../../film/project'
import { ArrowBack, ArrowForward, IconButton, Trash } from '../../icons'
import { useStore, type Store } from '../../store'
import { Chip } from '../../ui/labels'
import { MediaPicker, mediaUrl, type EditorProps } from './fields'
import './director.css'

type Director = EditorProps<'direct'>['spec']
type Segment = Director['segments'][number]
const FPS = 24
const BUDGET = 60 * FPS
const lengths = Array.from({ length: 20 }, (_, i) => 22 + 17 * i)
const duration = (frames: number) => `${Number((frames / FPS).toFixed(3))} 秒`

export function ReferenceLength({ seconds }: { seconds: number }) {
  const frames = lengths.find((n) => n >= seconds * FPS)!
  return (
    <Chip tone="video">
      预计 {duration(frames)} / {frames} 帧
    </Chip>
  )
}

export interface Cue {
  shot: StoryShot
  seconds: number
  line?: ReturnType<typeof linesOf>[number]
}

/** A reference shot has one speaker. Let the range include part of an exchange, even for a very long scene. */
export function DirectorBoard({
  store,
  dialogue,
  children,
}: {
  store: Store
  dialogue?: boolean
  children: (cues: Cue[], doc: ProjectDocument, film: OpenFilm) => ReactNode
}) {
  const { film, doc, closed } = useFilm(store)
  const backend = useStore(store, (s) => s.backend)
  const episode = activeEpisode(film)
  const { shots, title } = episode.story
  const [from, start] = useState('')
  const [to, finish] = useState('')
  const entries = useMemo(
    () =>
      shots.flatMap((shot, i) => {
        const number = shotDisplayNumber(shot, i)
        const lines = dialogue ? linesOf(shot.sound) : []
        return Array.from({ length: lines.length || 1 }, (_, j) => {
          const line = lines[j]
          const text = line ? `${line.speaker}：${line.words}` : shot.action || shot.scene || shot.source
          return { id: `${shot.id}:${j}`, shot, line, parts: lines.length || 1, label: `${number}  ${text.slice(0, 30)}` }
        })
      }),
    [shots, dialogue],
  )
  const first = Math.max(
    0,
    entries.findIndex((item) => item.id === from),
  )
  const last = Math.min(entries.length - 1, first + 11)
  const end = entries.findIndex((item) => item.id === to)
  const until = end >= first && end <= last ? end : last
  const cues = useMemo(
    () =>
      entries.slice(first, until + 1).map(({ shot, line, parts }) => ({
        shot,
        line,
        seconds: shotRuns(doc, shot, backend).seconds / parts,
      })),
    [entries, first, until, doc, backend],
  )
  if (closed.has(filmId('story', episode.id))) return <small role="alert">本集分镜暂时无法读取</small>
  if (!entries.length) return null
  return (
    <section className="direction-board" aria-label="从分镜导入">
      <div className="direction-row">
        <strong>分镜</strong>
        <span className="direction-title">{title.trim() || episode.name}</span>
        <select
          aria-label="导入起点"
          value={entries[first]!.id}
          onChange={(e) => {
            start(e.target.value)
            finish('')
          }}
        >
          {entries.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
        </select>
        {entries.length > 1 && (
          <>
            至
            <select aria-label="导入终点" value={entries[until]!.id} onChange={(e) => finish(e.target.value)}>
              {entries.slice(first, last + 1).map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </select>
          </>
        )}
        {entries.length > 12 && <small>每次最多 12 {dialogue ? '段' : '镜'}</small>}
      </div>
      <div className="direction-row">{children(cues, doc, film)}</div>
    </section>
  )
}

/** The preview is keyed to the file by its caller so neither a playback position nor a failed load can move to another slot. */
export function DirectorAsset({ item, label }: { item: StudioMedia; label: string }) {
  const [failed, fail] = useState(false)
  const onError = () => fail(true)
  if (failed) return <small role="alert">{label} 无法预览，请更换素材</small>
  if (item.kind === 'image') return <img src={thumbUrl(item.asset, 256)} alt={label} loading="lazy" draggable={false} onError={onError} />
  if (item.kind === 'audio') return <audio aria-label={label} src={mediaUrl(item.asset)} controls preload="metadata" onError={onError} />
  return (
    <video
      aria-label={label}
      src={mediaUrl(item.asset)}
      controls
      muted
      playsInline
      preload="metadata"
      poster={item.poster && thumbUrl(item.poster, 256)}
      onError={onError}
    />
  )
}

/** Use the same picture the board shows, or the shot's first available reference. Video posters aren't source stills. */
function pictureFor(doc: ProjectDocument, shot: StoryShot) {
  const source = shotShows(doc, shot.id)?.source
  if (source?.kind === 'image' && source.width && source.height)
    return studioMedia({ ...source, width: source.width, height: source.height })
  for (const id of shot.imageIds) {
    const picture = readImage(doc.nodes[id])
    const current = picture && shownResult(picture)
    if (current && kindOf(current) === 'image') return studioMedia(current)
  }
}

const nearestFrames = (seconds: number) => 5 + 17 * Math.max(1, Math.min(20, Math.round((seconds * FPS - 5) / 17)))

/** Attach text-only shots to the leg that passes through them. The final still is a destination, not a new leg. */
function boardSegments(cues: Cue[], count: number, positions?: number[]): Segment[] {
  const movement = cues.map(({ shot }) => shotWords(shot, [], 'video') || shot.source)
  const words = cues.map(({ shot }, i) => [movement[i], shot.sound].filter(Boolean).join('\n'))
  const at = (i: number) => positions?.[i] ?? (cues.length === count + 1 ? i : Math.floor((i * cues.length) / count))
  const segments = Array.from({ length: count }, (_, i) => {
    const from = i === 0 ? 0 : at(i)
    const until = Math.max(from + 1, at(i + 1))
    const seconds = cues.slice(from, until).reduce((sum, cue) => sum + cue.seconds, 0)
    // Several legs can carry one direction, but don't make the character repeat their line.
    if (count > cues.length) {
      const first = Math.ceil((from * count) / cues.length)
      const legs = Math.ceil(((from + 1) * count) / cues.length) - first
      return { frames: nearestFrames(seconds / legs), prompt: (i === first ? words[from] : movement[from])! }
    }
    const prompt = words
      .slice(from, i === count - 1 ? words.length : until)
      .filter(Boolean)
      .join('\n')
    return { frames: nearestFrames(seconds), prompt }
  })
  // A board may run for minutes. Remove whole native steps from the longest legs, never a shot or a line.
  while (directorFrames({ kind: 'direct', segments }) > BUDGET) {
    const longest = segments.reduce((a, b) => (a.frames >= b.frames ? a : b))
    longest.frames -= 17
  }
  return segments
}

function FrameBoard({
  store,
  images,
  limit,
  apply,
}: {
  store: Store
  images: StudioMedia[]
  limit: number
  apply: (segments: Segment[], frames: StudioMedia[]) => void
}) {
  return (
    <DirectorBoard store={store}>
      {(cues, doc) => {
        const pictures = cues.flatMap(({ shot }, index) => {
          const picture = pictureFor(doc, shot)
          return picture ? [{ picture, index }] : []
        })
        const available = pictures.length >= 2 && pictures.length <= limit
        const last =
          pictures.length === 1 && images.length === 1 && pictures[0]!.picture.asset !== images[0]!.asset && limit >= 2
            ? pictures[0]!.picture
            : undefined
        return (
          <>
            <small>
              {cues.length} 镜中有 {pictures.length} 张可用图{pictures.length > limit ? `，最多 ${limit} 张，请缩短范围` : ''}
            </small>
            {available && (
              <button
                type="button"
                className="btn small"
                onClick={() =>
                  apply(
                    boardSegments(
                      cues,
                      pictures.length - 1,
                      pictures.map((p) => p.index),
                    ),
                    pictures.map((p) => p.picture),
                  )
                }
              >
                用分镜图和台词替换序列
              </button>
            )}
            {last && (
              <button type="button" className="btn small" onClick={() => apply(boardSegments(cues, 1), [images[0]!, last])}>
                用分镜图作尾帧
              </button>
            )}
            {images.length >= 2 && (
              <button type="button" className="btn small" onClick={() => apply(boardSegments(cues, images.length - 1), images)}>
                只套用时长和提示词
              </button>
            )}
            {available || last || images.length >= 2 ? (
              <small>按可用帧数排时，超出 60 秒会缩短长段</small>
            ) : (
              <small>先添加两张关键帧，也能只套用分镜文字</small>
            )}
          </>
        )
      }}
    </DirectorBoard>
  )
}

export function DirectorEditor({ store, tool, media, spec, set }: EditorProps<'direct'>) {
  const { segments } = spec
  const audio = media.find((item) => item.kind === 'audio')
  const images = media.filter((item) => item.kind === 'image')
  const limit = Math.min(12, (tool.maxInputs ?? 13) - Number(!!audio))
  const [chosen, choose] = useState(0)
  const current = Math.min(chosen, images.length - 1)
  const active = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    active.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [current])
  const { width, height } = studioSize({ spec, media })
  const total = segments.length ? directorFrames(spec) : 0
  const left = BUDGET - total
  const available = left + Number(!!total)
  const timed = [0]
  for (const segment of segments) timed.push(timed.at(-1)! + segment.frames - 1)
  const change = (next: Segment[], frames: StudioMedia[], target: number) => {
    set({ ...spec, segments: next }, audio ? [...frames, audio] : frames)
    choose(target)
  }
  const swap = (to: number) => {
    const next = images.slice()
    next[current] = images[to]!
    next[to] = images[current]!
    change(segments, next, to)
  }
  const remove = () =>
    change(
      segments.toSpliced(Math.min(current, segments.length - 1), 1),
      images.toSpliced(current, 1),
      Math.min(current, images.length - 2),
    )
  const add = (image: StudioMedia) => {
    const frames = Math.min(
      nearestFrames(3),
      lengths.findLast((n) => n <= available)!,
    )
    change([...segments, { frames, prompt: '' }], [...images, image], images.length)
  }
  const edit = (i: number, patch: Partial<Segment>) => set({ ...spec, segments: segments.with(i, { ...segments[i]!, ...patch }) })
  const sample = segments.findIndex((s) => s.prompt.trim())
  return (
    <div className="studio-direction ui-digits">
      <FrameBoard store={store} images={images} limit={limit} apply={(next, frames) => change(next, frames, 0)} />
      <section aria-label="关键帧序列">
        <div className="direction-row">
          <strong>
            关键帧 {images.length}/{limit}
          </strong>
          <Chip>
            {width} × {height}
          </Chip>
          {images.length < limit &&
            (available >= lengths[0]! ? (
              <MediaPicker store={store} kinds={['image']} label="添加关键帧" onPick={add} />
            ) : (
              <small>请先缩短分段，腾出至少 21 帧</small>
            ))}
        </div>
        <div className="direction-reel">
          {images.map((item, i) => (
            <button
              type="button"
              key={`${i}:${item.asset}`}
              aria-label={`关键帧 ${i + 1}`}
              aria-pressed={current === i}
              onClick={() => choose(i)}
              ref={current === i ? active : null}
            >
              <DirectorAsset item={item} label={`关键帧 ${i + 1}`} />
              <span>
                <b>{i + 1}</b>
                {duration(timed[i]!)}
              </span>
            </button>
          ))}
        </div>
        <div className="direction-row">
          <IconButton small label={`前移关键帧 ${current + 1}`} disabled={current <= 0} onClick={() => swap(current - 1)}>
            <ArrowBack />
          </IconButton>
          <IconButton small label={`后移关键帧 ${current + 1}`} disabled={current >= images.length - 1} onClick={() => swap(current + 1)}>
            <ArrowForward />
          </IconButton>
          <MediaPicker
            store={store}
            kinds={['image']}
            label={`更换关键帧 ${current + 1}`}
            onPick={(item) => change(segments, images.with(current, item), current)}
          />
          <IconButton small label={`移除关键帧 ${current + 1}`} disabled={images.length === 1} onClick={remove}>
            <Trash />
          </IconButton>
          <small>{images.length === 1 ? '再添加一张图，编排两帧之间的动作' : '调序只移动画面，保留各段时长和提示词'}</small>
        </div>
      </section>
      <section aria-label="参考音色">
        <div className="direction-row">
          <strong>参考音色</strong>
          {audio && (
            <>
              <DirectorAsset key={audio.asset} item={audio} label="参考音色" />
              {audio.duration && <Chip>{lengthText(audio.duration)}</Chip>}
              <IconButton small label="移除音色" onClick={() => set({ kind: 'direct', segments }, images)}>
                <Trash />
              </IconButton>
            </>
          )}
          {!tool.audio ? (
            <small>安装「H3 关键帧音频」后可用</small>
          ) : !audio && media.length >= (tool.maxInputs ?? 13) ? (
            <small>素材数已达上限</small>
          ) : (
            <>
              <MediaPicker
                store={store}
                label={audio ? '更换音色' : '添加音色'}
                kinds={['audio']}
                onPick={(item) => set({ ...spec, audio: true }, [...images, item])}
              />
              <small>实验功能，WAV 或 MP3，每段都从头参考</small>
            </>
          )}
        </div>
      </section>
      {segments.length > 0 && (
        <section aria-label="分段提示词">
          <div className="direction-row" aria-live="polite">
            <strong>成片 {duration(total)}</strong>
            <Chip tone="video">
              {total} 帧 / {FPS} 帧每秒
            </Chip>
            <small>
              60 秒内还可用 {left} 帧（{duration(left)}），相邻段共享 1 帧
            </small>
            {sample >= 0 && segments.some((s) => !s.prompt.trim()) && (
              <button
                type="button"
                className="btn small"
                onClick={() =>
                  set({ ...spec, segments: segments.map((s) => (s.prompt.trim() ? s : { ...s, prompt: segments[sample]!.prompt })) })
                }
              >
                用第 {sample + 1} 段填入空白
              </button>
            )}
          </div>
          <div className="direction-ruler" aria-hidden="true">
            {segments.map(({ frames }, i) => (
              <span key={i} style={{ width: `${(100 * (frames - Number(i > 0))) / BUDGET}%` }} />
            ))}
          </div>
          {segments.map(({ frames, prompt }, i) => (
            <div className="direction-leg" key={i}>
              <label>
                关键帧 {i + 1} → {i + 2}
                <select aria-label={`第 ${i + 1} 段时长`} value={frames} onChange={(e) => edit(i, { frames: Number(e.target.value) })}>
                  {lengths.map((n) => (
                    <option key={n} value={n} disabled={n > left + frames}>
                      {duration(n)} / {n} 帧
                    </option>
                  ))}
                </select>
              </label>
              <div className="direction-write">
                <textarea
                  rows={2}
                  aria-label={`第 ${i + 1} 段提示词`}
                  maxLength={2000}
                  value={prompt}
                  placeholder="描述这两张图之间的动作、运镜和台词"
                  onChange={(e) => edit(i, { prompt: e.target.value })}
                />
                {prompt.length > 2000 && <small role="alert">这段提示词超过 2000 字，请缩短</small>}
              </div>
            </div>
          ))}
        </section>
      )}
    </div>
  )
}
