import { assetUrl } from '@picreation/kernel/shared/api'
import { audioTracks, framesLeft, type Cut, type FilmSource, type SoundClip } from '@picreation/kernel/shared/timeline'
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type SyntheticEvent } from 'react'
import { ArrowBack, ArrowForward, Headphones, Play } from '../icons'
import { timecode } from './assemble'
import { markAt, markedRange, type Destination, type Marks } from './source'

const tracks: Record<SoundClip['track'], string> = { dialogue: '对白', ambience: '环境', effects: '音效', music: '配乐' }

interface Props {
  source: FilmSource
  cut: Cut
  marks: Marks
  onMark(marks: Marks): void
  replaceId?: string
  pastPicture: boolean
  readOnly: boolean
  playing: boolean
  onPlay(): void
  onPlace(source: FilmSource, destination: Destination, take: { inFrame: number; frames: number }): void
}

/** The source playhead is local: auditioning and setting I/O never move the programme playhead. */
export function SourceMonitor({ source, cut, marks, onMark, replaceId, pastPicture, readOnly, playing, onPlay, onPlace }: Props) {
  const { fps, locked } = cut
  const box = useRef<HTMLElement>(null)
  const player = useRef<HTMLMediaElement | null>(null)
  const [duration, setDuration] = useState(source.duration)
  const [at, setAt] = useState(marks.start ?? 0)
  const [running, setRunning] = useState(false)
  const [failed, setFailed] = useState(false)
  const [track, setTrack] = useState(() => audioTracks.find((t) => !locked.includes(t)) ?? 'dialogue')
  const still = source.kind === 'image'
  const audio = source.kind === 'audio'
  const file = duration && !source.duration ? { ...source, duration } : source
  const length = still ? 3 * fps : duration ? Math.max(0, framesLeft({ source: file, inFrame: 0 }, fps)) : 0
  const { start, end } = markedRange(marks, length)
  const frames = end - start
  const src = assetUrl(source.asset)
  const frame = Math.max(0, Math.min(at, length - 1))
  const seek = (to: number) => {
    const next = Math.max(0, Math.min(length - 1, to))
    const media = player.current
    if (media) {
      media.pause()
      media.currentTime = next / fps
    }
    setAt(next)
  }
  const play = () => {
    const media = player.current
    if (!media || failed || !length) return
    if (running) return media.pause()
    onPlay()
    const from = frame < start || frame >= end - 1 ? start : frame
    media.currentTime = from / fps
    void media.play().catch((error: unknown) => {
      if (error instanceof DOMException && error.name === 'AbortError') return
      setFailed(true)
    })
  }
  useEffect(() => {
    box.current?.focus()
    const media = player.current
    return () => media?.pause()
  }, [])
  useLayoutEffect(() => {
    if (playing) player.current?.pause()
  }, [playing])
  useEffect(() => {
    if (!running) return
    const media = player.current!
    let animation = 0
    const tick = () => {
      const next = Math.floor(media.currentTime * fps)
      if (next >= end) {
        media.pause()
        media.currentTime = (end - 1) / fps
        setAt(end - 1)
      } else {
        setAt(next)
        animation = requestAnimationFrame(tick)
      }
    }
    animation = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(animation)
  }, [running, end, fps])
  const mediaProps = {
    src,
    'aria-label': `源素材 ${source.name}`,
    onLoadedMetadata: ({ currentTarget }: SyntheticEvent<HTMLMediaElement>) => {
      if (Number.isFinite(currentTarget.duration) && currentTarget.duration > 0) setDuration(currentTarget.duration)
      else if (!source.duration) setFailed(true)
      currentTarget.currentTime = at / fps
    },
    onPlay: () => setRunning(true),
    onPause: () => setRunning(false),
    onEnded: () => setAt(length - 1),
    onError: () => setFailed(true),
  }
  const mark = (edge: 'start' | 'end') => onMark(markAt(marks, edge, frame, length))
  const keyboard = (event: KeyboardEvent<HTMLElement>) => {
    if (!length || event.ctrlKey || event.metaKey || event.altKey || event.nativeEvent.isComposing) return
    const key = event.key.toLowerCase()
    if (key === 'i') mark('start')
    else if (key === 'o') mark('end')
    else if ((event.target as Element).closest('select')) return
    else if (key === ' ' && !still) play()
    else if (key === 'arrowleft' || key === 'arrowright') seek(frame + (key === 'arrowleft' ? -1 : 1))
    else return
    event.preventDefault()
    event.stopPropagation()
  }
  const place = (target: Destination) => {
    player.current?.pause()
    onPlace(file, target, { inFrame: start, frames })
  }
  const replacement = replaceId && (
    <button type="button" onClick={() => place({ kind: 'replace', id: replaceId })} data-tip="使用源选段的时长">
      替换所选
    </button>
  )
  return (
    <section ref={box} aria-label="源监视器" className="film-source" tabIndex={-1} onKeyDown={keyboard}>
      <b data-tip={source.name}>{source.name}</b>
      <div className="film-source-screen">
        {still ? (
          <img src={src} alt={source.name} onError={mediaProps.onError} />
        ) : audio ? (
          <>
            <Headphones />
            <audio {...mediaProps} ref={(node) => void (player.current = node)} preload="metadata" />
          </>
        ) : (
          <video {...mediaProps} ref={(node) => void (player.current = node)} playsInline preload="auto" />
        )}
      </div>
      {failed ? (
        <span role="alert">无法预览，请检查源文件</span>
      ) : !length ? (
        <span role="status">{duration ? '素材不足一帧' : '正在读取素材…'}</span>
      ) : null}
      {length > 0 && (
        <>
          <label className="film-source-scrub">
            <span style={{ left: `${(100 * start) / length}%`, width: `${(100 * frames) / length}%` }} />
            <input
              type="range"
              aria-label="源播放头"
              aria-valuetext={timecode(frame, fps)}
              min={0}
              max={length - 1}
              value={frame}
              onChange={(event) => seek(Number(event.target.value))}
            />
          </label>
          <div className="film-source-clock">
            <button type="button" aria-label="源上一帧" disabled={!frame} onClick={() => seek(frame - 1)}>
              <ArrowBack />
            </button>
            {!still && (
              <button type="button" aria-label={running ? '暂停源素材' : '播放选段'} disabled={failed} onClick={play}>
                <Play playing={running} />
              </button>
            )}
            <button type="button" aria-label="源下一帧" disabled={frame >= length - 1} onClick={() => seek(frame + 1)}>
              <ArrowForward />
            </button>
            <output>{timecode(frame, fps)}</output>
          </div>
          <div className="film-source-marks">
            <button type="button" aria-label="设置源入点" data-tip="设为入点 I" onClick={() => mark('start')}>
              I {timecode(start, fps)}
            </button>
            <button type="button" aria-label="设置源出点" data-tip="设为出点 O" onClick={() => mark('end')}>
              O {timecode(end - 1, fps)}
            </button>
          </div>
          <div className="film-source-length">
            <span>选段 {timecode(frames, fps)}</span>
            <button type="button" disabled={marks.start === undefined && marks.end === undefined} onClick={() => onMark({})}>
              清除出入点
            </button>
          </div>
          {!readOnly && (
            <div className="film-source-actions">
              {audio ? (
                <>
                  <select aria-label="目标音轨" value={track} onChange={(event) => setTrack(event.target.value as SoundClip['track'])}>
                    {audioTracks.map((item) => (
                      <option key={item} value={item} disabled={locked.includes(item)}>
                        {tracks[item]}
                      </option>
                    ))}
                  </select>
                  {replacement}
                  <button type="button" disabled={locked.includes(track)} onClick={() => place({ kind: 'audio', track })}>
                    放到播放头
                  </button>
                  <button type="button" disabled={locked.includes(track)} onClick={() => place({ kind: 'audio', track, lane: 'new' })}>
                    新建音轨
                  </button>
                </>
              ) : (
                <>
                  {replacement ?? (
                    <button type="button" onClick={() => place({ kind: 'append' })}>
                      追加到末尾
                    </button>
                  )}
                  <button type="button" onClick={() => place({ kind: 'overlay' })} data-tip="在播放头新建叠加轨">
                    叠加画面
                  </button>
                  <button type="button" disabled={pastPicture} onClick={() => place({ kind: 'insert' })}>
                    插入
                  </button>
                  <button type="button" disabled={pastPicture} onClick={() => place({ kind: 'overwrite' })}>
                    覆盖
                  </button>
                  {pastPicture && <small>插入或覆盖时，请先将播放头移到主画面轨内</small>}
                </>
              )}
            </div>
          )}
        </>
      )}
    </section>
  )
}
