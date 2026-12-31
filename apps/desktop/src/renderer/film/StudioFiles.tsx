import { equal } from '@picreation/core'
import { refOf } from '@picreation/kernel/shared/creationMedia'
import { exchangeInfo, OTIO_LIMIT } from '@picreation/kernel/shared/exchange'
import { newMaterials, type Material } from '@picreation/kernel/shared/film'
import { frameSections, type FrameFilesOp } from '@picreation/kernel/shared/frameFiles'
import type { Worded } from '@picreation/kernel/shared/reason'
import { sizeText } from '@picreation/kernel/shared/size'
import { filmLength, type FilmSource } from '@picreation/kernel/shared/timeline'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { wordsOf } from '../../shared/failure'
import { folderFor } from '../chrome/ExportCard'
import { Said } from '../said'
import { shell } from '../shell'
import { useStore } from '../store'
import { timecode } from './assemble'
import { useCreateRange } from './CreateRhythm'
import { creationTarget } from './creationJob'
import { importMaterial } from './Library'
import { productionBlock, type StudioTab } from './productionJob'
import './mediaUsage.css'

type Output = Extract<FrameFilesOp, { action: 'export' }>
type Exchange = ReturnType<typeof exchangeInfo>
type Original = Exchange['files'][number]
const order = new Intl.Collator('zh', { numeric: true })
const images = ['image/png', 'image/jpeg', 'image/webp']
const accepts = {
  picture: `${images.join(',')},video/*`,
  sound: 'audio/*,video/*',
  video: 'video/*',
  sequence: images.join(','),
  alpha: 'video/webm',
}
const kinds = { picture: '图片或视频', sound: '音频或视频', video: '视频', sequence: 'PNG、JPEG 或 WebP 图片', alpha: 'WebM 视频' }
const label = (source: FilmSource) => `${source.name} · ${source.asset.slice(0, 8)}`
const compatible = (kind: Original['kind'], media: string) =>
  media === 'video' || (kind === 'picture' && media === 'image') || (kind === 'sound' && media === 'audio')

interface Panel {
  view: StudioTab
  disabled: boolean
  lock(value: boolean): void
  guard(): () => void
}

function Picker({
  text,
  accept,
  disabled,
  multiple,
  choose,
}: {
  text: string
  accept: string
  disabled: boolean
  multiple?: boolean
  choose(files: File[]): void
}) {
  return (
    <label className="film-tool film-usage-file">
      {text}
      <input
        type="file"
        accept={accept}
        aria-label={text}
        multiple={multiple}
        disabled={disabled}
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? [])
          event.currentTarget.value = ''
          if (!disabled && files.length) choose(files)
        }}
      />
    </label>
  )
}

/** Upload only on confirmation. The bin is a separate undo step: production can only resolve refs already in the saved project. */
function LocalMedia({
  panel,
  kind,
  files,
  select,
  onImported,
}: {
  panel: Panel
  kind: keyof typeof accepts
  files: File[]
  select(files: File[]): void
  onImported(items: Material[]): void
}) {
  const { view, disabled, lock, guard } = panel
  const { editor, store } = view
  const remote = useStore(store, (s) => !!s.server)
  const [transfer, setTransfer] = useState<AbortController>()
  const [done, setDone] = useState(0)
  const [problem, tell] = useState<Worded>()
  useLayoutEffect(() => () => transfer?.abort(), [transfer])
  const sequence = kind === 'sequence'
  const bytes = useMemo(() => files.reduce((sum, file) => sum + file.size, 0), [files])
  const choose = (picked: File[]) => {
    tell(undefined)
    if (sequence && (picked.length < 2 || picked.length > 4096)) return tell({ message: '每次请选择 2 至 4096 张图片。' })
    for (const file of picked) {
      const valid = sequence
        ? images.includes(file.type)
        : kind === 'alpha'
          ? file.type === accepts.alpha
          : compatible(kind, file.type.split('/')[0]!)
      if (!valid) return tell({ message: `「${file.name}」不适用，请选择${kinds[kind]}。` })
      // The standard picture importer reads one complete file into memory, unlike streamed video and audio.
      if (file.type.startsWith('image/') && file.size > 256 * 1024 * 1024)
        return tell({ message: `「${file.name}」超过 256 MiB，请先缩小单张图片。` })
    }
    select(sequence ? picked.sort((a, b) => order.compare(a.name, b.name)) : picked)
  }
  const run = async () => {
    if (disabled || !files.length) return
    const request = new AbortController()
    const { signal } = request
    const check = guard()
    const items: Material[] = []
    setTransfer(request)
    setDone(0)
    tell(undefined)
    lock(true)
    try {
      if (!(await editor.flush())) throw new Error('请先保存项目改动。')
      check()
      for (const file of files) {
        signal.throwIfAborted()
        items.push(await importMaterial(file, signal))
        signal.throwIfAborted()
        check()
        setDone(items.length)
      }
      const accepted = await editor.change((film) => {
        if (!equal(film, editor.film)) throw new Error('项目已变更，请重新确认导入。')
        const added = newMaterials(film.materials, items)
        return added.length ? { ...film, materials: [...film.materials, ...added] } : film
      })
      if (!accepted || !(await editor.flush())) throw new Error('素材尚未保存，请检查项目后重试。')
      if (!signal.aborted) {
        select([])
        onImported(items)
      }
    } catch (cause) {
      if (signal.aborted) tell({ message: '已停止导入，未加入素材库。' })
      else {
        const { message, ...rest } = wordsOf(cause, '无法导入，请检查文件格式。')
        const failed = files[items.length]
        tell({ ...rest, message: failed ? `${failed.name}：${message}` : message })
      }
    } finally {
      setTransfer(undefined)
      lock(false)
    }
  }
  return (
    <>
      {!files.length ? (
        <Picker
          text={sequence ? '选择本机图片' : kind === 'alpha' ? '选择 WebM 视频' : '选择本机原片'}
          accept={accepts[kind]}
          disabled={disabled}
          multiple={sequence}
          choose={choose}
        />
      ) : (
        <>
          <p>{sequence ? `按文件名排序 · ${files.length} 张：${files[0]!.name} → ${files.at(-1)!.name}` : files[0]!.name}</p>
          <p className="studio-note">
            {sizeText(bytes)} · {remote ? '确认后上传完整文件到项目服务器' : '确认后加入项目素材库'}，不改时间线。
          </p>
          <div className="studio-actions">
            {transfer ? (
              <>
                <span role="status">{done === files.length ? '正在保存素材…' : `正在导入 ${done + 1}/${files.length}`}</span>
                <button type="button" disabled={done === files.length} onClick={() => transfer.abort()}>
                  取消导入
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => {
                    select([])
                    tell(undefined)
                  }}
                >
                  取消选择
                </button>
                <button type="button" disabled={disabled} onClick={() => void run()}>
                  {remote ? '上传到项目' : '导入到项目'}
                </button>
              </>
            )}
          </div>
        </>
      )}
      {problem && (
        <p className="studio-error" role="alert">
          {problem.message}
          <Said text={problem.detail} />
        </p>
      )}
    </>
  )
}

function Delivery({ panel }: { panel: Panel }) {
  const { view, disabled, lock, guard } = panel
  const { cut, episode } = view
  const { chooser, scope, played } = useCreateRange({ ...view, busy: disabled })
  const total = useMemo(() => filmLength(played), [played])
  const [format, setFormat] = useState<Output['format']>('png')
  const [split, setSplit] = useState<Output['split']>()
  const [limit, more] = useState(12)
  const [problem, tell] = useState('')
  const range = scope.range
  const plan = useMemo(() => {
    const op: Output = { type: 'frameFiles', action: 'export', format, ...(split && { split }), ...(range && { range }) }
    try {
      const sections = frameSections(cut, episode, op)
      return { op, sections, frames: sections.reduce((sum, s) => sum + s.end - s.start, 0) }
    } catch (cause) {
      return { error: wordsOf(cause, '无法划分导出范围。').message }
    }
  }, [cut, episode, format, split, range])
  const start = async () => {
    if (disabled || !plan.op) return
    tell('')
    if (!shell) return view.propose(plan.op)
    const check = guard()
    lock(true)
    try {
      const folder = await folderFor(undefined)
      if (!folder) return
      check()
      view.propose(plan.op, folder)
    } catch (cause) {
      tell(wordsOf(cause, '无法选择保存位置。').message)
    } finally {
      lock(false)
    }
  }
  return (
    <details className="studio-section" open>
      <summary>分段与透明导出</summary>
      {chooser}
      {!!total && (
        <>
          <div className="studio-grid">
            <label>
              文件格式
              <select
                aria-label="文件格式"
                disabled={disabled}
                value={format}
                onChange={(e) => setFormat(e.currentTarget.value as typeof format)}
              >
                <option value="png">PNG 透明序列</option>
                <option value="alpha">MOV 透明视频</option>
                <option value="mp4">MP4 成片</option>
              </select>
            </label>
            <label>
              分段方式
              <select
                aria-label="分段方式"
                disabled={disabled}
                value={split ?? ''}
                onChange={(e) => {
                  setSplit((e.currentTarget.value || undefined) as typeof split)
                  more(12)
                }}
              >
                <option value="">不分段</option>
                <option value="marker">按标记</option>
                <option value="chapter">按章节</option>
                <option value="scene">按场景</option>
                <option value="clip">按镜头</option>
              </select>
            </label>
          </div>
          {split && (
            <p className="studio-note">
              {
                {
                  marker: '单帧标记延续至下个标记或片尾，范围标记按原时长。',
                  chapter: '按章节起止时间，仅导出章节覆盖的画面。',
                  scene: '仅导出已填写分镜场景的镜头，相邻同场景合并。',
                  clip: '按主画面轨的每个镜头切分。',
                }[split]
              }
            </p>
          )}
          {plan.sections ? (
            <>
              <strong>
                {plan.sections.length} 段 · {plan.frames} 帧 · {cut.width} × {cut.height} · {cut.fps} fps
              </strong>
              {split && (
                <div className="studio-list" aria-label="导出分段">
                  {plan.sections.slice(0, limit).map(({ name, start, end }, index) => (
                    <button type="button" key={index} disabled={disabled} onClick={() => view.onSeek(start)}>
                      {index + 1}. {name} · {timecode(start, cut.fps)} · {end - start} 帧
                    </button>
                  ))}
                  {plan.sections.length > limit && (
                    <button type="button" onClick={() => more(limit + 24)}>
                      显示更多分段
                    </button>
                  )}
                </div>
              )}
              <p className="studio-note">
                {format === 'mp4'
                  ? '含混音，不保留透明通道。'
                  : `${format === 'png' ? '按时间线帧号从 0 起编号' : 'PNG 编码'}，无声，保留已有透明区域，不自动抠像。`}
                烧录可见字幕与标题，ZIP 最大 4 GB。
              </p>
              <button type="button" className="studio-primary" disabled={disabled} onClick={() => void start()}>
                {shell ? '保存 ZIP' : '生成 ZIP'}
              </button>
            </>
          ) : (
            <p className="studio-error" role="alert">
              {plan.error}
            </p>
          )}
          {problem && (
            <p className="studio-error" role="alert">
              {problem}
            </p>
          )}
          <button type="button" disabled={disabled} onClick={view.onHandoff}>
            导出 OTIO 交接包
          </button>
        </>
      )}
    </details>
  )
}

function Sequence({ panel }: { panel: Panel }) {
  const { view, disabled } = panel
  const { cut, media } = view
  const [files, select] = useState<File[]>([])
  const [refs, pick] = useState<string[]>([])
  const [query, search] = useState('')
  const [hold, setHold] = useState('1')
  const [cover, crop] = useState(false)
  const frames = Number(hold)
  const valid = Number.isInteger(frames) && frames >= 1 && frames <= 120
  const pictures = useMemo(
    () => media.filter((entry) => entry.source.kind === 'image').sort((a, b) => order.compare(a.source.name, b.source.name)),
    [media],
  )
  const available = useMemo(() => new Map(pictures.map(({ ref, source }) => [ref, source.name])), [pictures])
  const matches = useMemo(() => {
    const text = query.trim().toLowerCase()
    return text ? pictures.filter(({ source }) => source.name.toLowerCase().includes(text)) : pictures
  }, [pictures, query])
  const missing = refs.some((ref) => !available.has(ref))
  const locked = cut.locked.includes('picture')
  return (
    <details className="studio-section">
      <summary>导入图片序列</summary>
      {locked ? (
        <p className="studio-note">画面轨已锁定，请先解锁。</p>
      ) : (
        <>
          <LocalMedia
            panel={panel}
            kind="sequence"
            files={files}
            select={select}
            onImported={(items) => pick(items.map(({ source }) => refOf(source.asset)))}
          />
          {!files.length && (
            <>
              {!!pictures.length && (
                <details className="studio-section">
                  <summary>从项目图片选择</summary>
                  <input
                    type="search"
                    aria-label="筛选序列图片"
                    placeholder="按图片名称筛选"
                    value={query}
                    disabled={disabled}
                    onChange={(e) => search(e.currentTarget.value)}
                  />
                  <select
                    aria-label="追加项目图片"
                    value=""
                    disabled={disabled || refs.length >= 4096 || !matches.length}
                    onChange={(e) => pick([...refs, e.currentTarget.value])}
                  >
                    <option value="" disabled>
                      {matches.length ? '按选择顺序逐张追加' : '没有匹配的图片'}
                    </option>
                    {matches.map(({ ref, source }) => (
                      <option key={ref} value={ref}>
                        {label(source)}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={disabled || !matches.length || matches.length > 4096}
                    onClick={() => pick(matches.map(({ ref }) => ref))}
                  >
                    按名称排列全部 {matches.length} 张{refs.length ? '，替换选择' : ''}
                  </button>
                </details>
              )}
              {!refs.length ? (
                <p className="studio-note">选择 2 至 4096 张图片。本机图片按文件名中的数字排序。</p>
              ) : (
                <>
                  <p role="status">
                    {refs.length} 张 ·{' '}
                    {missing ? '素材已移除，请重新选择。' : `${available.get(refs[0]!)} → ${available.get(refs.at(-1)!)}`}
                  </p>
                  <div className="studio-row">
                    <button type="button" disabled={disabled || refs.length < 2} onClick={() => pick(refs.toReversed())}>
                      倒序
                    </button>
                    <button type="button" disabled={disabled} onClick={() => pick(refs.slice(0, -1))}>
                      移除末张
                    </button>
                    <button type="button" disabled={disabled} onClick={() => pick([])}>
                      清空序列
                    </button>
                  </div>
                  <div className="studio-grid">
                    <label>
                      每张帧数
                      <input
                        type="number"
                        aria-label="每张帧数"
                        min={1}
                        max={120}
                        value={hold}
                        disabled={disabled}
                        onChange={(e) => setHold(e.currentTarget.value)}
                      />
                    </label>
                    <label>
                      画面适配
                      <select
                        aria-label="序列画面适配"
                        disabled={disabled}
                        value={cover ? 'cover' : 'contain'}
                        onChange={(e) => crop(e.currentTarget.value === 'cover')}
                      >
                        <option value="contain">完整显示</option>
                        <option value="cover">裁切填满</option>
                      </select>
                    </label>
                  </div>
                  <p className="studio-note">
                    {!valid
                      ? '每张需设置为 1 至 120 个整帧。'
                      : refs.length < 2
                        ? '请至少选择两张图片。'
                        : `${refs.length * frames} 帧 · ${cut.fps} fps，作为可编辑分组追加到主轨末尾。`}
                  </p>
                  <button
                    type="button"
                    className="studio-primary"
                    disabled={disabled || missing || !valid || refs.length < 2}
                    onClick={() =>
                      view.propose({ type: 'frameFiles', action: 'import', refs, hold: frames, fit: cover ? 'cover' : 'contain' })
                    }
                  >
                    预览图片序列
                  </button>
                </>
              )}
            </>
          )}
        </>
      )}
    </details>
  )
}

function Alpha({ panel }: { panel: Panel }) {
  const [files, select] = useState<File[]>([])
  const [name, added] = useState('')
  return (
    <details className="studio-section">
      <summary>导入透明视频</summary>
      <p className="studio-note">选择带透明通道的 VP9 WebM，透明解码需要 FFmpeg 的 libvpx-vp9。也可导入透明 PNG 序列。</p>
      <LocalMedia panel={panel} kind="alpha" files={files} select={select} onImported={([item]) => added(item!.source.name)} />
      {!!name && !files.length && <p role="status">「{name}」已加入素材库，可用作叠加画面。</p>}
    </details>
  )
}

function Originals({ panel, info, reset }: { panel: Panel; info: Exchange; reset(): void }) {
  const { view, disabled } = panel
  const { media } = view
  const remote = useStore(view.store, (s) => !!s.server)
  const [name, rename] = useState('')
  const [files, select] = useState<File[]>([])
  const [chosen, choose] = useState(() => new Map(info.files.map(({ key, ref }) => [key, ref])))
  const [at, show] = useState(() => info.files.find((file) => !file.ref)?.key ?? info.files[0]?.key)
  const sources = useMemo(() => new Map(media.map(({ ref, source }) => [ref, source])), [media])
  const mapping = useMemo(
    () =>
      info.files.map(({ key, kind }) => {
        const ref = chosen.get(key) ?? ''
        const source = sources.get(ref)
        return { key, ref: source && compatible(kind, source.kind) ? ref : '' }
      }),
    [info, chosen, sources],
  )
  const missing = mapping.filter((entry) => !entry.ref)
  const index = info.files.findIndex(({ key }) => key === at)
  const active = info.files[index]
  const staged = !!files.length
  const assign = (ref: string) => choose(new Map(chosen).set(at!, ref))
  const next = missing.find(({ key }) => key !== at)
  return (
    <>
      <div className="studio-row">
        <strong>{info.name}</strong>
        <button type="button" disabled={disabled} onClick={reset}>
          更换时间线
        </button>
      </div>
      {!!info.warnings.length && (
        <div className="studio-note" role="status">
          <strong>往返兼容性检查</strong>
          {info.warnings.map((text) => (
            <p key={text}>{text}</p>
          ))}
        </div>
      )}
      {active && (
        <>
          <div className="studio-row">
            <span role="status">
              已匹配 {mapping.length - missing.length} / {mapping.length} 份原片
            </span>
            {next && (
              <button type="button" disabled={disabled || staged} onClick={() => show(next.key)}>
                下一个待匹配
              </button>
            )}
          </div>
          <label>
            OTIO 原片 · {kinds[active.kind]}
            <select aria-label="OTIO 原片" disabled={disabled || staged} value={active.key} onChange={(e) => show(e.currentTarget.value)}>
              {info.files.map(({ key, name }, i) => (
                <option key={key} value={key}>
                  {i + 1}. {name}
                  {mapping[i]!.ref ? '' : ' · 待匹配'}
                </option>
              ))}
            </select>
          </label>
          <label>
            匹配项目素材
            <select
              aria-label="匹配项目素材"
              disabled={disabled || staged}
              value={mapping[index]!.ref}
              onChange={(e) => assign(e.currentTarget.value)}
            >
              <option value="">请选择{kinds[active.kind]}</option>
              {media
                .filter(({ source }) => compatible(active.kind, source.kind))
                .map(({ source, ref }) => (
                  <option key={ref} value={ref}>
                    {label(source)}
                  </option>
                ))}
            </select>
          </label>
          <LocalMedia
            key={active.key}
            panel={panel}
            kind={active.kind}
            files={files}
            select={select}
            onImported={([item]) => assign(refOf(item!.source.asset))}
          />
        </>
      )}
      {!staged && (
        <>
          <label>
            新版本名称
            <input
              aria-label="OTIO 新版本名称"
              placeholder={info.name}
              value={name}
              maxLength={128}
              disabled={disabled}
              onChange={(e) => rename(e.currentTarget.value)}
            />
          </label>
          <p className="studio-note">{missing.length ? `还需匹配 ${missing.length} 份原片。` : '预览后可创建独立版本，不替换当前剪辑。'}</p>
          {remote && !missing.length && <p className="studio-note">预览时将脱敏后的时间线和素材匹配关系发送到项目服务器。</p>}
          <button
            type="button"
            className="studio-primary"
            disabled={disabled || !!missing.length}
            onClick={() =>
              view.propose({
                type: 'exchange',
                action: 'import',
                timeline: info.timeline,
                mapping,
                ...(name.trim() && { name: name.trim() }),
              })
            }
          >
            预览 OTIO 导入
          </button>
        </>
      )}
    </>
  )
}

function ExchangeImport({ panel }: { panel: Panel }) {
  const [reading, load] = useState(false)
  const [info, show] = useState<Exchange>()
  const [error, tell] = useState('')
  const read = async (file: File) => {
    tell('')
    if (file.size > OTIO_LIMIT) return tell('OTIO 时间线不能超过 8 MiB。')
    const check = panel.guard()
    load(true)
    try {
      const text = await file.text()
      check()
      show(exchangeInfo(text, panel.view.media))
    } catch (cause) {
      tell(wordsOf(cause, '无法读取 OTIO，请重新选择。').message)
    } finally {
      load(false)
    }
  }
  return (
    <details className="studio-section">
      <summary>导入 OTIO 时间线</summary>
      {info ? (
        <Originals panel={panel} info={info} reset={() => show(undefined)} />
      ) : (
        <>
          <Picker
            text="选择 OTIO 文件"
            accept=".otio,.json,application/json"
            disabled={panel.disabled || reading}
            choose={([file]) => void read(file!)}
          />
          <p className="studio-note" role="status">
            {reading ? '正在检查时间线与效果…' : '选择解压后的 .otio 或 JSON 文件。只在本机检查文件，不打开其中的路径和网址。'}
          </p>
          {error && (
            <p className="studio-error" role="alert">
              {error}
            </p>
          )}
        </>
      )}
    </details>
  )
}

export function StudioFiles(view: StudioTab) {
  const [pending, lock] = useState(false)
  const latest = useRef<StudioTab | undefined>(view)
  useLayoutEffect(() => {
    latest.current = view
    return () => {
      latest.current = undefined
    }
  })
  const guard = () => {
    const target = creationTarget(view)
    return () => {
      const now = latest.current
      if (!now || now.busy || now.blocked) throw new Error('剪辑状态已变更，请重新确认。')
      const reason = productionBlock(target, now)
      if (reason) throw new Error(reason)
    }
  }
  const panel: Panel = { view, disabled: pending || view.busy || view.readOnly || !!view.blocked, lock, guard }
  return (
    <>
      <Delivery panel={panel} />
      <Sequence panel={panel} />
      <Alpha panel={panel} />
      <ExchangeImport panel={panel} />
    </>
  )
}
