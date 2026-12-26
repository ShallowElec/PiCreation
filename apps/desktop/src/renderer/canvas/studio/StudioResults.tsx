import { thumbUrl } from '@picreation/kernel/shared/api'
import type { Result } from '@picreation/kernel/shared/image'
import { studioMedia, type StudioMedia } from '@picreation/kernel/shared/studio'
import { useState } from 'react'
import { confidence, DetectedLines, editOf, ReadingList, readings } from './DetectedLines'
import { outputLabel, type EditorProps } from './fields'
import { checkEdits, lettering } from './lettering'
import { PictureSurface } from './PictureSurface'
import { Preview } from './Preview'

type Props = {
  result: Result
  busy: boolean
  online: boolean
  chooseMedia(media: StudioMedia): void
  save(media: StudioMedia, name: string): void
  retype: EditorProps<'ocr'>['retype']
}

export function resultsTitle(result: Result) {
  const { lines, instances, cameras } = result.studioData ?? {}
  if (lines) return `识别文字 · ${lines.length} 行`
  if (instances) return `主体蒙版 · ${instances.length} 个`
  if (cameras) return `深度图与相机 · ${cameras.length} 个视角`
  if (result.made?.recipe.creation?.studio?.spec.kind === 'colorize') return `上色结果 · ${(result.extras?.length ?? 0) + 1} 帧`
  if (result.extras?.length) return result.kind === 'audio' ? '试听分离结果' : `查看附件 · ${result.extras.length} 份`
}

function TextResults({ result, retype }: Pick<Props, 'result' | 'retype'>) {
  const [active, select] = useState(0)
  const source = studioMedia(result)
  const spec = result.made?.recipe.creation?.studio?.spec
  const info = lettering(result, source)
  const rows = readings(info, info.expected)
  const edit = retype ? (i: number) => retype([editOf(rows[i]!)]) : undefined
  const table = { rows, active, select, edit }
  const checks = spec?.kind === 'retype' && info.lines ? checkEdits(spec.edits, info.lines) : []
  return (
    <div className="studio-picture studio-vision">
      <div>
        <PictureSurface
          source={source}
          label="识别结果"
          className="studio-inspect"
          description={edit ? '双击文字框，或用上下键选择后回车改写' : '用上下键选择文字框查看识别结果'}
          onStart={() => undefined}
          onKeyDown={(event) => {
            if (!rows.length || event.altKey || event.ctrlKey || event.metaKey) return
            if (event.key === 'ArrowUp') select(Math.max(0, active - 1))
            else if (event.key === 'ArrowDown') select(Math.min(active + 1, rows.length - 1))
            else if (event.key === 'Enter' && edit && rows[active]?.line) edit(active)
            else return
            event.preventDefault()
          }}
        >
          <DetectedLines {...table} />
        </PictureSurface>
        <small>
          {!info.lines?.length
            ? '未识别到文字，请检查画面清晰度。'
            : edit
              ? '双击文字框或用列表中的改写按钮进入精准改字。'
              : '安装本机精准改字模型后可直接改写文字框。'}
        </small>
      </div>
      <aside>
        {!!checks.length && (
          <section>
            <strong>改字复检 · 生成 {result.studioData?.passes} 次</strong>
            {checks.map(({ text, issue }, i) => (
              <small key={i} className={issue ? 'studio-warn' : ''}>
                {i + 1}. {text} · {issue ?? '一致'}
              </small>
            ))}
          </section>
        )}
        {!!rows.length && (
          <section>
            <strong>识别文字与置信度</strong>
            <ReadingList {...table} />
          </section>
        )}
      </aside>
    </div>
  )
}

function matrix(values: number[], columns: number) {
  return Array.from({ length: 3 }, (_, row) => values.slice(row * columns, (row + 1) * columns).join('  ')).join('\n')
}

function Details({ result, index }: { result: Result; index: number }) {
  const { instances, cameras } = result.studioData ?? {}
  const instance = instances?.[index - 1]
  const camera = cameras?.[index - 1]
  if (instance) {
    const [x, y, r, b] = instance.box
    return (
      <small>
        置信度 {confidence(instance.score)} · 左上 ({Math.floor(x * result.width)}, {Math.floor(y * result.height)}) 到右下 (
        {Math.ceil(r * result.width)}, {Math.ceil(b * result.height)}) 像素
      </small>
    )
  }
  if (camera)
    return (
      <div className="studio-camera">
        <small>16 位深度图，近暗远亮，0 为无效值。相机坐标向右、向下、向前，尺度为相对值。</small>
        <strong>相机内参 · 原图像素</strong>
        <pre tabIndex={0}>{matrix(camera.intrinsics, 3)}</pre>
        <strong>外参 · 世界到相机</strong>
        <pre tabIndex={0}>{matrix(camera.extrinsics, 4)}</pre>
      </div>
    )
  if (cameras) return <small>选择视角查看对应的深度图与相机参数。</small>
  if (instances) return <small>蒙版顺序与图层从下到上一致。白色为主体，黑色为背景。</small>
}

export function StudioResults({ result, online, busy, save, chooseMedia: chooseMedia, retype }: Props) {
  const [index, select] = useState(0)
  if (result.studioData?.lines) return <TextResults result={result} retype={retype} />
  const outputs = [studioMedia(result), ...(result.extras ?? [])]
  const preview = (i: number) => {
    const media = outputs[i]!
    const label = outputLabel(result, i)
    return (
      <div className="studio-output" key={i}>
        <Preview media={media} label={label} wave={media.kind === 'audio'} />
        <div className="studio-picture-row">
          <button type="button" className="btn" disabled={busy} onClick={() => chooseMedia(media)}>
            用作创作素材
          </button>
          <button type="button" className="btn primary" data-studio-save={i} disabled={busy || !online} onClick={() => save(media, label)}>
            {label}另存为新卡
          </button>
        </div>
      </div>
    )
  }
  if (result.kind === 'audio') {
    const original = result.made?.recipe.creation?.studio?.media[0]
    return (
      <div
        className="studio-stems"
        onPlayCapture={(event) => {
          for (const player of event.currentTarget.querySelectorAll<HTMLMediaElement>('audio,video')) {
            if (player !== event.target && !player.paused) player.pause()
          }
        }}
      >
        {original && <Preview media={original} label="原始素材" wave />}
        {outputs.map((_, i) => (
          <section key={i} data-studio-output={i}>
            {preview(i)}
          </section>
        ))}
      </div>
    )
  }
  return (
    <div className="studio-picture studio-outputs">
      <div>
        {preview(index)}
        <Details result={result} index={index} />
      </div>
      <aside aria-label="选择预览文件">
        {outputs.map((media, i) => {
          const label = outputLabel(result, i)
          const still = media.kind === 'image' ? media.asset : media.poster
          const subject = result.studioData?.instances?.[i - 1]
          return (
            <button
              type="button"
              key={i}
              data-studio-output={i}
              aria-label={`预览${label}`}
              aria-pressed={index === i}
              disabled={busy}
              onClick={() => select(i)}
            >
              {still && <img loading="lazy" draggable={false} src={thumbUrl(still, 256)} alt="" />}
              <span>{label}</span>
              {subject && <small>{confidence(subject.score)}</small>}
            </button>
          )
        })}
      </aside>
    </div>
  )
}
