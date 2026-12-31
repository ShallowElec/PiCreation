import { assetUrl, thumbUrl } from '@picreation/kernel/shared/api'
import { readFilm } from '@picreation/kernel/shared/film'
import { cardTitle, readImage, shownResult, type Result } from '@picreation/kernel/shared/image'
import { currentRevision } from '@picreation/kernel/shared/settingPictures'
import { studioMedia, type StudioMedia } from '@picreation/kernel/shared/studio'
import { studioFile } from '@picreation/kernel/shared/studioFiles'
import type { MediaKind, StudioData, StudioKind, StudioSpec, StudioTool } from '@picreation/plugin-api'
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode, type SyntheticEvent } from 'react'
import { createPortal } from 'react-dom'
import { wordsOf } from '../../../shared/failure'
import { download } from '../../actions/files'
import { api } from '../../bridge'
import { Close, Film, Plus } from '../../icons'
import { holdModal, ownsKeys } from '../../modal'
import { holds, useStore, type State, type Store } from '../../store'
import type { Start } from './actions'

export type EditorProps<K extends StudioKind> = {
  store: Store
  tool: StudioTool
  spec: Extract<StudioSpec, { kind: K }>
  media: StudioMedia[]
  set: (spec: Extract<StudioSpec, { kind: K }>, media?: StudioMedia[], prompt?: string) => void
  prompt: string
  setPrompt: (text: string) => void
  result?: Result
  start?: Start
  close?: () => void
  review?: StudioData | undefined
  setReview?: (value: StudioData | undefined) => void
  voice?: (prompt: string, language: Extract<StudioSpec, { kind: 'voice' }>['language'], description?: string) => void
  align?: (source: StudioMedia, transcript: string, language: Extract<StudioSpec, { kind: 'align' }>['language']) => void
  retype?: (edits: Extract<StudioSpec, { kind: 'retype' }>['edits']) => void
  ocr?: () => void
  createCard?: (media: StudioMedia, name: string) => Promise<void>
}

const fileName = { svg: '矢量图', cube: '调色表', srt: '字幕', json: '创作数据' }

export function StudioExport({ data, format, disabled }: { data: StudioData; format: keyof typeof fileName; disabled?: boolean }) {
  const [error, tell] = useState('')
  const save = () => {
    tell('')
    try {
      const { text, mime, extension } = studioFile(data, format)
      const url = URL.createObjectURL(new Blob([text], { type: mime }))
      setTimeout(() => URL.revokeObjectURL(url), 60_000)
      download(url, `${fileName[format]}.${extension}`)
    } catch (e) {
      tell(wordsOf(e, '未能导出文件').message)
    }
  }
  return (
    <>
      <button type="button" className="btn" disabled={disabled} onClick={save}>
        导出 {format.toUpperCase()}
      </button>
      {error && <small role="alert">{error}</small>}
    </>
  )
}

export const mediaUrl = assetUrl
const stop = (event: SyntheticEvent) => event.stopPropagation()

/** These portals are children of the canvas in React, including the second dialog opened to choose a file. */
export function StudioDialog({
  label,
  close,
  children,
  picker = false,
}: {
  label: string
  close(): void
  children: ReactNode
  picker?: boolean
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const name = picker ? 'studio-media' : 'studio'
  useLayoutEffect(() => {
    const el = dialog.current!
    const release = holdModal(name)
    el.showModal()
    return () => {
      release()
      el.close()
    }
  }, [name])
  return createPortal(
    <dialog
      ref={dialog}
      className={picker ? 'studio-dialog studio-picker' : 'studio-dialog'}
      aria-label={label}
      aria-modal="true"
      onCancel={(e) => {
        stop(e)
        e.preventDefault()
        if (ownsKeys(name)) close()
      }}
      onKeyDown={stop}
      onPointerDown={stop}
      onPointerMove={stop}
      onPointerUp={stop}
      onPointerCancel={stop}
      onMouseUp={stop}
      onClick={stop}
      onDoubleClick={stop}
      onContextMenu={stop}
      onWheel={stop}
      onPaste={stop}
      onDragStart={stop}
      onDragEnter={stop}
      onDragLeave={stop}
      onDragOver={stop}
      onDrop={(e) => {
        stop(e)
        if (e.dataTransfer.files.length) e.preventDefault()
      }}
    >
      {children}
    </dialog>,
    document.body,
  )
}

const formats = { image: '.jpg,.jpeg,.webp,.png', video: '.mp4,.webm', audio: '.wav,.mp3' }
const typeName = { image: '图片', video: '视频', audio: '音频' }

interface Choice {
  name: string
  kind: MediaKind
  asset: string
  poster?: string | undefined
  media?: StudioMedia
  meshResult?: { id: string; index: number }
}

/** Zero is the main output. Attachments retain the order of their source frames, views or layers. */
export function outputLabel(result: Result, index: number): string {
  const kind = result.made?.recipe.creation?.studio?.spec.kind
  if (!index && result.mesh) return kind === 'model3d' ? '模型预览图' : result.kind === 'video' ? '渲染视频' : '渲染图'
  if (kind === 'separate') return index ? '剩余声音' : '目标声音'
  if (kind === 'colorize') return `上色帧 ${index + 1}`
  if (kind === 'concept') return index ? `主体蒙版 ${index}` : '主体合成图'
  if (kind === 'spatial') return index ? `视角 ${index} 深度图` : '运镜视频'
  if (kind === 'ink') return `线稿 ${index + 1}`
  if (kind === 'tween') return index ? `补间帧 ${index}` : '补间预览'
  if (kind === 'manga') return `标注页 ${index + 1}`
  if (kind === 'matte' || kind === 'keyer') return index === 1 ? '透明度蒙版' : index === 2 ? '前景原色' : '抠像结果'
  if (kind === 'vector') return '矢量效果图'
  if (kind === 'pins') return '追踪视频'
  if (kind === 'grade') return '调色结果'
  if (kind === 'tryon') return '试衣效果图'
  if (kind === 'align') return '对齐音轨'
  if (kind === 'voice') return '设计配音'
  if (kind === 'clean') return '消除结果'
  return index ? `附件 ${index}` : '创作结果'
}

export function resolvedMedia(media: StudioMedia) {
  if (media.kind === 'image' || (media.duration && (media.kind === 'audio' || media.fps))) return media
  // Probing the movie cannot recover the model attached to this particular result.
  const metadata = api.studioMediaInfo(media.asset)
  return media.mesh ? metadata.then((info) => ({ ...media, ...info, mesh: media.mesh })) : metadata
}

/** Only scan the project while a picker is open. Prefer each card as seen, not the pre-edit version. */
function projectMedia(nodes: State['doc']['nodes'], meshOnly: boolean): Choice[] {
  const choices: Choice[] = []
  const seen = new Set<string>()
  function add(name: string, media: StudioMedia, attachment = false) {
    // A mask may be identical to a preview, or two frames to each other. Keep their searchable roles.
    const key = media.mesh ? `${media.asset}:${media.mesh}` : media.asset
    if (!attachment && seen.has(key)) return
    seen.add(key)
    choices.push({ name, asset: media.asset, kind: media.kind, poster: media.poster, media })
  }
  for (const node of Object.values(nodes)) {
    const picture = readImage(node)
    if (!picture) continue
    const title = cardTitle({ nodes }, picture)
    if (meshOnly) {
      // The model belongs to the original take, never its edit steps, extras or recipe inputs.
      picture.results.forEach((result, index) => {
        if (!result.mesh || result.kind === 'audio') return
        const media = studioMedia(result)
        const name = index === picture.current ? title : `${title} · 结果 ${index + 1}`
        choices.push({ name, kind: media.kind, asset: media.asset, poster: media.poster, media, meshResult: { id: node.id, index } })
      })
      continue
    }
    const shown = shownResult(picture)
    if (shown) add(title, studioMedia(shown))
    picture.results.forEach((result, i) => {
      if (i !== picture.current) add(`${title} · 结果 ${i + 1}`, studioMedia(result))
      if (result.tracking) add(`${title} · 蒙版 ${i + 1}`, result.tracking.mask, true)
      const label = picture.results.length > 1 ? `${title} · 结果 ${i + 1}` : title
      result.extras?.forEach((extra, index) => add(`${label} · ${outputLabel(result, index + 1)}`, extra, true))
    })
    picture.recipe?.creation?.studio?.media.forEach((m, i) => add(`${title} · 输入 ${i + 1}`, m))
  }
  if (meshOnly) return choices
  const { film } = readFilm(nodes)
  for (const { source } of film.materials) if (!seen.has(source.asset)) choices.push(source)
  for (const entity of film.entities) {
    for (const source of currentRevision(entity).references) choices.push({ ...source, name: `${entity.name} · ${source.name}` })
  }
  return choices
}

interface PickerProps {
  store: Store
  kinds: MediaKind[]
  label: string
  handoff?: StudioKind
  meshOnly?: boolean
  onPick(media: StudioMedia): void
}

export function MediaPicker(props: PickerProps) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        className="btn studio-pick"
        data-studio-handoff={props.handoff}
        aria-haspopup="dialog"
        aria-label={props.label}
        onClick={() => setOpen(true)}
      >
        <Plus />
        {props.label}
      </button>
      {open && <Picker {...props} close={() => setOpen(false)} />}
    </>
  )
}

function Picker({ store, kinds, onPick, label, close, meshOnly = false }: PickerProps & { close(): void }) {
  const input = useRef<HTMLInputElement>(null)
  const [visit] = useState(() => ({ ...store.operation(), cuts: store.cuts }))
  const nodes = useStore(store, (s) => s.doc.nodes)
  const all = useMemo(() => projectMedia(nodes, meshOnly), [nodes, meshOnly])
  const [filter, search] = useState('')
  const query = filter.trim().toLowerCase()
  const shown = all.filter((c) => kinds.includes(c.kind) && c.name.toLowerCase().includes(query))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const active = useRef(true)
  useLayoutEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  const pick = async (source: Choice | File) => {
    if (busy) return
    const live = () => active.current && visit.here() && visit.cuts === store.cuts && holds(store.state, 'edit') && store.state.online
    if (!live()) return setError('项目已断开或没有编辑权限')
    setBusy(true)
    setError('')
    try {
      let media: StudioMedia
      if ('asset' in source) {
        const m = source.media
        media = await (m ? resolvedMedia(m) : api.studioMediaInfo(source.asset))
      } else {
        const image = source.type.startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(source.name)
        const bytes = image ? new Uint8Array(await source.arrayBuffer()) : undefined
        if (!live()) return
        const asset = bytes ? await api.importImage(bytes) : await api.importMedia(source)
        if (!live()) return
        media = await api.studioMediaInfo(asset)
      }
      if (!live()) return
      if ('asset' in source && source.meshResult) {
        const { id, index } = source.meshResult
        const node = store.state.doc.nodes[id]
        if (node !== nodes[id]) {
          const result = readImage(node)?.results[index]
          if (result?.asset !== media.asset || result.mesh !== media.mesh) throw new Error('原模型已更改，请重新选择')
        }
      }
      if (!kinds.includes(media.kind)) throw new Error(`请选择${kinds.map((k) => typeName[k]).join('、')}`)
      onPick(media)
      close()
    } catch (e) {
      if (active.current) setError(wordsOf(e, '未能读取素材，请检查文件后重试').message)
    } finally {
      if (active.current) {
        setBusy(false)
        if (!live()) setError('项目或连接已更改，未添加素材')
      }
    }
  }
  return (
    <StudioDialog picker label={label} close={close}>
      <header className="studio-header">
        <strong>{label}</strong>
        {!meshOnly && (
          <>
            <button type="button" className="btn" disabled={busy} onClick={() => input.current?.click()}>
              从本地导入
            </button>
            <input
              type="file"
              ref={input}
              hidden
              aria-label={`本地文件：${label}`}
              accept={kinds.map((k) => formats[k]).join(',')}
              onChange={(e) => {
                const file = e.target.files?.[0]
                e.target.value = ''
                if (file) void pick(file)
              }}
            />
          </>
        )}
        <button type="button" className="btn" aria-label="取消选择素材" onClick={close}>
          <Close />
        </button>
      </header>
      <div className="studio-body">
        <input
          className="studio-search"
          type="search"
          autoFocus
          aria-label="搜索项目素材"
          placeholder={meshOnly ? '搜索画布上的模型' : '搜索卡片、素材或角色'}
          value={filter}
          onChange={(e) => search(e.target.value)}
        />
        {busy && <p role="status">正在读取素材…</p>}
        {error && <p role="alert">{error}</p>}
        {!shown.length && (
          <p className="quiet">
            {query
              ? '未找到匹配的素材'
              : meshOnly
                ? '画布上暂无模型，请先用「图片建模」生成。'
                : `暂无${kinds.map((k) => typeName[k]).join('、')}，可从本地导入`}
          </p>
        )}
        <div className="studio-sources">
          {shown.map((item, index) => {
            const { kind, name, asset, poster } = item
            const still = kind === 'image' ? asset : poster
            return (
              <button
                type="button"
                key={`${asset}:${index}`}
                disabled={busy}
                data-tip={name}
                aria-label={`选择素材：${name}`}
                onClick={() => void pick(item)}
              >
                {still ? (
                  <img src={thumbUrl(still, 256)} alt="" loading="lazy" draggable={false} />
                ) : kind === 'video' ? (
                  <Film />
                ) : (
                  <span>音频</span>
                )}
                <span>{name}</span>
                <small>
                  {item.media?.mesh && 'GLB · '}
                  {typeName[kind]}
                </small>
              </button>
            )
          })}
        </div>
      </div>
    </StudioDialog>
  )
}
