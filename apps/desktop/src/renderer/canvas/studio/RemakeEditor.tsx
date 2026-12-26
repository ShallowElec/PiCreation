import { editFrames, type StudioMedia } from '@picreation/kernel/shared/studio'
import { useLayoutEffect, useRef, useState } from 'react'
import { wordsOf } from '../../../shared/failure'
import { download } from '../../actions/files'
import { api } from '../../bridge'
import { Trash } from '../../icons'
import { holds } from '../../store'
import { MediaPicker, type EditorProps } from './fields'
import { FilmFormat, FilmFrame, FilmPreview, sampleTime, useClip } from './FilmPreview'

type Props = EditorProps<'remake'>
type Pin = { frame: number; image: StudioMedia }
const fps = 24

/** Capture the decoded, full-size original, even when the comparison image covers the preview. */
function extract(clip: ReturnType<typeof useClip>) {
  const { width, height } = clip.source
  const video = clip.player.current
  const time = sampleTime(clip.frame, fps, clip.duration)
  if (!(video instanceof HTMLVideoElement) || video.seeking || video.readyState < 2 || Math.abs(video.currentTime - time) > 0.001)
    throw new Error('当前帧还未就绪，请暂停后重试')
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) throw new Error('无法创建原帧图片')
  context.drawImage(video, 0, 0, width, height)
  return new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((blob) => {
      if (blob) resolve(blob)
      else reject(new Error('无法导出原帧，请重试'))
    }, 'image/png'),
  )
}

function Capture({ store, createCard, clip }: Pick<Props, 'store' | 'createCard'> & { clip: ReturnType<typeof useClip> }) {
  const [busy, wait] = useState(false)
  const [error, fail] = useState('')
  const [card, saved] = useState('')
  const [visit] = useState(() => store.operation())
  const [cuts] = useState(() => store.cuts)
  const active = useRef(true)
  useLayoutEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  const { width, height } = clip.source
  const disabled = busy || clip.playing || clip.status !== 'ready' || Math.max(width, height) > 4096
  const save = async (toCanvas: boolean) => {
    if (disabled) return
    const name = `原片 · 第 ${clip.frame} 帧`
    const check = () => {
      if (!active.current || !visit.here() || store.cuts !== cuts || !store.state.online || !holds(store.state, 'edit'))
        throw new Error('项目、连接或编辑权限已更改，请重新打开工具箱')
    }
    wait(true)
    fail('')
    saved('')
    try {
      check()
      const png = await extract(clip)
      if (toCanvas && createCard) {
        const bytes = new Uint8Array(await png.arrayBuffer())
        check()
        const asset = await api.importImage(bytes)
        check()
        await createCard({ kind: 'image', asset, width, height }, name)
        saved(name)
      } else {
        check()
        const url = URL.createObjectURL(png)
        download(url, `${name}.png`)
        setTimeout(() => URL.revokeObjectURL(url), 60_000)
      }
    } catch (e) {
      fail(wordsOf(e, '提取原帧失败，请检查视频格式').message)
    } finally {
      wait(false)
    }
  }
  return (
    <div className="film-capture">
      <div className="studio-picture-row">
        {createCard && (
          <button type="button" className="btn" onClick={() => void save(true)} disabled={disabled}>
            提取原帧到画布
          </button>
        )}
        <button type="button" className="btn" onClick={() => void save(false)} disabled={disabled}>
          导出原帧 PNG
        </button>
      </div>
      {busy && <small role="status">正在提取原帧…</small>}
      {error && <small role="alert">{error}</small>}
      {card && <small role="status">已新建「{card}」。回到画布改图后，在本片对应帧选择修改图。</small>}
    </div>
  )
}

export function RemakeEditor(props: Props) {
  const { spec, media, set, store } = props
  const source = media[0]!
  const duration = source.duration ?? 0
  const count = Math.max(1, editFrames(duration, spec.conform))
  const clip = useClip(source, { ...source, fps, duration: count / fps }, spec.frames[0] ?? 0)
  const pins = spec.frames.map((frame, i) => ({ frame, image: media[i + 1]! }))
  const current = pins.find((pin) => pin.frame === clip.frame)
  const position = (frame: number) => `${(100 * frame) / Math.max(1, count - 1)}%`
  const apply = (next: Pin[]) => {
    next.sort((a, b) => a.frame - b.frame)
    set({ ...spec, frames: next.map((pin) => pin.frame) }, [source, ...next.map((pin) => pin.image)])
  }
  const put = (image: StudioMedia) => {
    apply([...pins.filter((pin) => pin !== current), { frame: clip.frame, image }])
  }
  return (
    <div className="studio-picture studio-motion motion-editor film-tools">
      <div className="layout-workspace">
        <FilmPreview clip={clip} edited={current?.image} />
        <div className="film-pin-rail" role="group" aria-label="关键帧时间轴">
          <div>
            <i style={{ left: position(clip.frame) }} />
            {pins.map(({ frame }, i) => (
              <button
                type="button"
                key={frame}
                aria-label={`跳到第 ${frame} 帧`}
                aria-pressed={clip.frame === frame}
                style={{ left: position(frame) }}
                onClick={() => clip.toFrame(frame)}
              >
                {i + 1}
              </button>
            ))}
          </div>
          <small>第 0 帧</small>
          <small>24 帧/秒</small>
          <small>第 {count - 1} 帧</small>
        </div>
        <Capture store={store} clip={clip} {...(props.createCard && { createCard: props.createCard })} />
      </div>
      <aside>
        <section>
          <strong>修改图 · {pins.length}/2</strong>
          <small>提取原帧，改好后在相同帧号选回同尺寸图片。可用 1–2 张图，在全局提示词中描述全片的变化。</small>
          {clip.playing ? (
            <small>暂停后可添加或替换修改图。</small>
          ) : current || pins.length < 2 ? (
            <MediaPicker store={store} kinds={['image']} label={current ? '替换修改图' : '添加修改图'} onPick={put} />
          ) : (
            <small>已满两帧。可移动已有关键帧，或选中它替换修改图。</small>
          )}
          {pins.map(({ frame, image }, i) => (
            <div className="film-pin-pair" key={frame}>
              <button
                type="button"
                aria-label={`查看关键帧 ${i + 1}`}
                aria-pressed={clip.frame === frame}
                onClick={() => clip.toFrame(frame)}
              >
                <span>
                  <span>
                    <FilmFrame source={source} time={sampleTime(frame, fps, duration)} label={`第 ${frame} 帧原图`} />
                  </span>
                  原帧 · {frame}
                </span>
                <span>
                  <span>
                    <FilmFrame key={image.asset} source={image} time={0} label={`第 ${frame} 帧修改图`} />
                  </span>
                  修改图 · {i + 1}
                </span>
              </button>
              <div className="studio-motion-row">
                <button
                  className="btn"
                  type="button"
                  aria-label={`移动关键帧 ${i + 1} 到当前帧`}
                  disabled={!!current || clip.playing}
                  onClick={() => apply(pins.with(i, { frame: clip.frame, image }))}
                >
                  移到当前帧
                </button>
                <button className="btn" type="button" aria-label={`删除关键帧 ${i + 1}`} onClick={() => apply(pins.toSpliced(i, 1))}>
                  <Trash />
                </button>
              </div>
              {(image.width !== source.width || image.height !== source.height) && (
                <small role="alert">
                  修改图须为 {source.width} × {source.height} 像素，请替换。
                </small>
              )}
            </div>
          ))}
        </section>
        <FilmFormat source={source} spec={spec} change={(conform) => set({ ...spec, conform })} />
      </aside>
    </div>
  )
}
