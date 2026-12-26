import { assetUrl, thumbUrl } from '@picreation/kernel/shared/api'
import type { Result } from '@picreation/kernel/shared/image'
import { newScene } from '@picreation/kernel/shared/scene3d'
import { studioAccepts, studioDefault, studioMedia, type Studio, type StudioMedia } from '@picreation/kernel/shared/studio'
import { useMemo, useState, type ReactNode } from 'react'
import { download } from '../../actions/files'
import type { Choice, Start } from './actions'
import { confidence, DetectedLines, editOf, ReadingList, readings } from './DetectedLines'
import { MediaPicker, outputLabel, StudioExport, type EditorProps } from './fields'
import { checkEdits, lettering } from './lettering'
import { PictureSurface } from './PictureSurface'
import { PinInspection } from './PinsEditor'
import { Preview } from './Preview'
import { SceneViewport } from './SceneViewport'

type Props = {
  start: Start
  result: Result
  busy: boolean
  online: boolean
  options: Choice[]
  begin(choice: Choice, source: StudioMedia): void
  create(choice: Choice, studio: Studio): void
  edit(studio: Studio): void
  maskTools(clip: StudioMedia, mask: StudioMedia): ReactNode
  selectVoice(index: number): void
  chooseMedia(media: StudioMedia): void
  save(media: StudioMedia, name: string, lineart?: boolean): void
  retype: EditorProps<'ocr'>['retype']
}

export function resultsTitle(result: Result) {
  if (result.mesh) return '查看 3D 模型'
  const { lines, instances, cameras, art, lut, words, pinFrames, pages } = result.studioData ?? {}
  if (art) return `矢量路径 · ${art.paths.length} 条`
  if (lut) return '查看调色表'
  if (words) return `台词时码 · ${words.length} 个字词`
  if (pinFrames) return `追踪轨迹 · ${pinFrames.length} 帧`
  if (pages) return `漫画标注 · ${pages.length} 页`
  if (lines) return `识别文字 · ${lines.length} 行`
  if (instances) return `主体蒙版 · ${instances.length} 个`
  if (cameras) return `深度图与相机 · ${cameras.length} 个视角`
  const kind = result.made?.recipe.creation?.studio?.spec.kind
  const extras = result.extras?.length ?? 0
  if (kind === 'colorize') return `上色结果 · ${extras + 1} 帧`
  if (kind === 'ink') return `提线结果 · ${extras + 1} 张`
  if (kind === 'tween') return `线稿补间 · ${extras} 帧`
  if (kind === 'matte' || kind === 'keyer') return '抠像、蒙版与前景'
  if (kind === 'voice') return '试听声音方案'
  if (kind === 'clean' || kind === 'tryon') return `查看${outputLabel(result, 0)}`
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
  const { instances, cameras, art, lut, words, pages, pinFrames } = result.studioData ?? {}
  if (art)
    return (
      <small>
        {art.width} × {art.height} · {art.paths.length} 条矢量路径。公开分享时请明确标注由 AI 生成。
      </small>
    )
  if (lut) return <small>17 × 17 × 17 三维调色表。导出的是完整色调，不含混合强度。</small>
  if (words) {
    const uncertain = words.filter((word) => word.uncertain).length
    return (
      <small>
        {words.length} 个字词{uncertain ? ` · ${uncertain} 个时码待确认，请校对后再导出字幕。` : ' · 可导出字幕或剪入时间线。'}
      </small>
    )
  }
  if (pinFrames)
    return (
      <small>
        {pinFrames[0]?.length} 个追踪点 · {pinFrames.length} 帧，可在「轨迹生成」中复用。
      </small>
    )
  const page = pages?.[index]
  if (page)
    return (
      <div className="studio-plan">
        <strong>
          {page.panels.length} 格 · {page.characters.length} 个人物 · {page.dialogue.length} 段对白
        </strong>
        {page.dialogue.map((line, i) => (
          <p key={i}>
            {line.panel !== undefined && `第 ${line.panel + 1} 格 · `}
            {line.speaker ?? '未知说话人'}：{line.text || '未识别文字'}
          </p>
        ))}
      </div>
    )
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

/** Only the displayed drawing becomes an editable control map. Batch handoffs always use the original file order. */
function LineTransfers({
  start,
  result,
  options,
  create,
  outputs,
  busy,
}: Pick<Props, 'start' | 'result' | 'options' | 'create' | 'busy'> & { outputs: StudioMedia[] }) {
  const [sample, pick] = useState<StudioMedia>()
  const original = result.made!.recipe.creation!.studio!
  const ink = original.spec.kind === 'ink'
  const lines = ink ? outputs : result.extras
  if (!lines?.length) return null
  const tween = ink && options.find((c) => c.tool.kind === 'tween')
  const colorize = options.find((c) => c.tool.kind === 'colorize')
  const send = (choice: Choice, media: StudioMedia[]) => create(choice, { ...studioDefault(choice.tool.kind, media[0]), media })
  const first = original.media[0]!
  const picker = { store: start.visit.store, kinds: ['image'] as StudioMedia['kind'][], handoff: 'colorize' as const }
  return (
    <div className="studio-picture-row" inert={busy}>
      {tween && (
        <button
          type="button"
          className="btn"
          data-studio-handoff="tween"
          onClick={() => send(tween, lines.length > 1 ? [lines[0]!, lines.at(-1)!] : lines)}
        >
          {lines.length > 1 ? '首尾线稿补间' : '用作补间首帧'}
        </button>
      )}
      {colorize &&
        (!ink ? (
          <MediaPicker {...picker} label="选择首帧彩稿并上色" onPick={(color) => send(colorize, [color, first, ...lines])} />
        ) : lines.length > 1 ? (
          <button type="button" className="btn" data-studio-handoff="colorize" onClick={() => send(colorize, [first, ...lines])}>
            按首张原画为其余线稿上色
          </button>
        ) : (
          <>
            <MediaPicker {...picker} label={sample ? '更换上色参考' : '选择上色参考'} onPick={pick} />
            {sample && (
              <MediaPicker
                store={picker.store}
                kinds={picker.kinds}
                label="选择参考图对应线稿"
                onPick={(line) => send(colorize, [sample, line, ...lines])}
              />
            )}
          </>
        ))}
    </div>
  )
}

function ResultActions({ result, busy, edit, create, options, maskTools }: Props) {
  const recipe = result.made?.recipe
  const studio = recipe?.creation?.studio
  const data = result.studioData
  const { words, art, lut } = data ?? {}
  const spec = studio?.spec
  const align = spec?.kind === 'voice' && options.find((c) => c.tool.kind === 'align' && c.tool.audio)
  const mask = result.extras?.[0]
  const label =
    spec?.kind === 'voice'
      ? '复用声音方案'
      : spec?.kind === 'align'
        ? '校对台词'
        : spec?.kind === 'manga'
          ? '编辑漫画拆解'
          : spec?.kind === 'pins'
            ? '查看追踪点'
            : spec?.kind === 'grade' && lut
              ? '复用调色表'
              : spec?.kind === 'vector' && art
                ? '编辑矢量路径'
                : undefined
  const open = (studio: Studio) => {
    const { spec, media } = studio
    if (spec.kind === 'vector' && art) edit({ media, spec: { ...spec, art } })
    else if (spec.kind === 'grade' && lut) edit({ media: [media[0]!], spec: { ...spec, lut } })
    else edit(studio)
  }
  return (
    <div className="studio-picture-row studio-result-actions">
      {studio && label && (
        <button type="button" className="btn" disabled={busy} onClick={() => open(studio)}>
          {label}
        </button>
      )}
      {align && recipe && spec?.kind === 'voice' && (
        <button
          type="button"
          className="btn"
          disabled={busy}
          data-studio-handoff="align"
          onClick={() =>
            create(align, { media: [studioMedia(result)], spec: { kind: 'align', transcript: recipe.prompt, language: spec.language } })
          }
        >
          用配音对齐台词
        </button>
      )}
      {mask && studio && (spec?.kind === 'matte' || spec?.kind === 'keyer') && maskTools(studio.media[0]!, mask)}
      {data && art && <StudioExport data={data} format="svg" disabled={busy} />}
      {data && lut && <StudioExport data={data} format="cube" disabled={busy} />}
      {data && words && <StudioExport data={data} format="srt" disabled={busy || words.some((word) => word.uncertain)} />}
      {data && <StudioExport data={data} format="json" disabled={busy} />}
    </div>
  )
}

function MeshResult({ result, mesh, busy, online, options, begin, edit, save }: Props & { mesh: string }) {
  // Inspect the exported model as one object. Reapplying the original scene would transform it twice.
  const [spec] = useState(newScene)
  const media = useMemo(() => [studioMedia(result)], [result])
  const source = media[0]!
  const original = result.made?.recipe.creation?.studio
  const kind = original?.spec.kind
  const scene = options.find((c) => c.tool.kind === 'scene3d' && studioAccepts(c.tool, source))
  const disabled = busy || !online
  return (
    <div className="studio-picture studio-mesh">
      <div>
        {online && <SceneViewport spec={spec} media={media} />}
        <div className="studio-picture-row">
          {scene && (
            <button
              type="button"
              className="btn primary"
              disabled={disabled}
              data-studio-handoff="scene3d"
              onClick={() => begin(scene, source)}
            >
              用模型新建场景
            </button>
          )}
          {original && (kind === 'scene3d' || kind === 'model3d') && (
            <button type="button" className="btn" disabled={disabled} data-studio-edit={kind} onClick={() => edit(original)}>
              {kind === 'scene3d' ? '编辑原场景' : '重新建模'}
            </button>
          )}
        </div>
        {kind === 'scene3d' && <small>新场景把模型作为一个整体。要分别修改物体、灯光和相机，请编辑原场景。</small>}
        {!scene && <small>请先在工具列表配置本机「三维场景」。</small>}
      </div>
      <aside>
        <Preview media={source} label={outputLabel(result, 0)} />
        <div className="studio-picture-row">
          <button
            type="button"
            className="btn"
            disabled={disabled}
            data-studio-export="glb"
            onClick={() => download(assetUrl(mesh), '三维模型.glb')}
          >
            导出 GLB
          </button>
          <button type="button" className="btn" disabled={disabled} data-studio-save="0" onClick={() => save(source, '三维模型')}>
            模型另存为新卡
          </button>
        </div>
      </aside>
    </div>
  )
}

export function StudioResults(props: Props) {
  const { start, result, online, busy, save, chooseMedia, retype, selectVoice } = props
  const [index, select] = useState(0)
  if (result.mesh) return <MeshResult {...props} mesh={result.mesh} />
  if (result.studioData?.lines) return <TextResults result={result} retype={retype} />
  const outputs = [studioMedia(result), ...(result.extras ?? [])]
  const recipe = result.made?.recipe
  const spec = recipe?.creation?.studio?.spec
  const drawings = spec?.kind === 'ink' || spec?.kind === 'tween'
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
          {drawings && media.kind === 'image' && media.asset.endsWith('.png') && (
            <button
              type="button"
              className="btn"
              data-studio-handoff="lineart"
              disabled={busy || !online}
              onClick={() => save(media, `${label} · 构图`, true)}
            >
              存为可编辑线稿
            </button>
          )}
          <button type="button" className="btn primary" data-studio-save={i} disabled={busy || !online} onClick={() => save(media, label)}>
            {label}另存为新卡
          </button>
        </div>
      </div>
    )
  }
  if (spec?.kind === 'voice')
    return (
      <div className="studio-picture studio-outputs">
        <div>
          {preview(0)}
          <strong>声音描述</strong>
          <p>{spec.description}</p>
          <strong>配音台词</strong>
          <p>{recipe?.prompt}</p>
          <ResultActions {...props} />
        </div>
        <aside aria-label="声音方案">
          {start.picture.results.map((item, i) => {
            const design = item.made?.recipe.creation?.studio?.spec
            if (design?.kind !== 'voice') return null
            return (
              <button
                type="button"
                key={i}
                aria-label={`选择声音方案 ${i + 1}`}
                aria-pressed={start.index === i}
                disabled={busy}
                onClick={() => selectVoice(i)}
              >
                <span>
                  方案 {i + 1} · {design.description}
                </span>
                {item.duration && <small>{+item.duration.toFixed(2)} 秒</small>}
              </button>
            )
          })}
        </aside>
      </div>
    )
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
            {spec?.kind === 'align' && <Details result={result} index={i} />}
            {spec?.kind === 'align' && <ResultActions {...props} />}
          </section>
        ))}
      </div>
    )
  }
  return (
    <div className="studio-picture studio-outputs">
      <div>
        {preview(index)}
        <ResultActions {...props} />
        {drawings && <LineTransfers {...props} outputs={outputs} />}
        {drawings && outputs[index]?.kind === 'image' && <small>保存可编辑线稿后，在「构图」的「复用控制图」中继续绘制。</small>}
        <Details result={result} index={index} />
        {result.studioData?.pinFrames && <PinInspection result={result} />}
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
