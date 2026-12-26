import { studioDefault } from '@picreation/kernel/shared/studio'
import { useLayoutEffect, useRef, useState } from 'react'
import { Play, Trash } from '../../icons'
import { Field, Slider } from '../controls'
import { MediaPicker, mediaUrl, type EditorProps } from './fields'
import { PictureSurface } from './PictureSurface'
import { StudioWave } from './StudioWave'
import { FrameBar } from './TrackEditor'
import { useFaceBox } from './useFaceBox'
import './castEditors.css'

type Props = EditorProps<'lip'>
type Load = 'loading' | 'ready' | 'failed'
type Track = 'original' | 'dub'
const seconds = (value: number) => `${Number(value.toFixed(3))} 秒`

/** The picture is the master clock. Coast through small decoder jitter; never let the voice run through a stalled frame. */
function followVideo(video: HTMLVideoElement, voice: HTMLAudioElement, offset: number, failed: () => void) {
  let id: number
  let request: Promise<void> | undefined
  const stop = () => {
    request = undefined
    voice.pause()
  }
  const tick = () => {
    const time = video.currentTime - offset
    if (video.paused || video.seeking || video.readyState < 3 || time < 0 || time >= voice.duration) {
      if (!voice.paused) stop()
    } else if (!voice.seeking && !(voice.ended && time > voice.duration - 0.05)) {
      if (voice.paused || Math.abs(voice.currentTime - time) > 0.05) voice.currentTime = time
      if (voice.paused) {
        const pending = voice.play()
        request = pending
        void pending.catch(() => {
          if (request === pending) failed()
        })
      }
    }
    id = requestAnimationFrame(tick)
  }
  tick()
  return () => {
    cancelAnimationFrame(id)
    stop()
  }
}

function LipPlayer({ media, spec, set, overlap }: Pick<Props, 'media' | 'spec' | 'set'> & { overlap: boolean }) {
  const source = media[0]!
  const dub = media[1]
  const fps = source.fps ?? 0
  const last = Math.max(0, Math.round((source.duration ?? 0) * fps) - 1)
  const video = useRef<HTMLVideoElement>(null)
  const voice = useRef<HTMLAudioElement>(null)
  const [frame, show] = useState(0)
  const [picture, load] = useState<Load>('loading')
  const [sound, hear] = useState<Load>('loading')
  const [playing, play] = useState<Track>()
  const [error, tell] = useState('')
  const face = useFaceBox(source, spec.face, (box) => set({ ...spec, face: box }))
  const ready = picture === 'ready'
  const audible = ready && sound === 'ready' && overlap
  const at = fps ? frame / fps : 0
  const seek = (next: number) => {
    play(undefined)
    show(next)
    const el = video.current!
    if (el.readyState && fps && el.currentTime !== next / fps) {
      load('loading')
      el.currentTime = next / fps
    }
  }
  const syncFrame = (el: HTMLVideoElement) => {
    if (!el.seeking) show(Math.min(last, Math.floor(el.currentTime * fps + 1e-6)))
  }
  const toggle = (track: Track) => {
    tell('')
    if (track === playing) return play(undefined)
    if (video.current!.ended) seek(0)
    play(track)
  }
  useLayoutEffect(() => {
    play(undefined)
    hear('loading')
    tell('')
  }, [dub?.asset])
  useLayoutEffect(() => {
    if (!playing) return
    const el = video.current!
    let active = true
    void el.play().catch(() => {
      if (!active) return
      play(undefined)
      tell('无法播放视频，请重试或更换视频。')
    })
    return () => {
      active = false
      el.pause()
    }
  }, [playing])
  useLayoutEffect(() => {
    if (playing !== 'dub' || !voice.current) return
    if (!overlap) {
      play(undefined)
      return
    }
    return followVideo(video.current!, voice.current, spec.offset, () => {
      play(undefined)
      tell('无法试听配音，请重试或更换音频。')
    })
  }, [playing, spec.offset, overlap, dub?.asset])
  return (
    <div className="layout-workspace">
      <div className="layout-tools" role="group" aria-label="对口型预览">
        <button type="button" disabled={!ready && playing !== 'original'} onClick={() => toggle('original')}>
          <Play playing={playing === 'original'} />
          {playing === 'original' ? '暂停原声' : '播放原声'}
        </button>
        {dub && (
          <button type="button" disabled={!audible && playing !== 'dub'} onClick={() => toggle('dub')}>
            <Play playing={playing === 'dub'} />
            {playing === 'dub' ? '暂停配音' : '试听配音'}
          </button>
        )}
        <button type="button" disabled={!ready} onClick={face.center}>
          脸框居中
        </button>
      </div>
      <PictureSurface
        label="配音人脸"
        description={face.description}
        source={source}
        ready={ready}
        revision={spec}
        onStart={(p) => {
          play(undefined)
          return face.onStart(p)
        }}
        onKeyDown={face.onKeyDown}
        customMedia={
          <video
            ref={video}
            src={mediaUrl(source.asset)}
            aria-label="口型原视频"
            playsInline
            muted={playing !== 'original'}
            preload="auto"
            onLoadedMetadata={(e) => {
              if (frame && fps) e.currentTarget.currentTime = frame / fps
            }}
            onLoadedData={(e) => {
              if (!e.currentTarget.seeking) load('ready')
            }}
            onSeeking={() => load('loading')}
            onSeeked={(e) => {
              if (e.currentTarget.seeking) return
              syncFrame(e.currentTarget)
              load('ready')
            }}
            onWaiting={() => load('loading')}
            onCanPlay={(e) => {
              if (!e.currentTarget.seeking) load('ready')
            }}
            onTimeUpdate={(e) => syncFrame(e.currentTarget)}
            onPause={(e) => {
              if (e.currentTarget.paused) {
                syncFrame(e.currentTarget)
                play(undefined)
              }
            }}
            onEnded={() => play(undefined)}
            onError={() => {
              play(undefined)
              load('failed')
            }}
          />
        }
      >
        {ready ? (
          face.overlay
        ) : (
          <span className="studio-frame-note" role={picture === 'failed' ? 'alert' : 'status'}>
            {picture === 'failed' ? '无法预览，请更换视频。' : '正在读取视频帧…'}
          </span>
        )}
      </PictureSurface>
      <FrameBar source={source} frame={frame} seek={seek} />
      {dub && overlap && (
        <StudioWave
          source={dub}
          time={Math.min(dub.duration!, Math.max(0, at - spec.offset))}
          seek={(time) => seek(Math.max(0, Math.min(last, Math.round((time + spec.offset) * fps))))}
        />
      )}
      {dub && (
        <div className="layout-hint">
          <audio
            ref={voice}
            key={dub.asset}
            aria-label="配音音轨"
            src={mediaUrl(dub.asset)}
            preload="auto"
            onLoadedData={() => hear('ready')}
            onError={() => {
              if (playing === 'dub') play(undefined)
              hear('failed')
            }}
          />
          {sound === 'failed' ? (
            <span role="alert">配音无法读取，请更换音频。</span>
          ) : sound === 'loading' ? (
            <span role="status">正在读取配音…</span>
          ) : (
            <>
              <span>
                {at >= spec.offset && at < spec.offset + (dub.duration ?? 0) ? `配音位置 ${seconds(at - spec.offset)}` : '此帧静音'}
              </span>
              <button
                type="button"
                disabled={!ready || !!playing || !fps || at > 10 || at === spec.offset}
                onClick={() => set({ ...spec, offset: at })}
              >
                配音从此帧开始
              </button>
            </>
          )}
        </div>
      )}
      {error && (
        <small className="layout-hint" role="alert">
          {error}
        </small>
      )}
    </div>
  )
}

export function LipEditor({ store, spec, media, set }: Props) {
  const source = media[0]!
  const dub = media[1]
  const { face, offset } = spec
  const fps = source.fps ?? 0
  const duration = source.duration ?? 0
  const start = Math.max(0, offset)
  const end = Math.min(duration, offset + (dub?.duration ?? 0))
  const overlap = fps > 0 && end - start >= 1 / fps
  const width = Math.floor((face[2] - face[0]) * source.width)
  const height = Math.floor((face[3] - face[1]) * source.height)
  const shift = (value: number) => set({ ...spec, offset: Math.max(-10, Math.min(10, value)) })
  return (
    <div className="studio-picture studio-motion studio-lip">
      <LipPlayer key={source.asset} media={media} spec={spec} set={set} overlap={overlap} />
      <aside>
        <section>
          <div className="studio-motion-row">
            <strong>固定脸框</strong>
            <small className={Math.min(width, height) < 64 ? 'studio-caution' : undefined}>
              {width} × {height} 像素
            </small>
          </div>
          <small>拖框紧贴整张正脸，从额头到下巴，宽高至少 64 像素。让嘴居中，对齐两侧短线。拖手柄移动，拖角调大小。</small>
          <small>脸框不跟踪。拖动进度条检查整段，头部移动或切镜请先分段。视频限 60 秒内，每秒 1–60 帧。</small>
          <MediaPicker
            store={store}
            kinds={['video']}
            label="更换原视频"
            onPick={(video) => {
              if (source.asset === video.asset) return
              const next = studioDefault('lip', video).spec
              if (next.kind === 'lip') set(next, media.with(0, video))
            }}
          />
        </section>
        <section>
          <div className="studio-motion-row">
            <strong>配音</strong>
            <small>WAV / MP3{dub?.duration ? ` · ${seconds(dub.duration)}` : ''}</small>
          </div>
          <div className="studio-motion-row">
            <MediaPicker
              store={store}
              kinds={['audio']}
              label={dub ? '更换配音' : '选择配音'}
              onPick={(audio) => {
                if (audio.asset.endsWith('.mp4')) throw new Error('请选择 WAV 或 MP3 配音文件')
                if (audio.asset !== dub?.asset) set({ ...spec, offset: 0 }, [source, audio])
              }}
            />
            {dub && (
              <button
                type="button"
                className="btn"
                aria-label="移除配音"
                data-tip="移除配音"
                onClick={() => set({ ...spec, offset: 0 }, [source])}
              >
                <Trash />
              </button>
            )}
          </div>
          {dub && (
            <>
              <Field label="配音偏移">
                <Slider name="配音偏移" value={offset} min={-10} max={10} step={0.001} format={seconds} onCommit={shift} />
              </Field>
              <div className="studio-motion-row">
                <button type="button" className="btn small" disabled={!fps || offset <= -10} onClick={() => shift(offset - 1 / fps)}>
                  提前 1 帧
                </button>
                <button type="button" className="btn small" disabled={!offset} onClick={() => shift(0)}>
                  归零
                </button>
                <button type="button" className="btn small" disabled={!fps || offset >= 10} onClick={() => shift(offset + 1 / fps)}>
                  延后 1 帧
                </button>
              </div>
              {overlap ? (
                <>
                  <div className="cast-sound-window" aria-hidden="true">
                    <i style={{ left: `${(100 * start) / duration}%`, width: `${(100 * (end - start)) / duration}%` }} />
                  </div>
                  <small>
                    画面 {+start.toFixed(3)}–{seconds(end)} 使用配音 {+(start - offset).toFixed(3)}–{seconds(end - offset)}。
                  </small>
                </>
              ) : (
                <small role="alert">配音与画面至少要重叠一帧，请调整偏移。</small>
              )}
            </>
          )}
          <small>正值延后，负值剪去开头。配音替换全部原声，超出截断，不足补静音。试听只校准声音，生成时仅在配音时段修改口型。</small>
          <small>请使用已获授权的人像和声音。模型需自行提供。</small>
        </section>
      </aside>
    </div>
  )
}
