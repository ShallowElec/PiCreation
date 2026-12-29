import { useMemo, useState } from 'react'
import { assetUrl } from '@picreation/kernel/shared/api'
import { enhanceProblem, workingPictureProblem, type EnhanceOp } from '@picreation/kernel/shared/enhance'
import type { FollowMotionOp } from '@picreation/kernel/shared/followMotion'
import type { MatteOp } from '@picreation/kernel/shared/matte'
import { clipAt, endOf, playedCut, type PlayedClip, type PlayedCut } from '@picreation/kernel/shared/timeline'
import { holds, useStore } from '../store'
import { timecode } from './assemble'
import { effectNames } from './EffectFields'
import type { StudioTab } from './productionJob'

type View = Pick<
  StudioTab,
  | 'store'
  | 'cut'
  | 'frame'
  | 'box'
  | 'media'
  | 'selectedIds'
  | 'readOnly'
  | 'busy'
  | 'blocked'
  | 'propose'
  | 'onSeek'
  | 'onBox'
  | 'onInspect'
>
interface Tool {
  view: View
  clip: PlayedClip
  disabled: boolean
}
const moving = (clip: PlayedClip) => clip.source?.kind === 'video' && clip.frames > 1 && !clip.retime?.freeze
const inFrame = (clip: PlayedClip, frame: number) => clip.start <= frame && frame < endOf(clip)
const valid = (text: string, min: number, max: number) => !!text.trim() && Number(text) >= min && Number(text) <= max

function Preview({
  view,
  disabled,
  operation,
  problem,
  label,
}: Pick<Tool, 'view' | 'disabled'> & {
  operation?: EnhanceOp | FollowMotionOp | MatteOp
  problem?: string
  label: string
}) {
  return (
    <>
      {problem && <p className="studio-note">{problem}</p>}
      <button
        type="button"
        className="studio-primary"
        disabled={disabled || !!problem || !operation}
        onClick={() => operation && view.propose(operation)}
      >
        {label}
      </button>
    </>
  )
}

const enhancements: Record<EnhanceOp['action'], string> = {
  deflicker: '去闪烁',
  stabilize: '防抖',
  denoise: '降噪',
  sharpen: '锐化',
  interpolate: '运动补帧',
  upscale: '超分辨率',
  bridge: '镜头间补帧',
}

function Enhance({ view, clip, disabled, next, runBlock }: Tool & { next?: PlayedClip; runBlock: string }) {
  const { cut, onSeek } = view
  const [action, setAction] = useState<EnhanceOp['action']>('deflicker')
  const [strength, setStrength] = useState(3)
  const [scale, setScale] = useState<2 | 4>(2)
  const [slow, setSlow] = useState<2 | 4>()
  const [rate, setRate] = useState('')
  const [frames, setFrames] = useState('4')
  const server = useStore(view.store, (s) => !!s.server)
  const { width, height } = clip.source!
  const { operation, problem } = useMemo(() => {
    const base = { type: 'enhance', id: clip.id } as const
    let operation: EnhanceOp
    switch (action) {
      case 'bridge':
        if (!next) return { problem: '请选择主轨上切点左侧的视频片段。' }
        if (!valid(frames, 2, 48) || !Number.isInteger(Number(frames))) return { problem: '请输入 2 到 48 之间的整数帧数。' }
        operation = { ...base, action, next: next.id, frames: Number(frames) }
        break
      case 'interpolate':
        if (rate && (!valid(rate, 1, 120) || !Number.isInteger(Number(rate)))) return { problem: '素材帧率须为正整数，最高 120 fps。' }
        operation = { ...base, action, ...(rate && { fps: Number(rate) }), ...(slow && { slow }) }
        break
      case 'upscale':
        if (server) return { problem: '超分辨率仅可在本机项目中运行。' }
        operation = { ...base, action, scale }
        break
      case 'stabilize':
      case 'deflicker':
      case 'denoise':
      case 'sharpen':
        operation = { ...base, action, strength }
    }
    return { operation, problem: enhanceProblem(cut, operation) }
  }, [action, clip.id, cut, frames, next, rate, scale, server, slow, strength])
  return (
    <>
      <div className="studio-grid">
        <label>
          增强方式
          <select
            aria-label="增强方式"
            value={action}
            disabled={disabled}
            onChange={(e) => setAction(e.currentTarget.value as typeof action)}
          >
            {Object.entries(enhancements).map(([value, label]) => (
              <option value={value} key={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        {action === 'bridge' ? (
          <label>
            衔接帧数
            <input
              type="number"
              aria-label="衔接帧数"
              min={2}
              max={48}
              value={frames}
              disabled={disabled}
              onChange={(e) => setFrames(e.currentTarget.value)}
            />
          </label>
        ) : action === 'interpolate' ? (
          <label>
            播放速度
            <select
              aria-label="播放速度"
              value={slow ?? ''}
              disabled={disabled}
              onChange={(e) => setSlow(e.currentTarget.value ? (Number(e.currentTarget.value) as 2 | 4) : undefined)}
            >
              <option value="">原速</option>
              <option value="2">1/2 速</option>
              <option value="4">1/4 速</option>
            </select>
          </label>
        ) : action === 'upscale' ? (
          <label>
            放大倍数
            <select
              aria-label="放大倍数"
              value={scale}
              disabled={disabled}
              onChange={(e) => setScale(Number(e.currentTarget.value) as 2 | 4)}
            >
              <option value={2}>2 倍</option>
              <option value={4}>4 倍</option>
            </select>
          </label>
        ) : (
          <label>
            强度
            <select aria-label="增强强度" value={strength} disabled={disabled} onChange={(e) => setStrength(Number(e.currentTarget.value))}>
              {[1, 2, 3, 4, 5].map((n) => (
                <option value={n} key={n}>
                  {n}
                  {n === 1 ? ' · 轻' : n === 5 ? ' · 强' : ''}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {action === 'bridge' && next && (
        <>
          <p className="studio-note">衔接到「{next.name}」，替换切点两侧画面，保留时长和原声。两段视频需同尺寸、无转场。</p>
          <button type="button" disabled={view.busy} onClick={() => onSeek(next.start)}>
            定位切点
          </button>
        </>
      )}
      {action === 'interpolate' && (
        <>
          <label>
            素材帧率（最高 120 fps）
            <input
              type="number"
              aria-label="素材帧率"
              min={cut.fps + (slow ? 0 : 1)}
              max={120}
              disabled={disabled}
              value={rate}
              placeholder={`自动 · ${slow ? cut.fps : Math.min(120, cut.fps * 2)}`}
              onChange={(e) => setRate(e.currentTarget.value)}
            />
          </label>
          <p className="studio-note">
            {slow ? `画面与原声延长至 ${clip.frames * slow} 帧，联动调整时间线。` : '仅提高素材帧率。'}剪辑保持 {cut.fps} fps。
          </p>
        </>
      )}
      {action === 'upscale' && (
        <p className="studio-note">
          {width && height ? `目标 ${width * scale} × ${height * scale}。` : ''}
          需本机 Vulkan 设备、Real-ESRGAN NCNN 和 x4plus 模型。输入限 4 MP、单边 4096 像素。预览时检查，不自动下载。
        </p>
      )}
      <Preview view={view} disabled={disabled} operation={operation} problem={runBlock || problem} label="预览增强" />
    </>
  )
}

function Percent({
  label,
  value,
  min = 0,
  disabled,
  change,
}: {
  label: string
  value: string
  min?: number
  disabled: boolean
  change(value: string): void
}) {
  return (
    <label>
      {label}
      <input
        aria-label={label}
        type="number"
        min={min}
        max={100}
        step="any"
        value={value}
        disabled={disabled}
        onChange={(e) => change(e.currentTarget.value)}
      />
    </label>
  )
}

const flip = (type: string) => type === 'flipX' || type === 'flipY'
function Follow({ view, clip, played, disabled, region }: Tool & { played: PlayedCut; region: string }) {
  const { frame, box, cut, onInspect } = view
  const [action, setAction] = useState<FollowMotionOp['action']>('caption')
  const [target, setTarget] = useState('')
  const [x, setX] = useState('0')
  const [y, setY] = useState('0')
  const targets = useMemo(() => {
    const overlaps = (item: { start: number; frames: number }) => item.start < endOf(clip) && endOf(item) > clip.start
    if (action === 'effect')
      return (clip.effects ?? []).flatMap(({ type, disabled }, i) =>
        disabled || flip(type) ? [] : [{ id: String(i), label: `${i + 1} · ${effectNames[type]}` }],
      )
    if (action === 'sticker')
      return (played.overlays ?? [])
        .filter((item) => item.id !== clip.id && !item.protected && overlaps(item))
        .map((item) => ({ id: item.id, label: `${timecode(item.start, played.fps)} · 叠加 ${item.lane} · ${item.name}` }))
    return played.captions
      .filter(overlaps)
      .map((item) => ({ id: item.id, label: `${timecode(item.start, played.fps)} · ${item.lane ? '标题' : '字幕'} · ${item.text}` }))
  }, [action, clip, played])
  const selected = targets.some((item) => item.id === target)
  const missing = {
    caption: '没有与片段重叠的字幕或标题',
    sticker: '没有与片段重叠的其他可编辑叠加画面',
    effect: '请先添加并启用可跟踪的非翻转效果',
  }
  const problem = !moving(clip)
    ? '请选至少两帧的非定格视频。'
    : cut.locked.includes(action === 'caption' ? 'captions' : 'picture')
      ? action === 'caption'
        ? '字幕轨已锁定。'
        : '画面轨已锁定。'
      : action === 'effect' && clip.protected
        ? '请先解除镜头保护。'
        : !targets.length
          ? missing[action]
          : !selected
            ? '请选择跟随目标。'
            : action !== 'effect' && (!valid(x, -100, 100) || !valid(y, -100, 100))
              ? '偏移范围为 −100% 到 100%。'
              : region
  const base = { type: 'followMotion', id: clip.id, frame } as const
  const operation: FollowMotionOp | undefined =
    box &&
    (action === 'effect'
      ? { ...base, box, action, index: Number(target) }
      : { ...base, box, action, target, offsetX: Number(x) / 100, offsetY: Number(y) / 100 })
  return (
    <>
      <label>
        跟随对象
        <select
          aria-label="跟随对象"
          disabled={disabled}
          value={action}
          onChange={(e) => {
            setAction(e.currentTarget.value as typeof action)
            setTarget('')
          }}
        >
          <option value="caption">字幕或标题</option>
          <option value="sticker">贴纸或叠加画面</option>
          <option value="effect">本片段的效果遮罩</option>
        </select>
      </label>
      {!!targets.length && (
        <label>
          跟随目标
          <select
            aria-label="跟随目标"
            disabled={disabled}
            value={selected ? target : ''}
            onChange={(e) => setTarget(e.currentTarget.value)}
          >
            <option value="">{target && !selected ? '目标已失效，请重选' : '选择目标'}</option>
            {targets.map(({ id, label }) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </label>
      )}
      {action === 'effect' ? (
        <>
          <button type="button" disabled={view.busy} onClick={() => onInspect(clip.id)}>
            编辑片段效果
          </button>
          {selected && (
            <p className="studio-note">{clip.effects?.[Number(target)]?.mask ? '将替换遮罩的位置关键帧。' : '将按选区添加矩形遮罩。'}</p>
          )}
        </>
      ) : (
        selected && (
          <>
            <div className="studio-grid">
              <Percent label="水平偏移（%）" min={-100} value={x} disabled={disabled} change={setX} />
              <Percent label="垂直偏移（%）" min={-100} value={y} disabled={disabled} change={setY} />
            </div>
            <p className="studio-note">
              {action === 'caption' ? '文字底部中心' : '叠加画面中心'}跟随选区，替换重叠时段的位置关键帧。向右、向下为正。
            </p>
          </>
        )
      )}
      <Preview view={view} disabled={disabled} operation={operation} problem={problem} label="预览跟踪" />
    </>
  )
}

function Matte({ view, clip, disabled, region, runBlock }: Tool & { region: string; runBlock: string }) {
  const { cut, frame, box, media } = view
  const [action, setAction] = useState<MatteOp['action']>('foreground')
  const [track, setTrack] = useState(true)
  const [feather, setFeather] = useState('2')
  const [ref, setRef] = useState('')
  const [x, setX] = useState('50')
  const [y, setY] = useState('50')
  const images = useMemo(() => (action === 'repaint' ? media.filter((item) => item.source.kind === 'image') : []), [action, media])
  const options = useMemo(
    () =>
      images.map(({ ref, source }, i) => (
        <option key={ref} value={ref}>
          {i + 1} · {source.name}
        </option>
      )),
    [images],
  )
  const selected = ref && images.find((item) => item.ref === ref)?.source
  const segment = action === 'foreground' || action === 'background'
  const sourceProblem = useMemo(() => workingPictureProblem(cut, clip), [cut, clip])
  const problem =
    runBlock ||
    sourceProblem ||
    (action === 'repaint' && !selected
      ? images.length
        ? '请选择修补图片。'
        : '请先在项目中添加图片。'
      : !valid(feather, 0, 32)
        ? '羽化范围为 0 到 32 像素。'
        : segment && (!valid(x, 0, 100) || !valid(y, 0, 100))
          ? '请在框内指定主体位置（0% 到 100%）。'
          : region)
  let operation: MatteOp | undefined
  if (box) {
    const base = { type: 'matte', id: clip.id, frame, box, track: moving(clip) && track, feather: Number(feather) } as const
    if (action === 'repaint') operation = { ...base, action, ref }
    else if (action === 'remove') operation = { ...base, action }
    else {
      const [l, t, r, b] = box
      const at = (from: number, to: number, percent: string) => Math.min(to, from + (to - from) * (Number(percent) / 100))
      operation = { ...base, action, seed: { x: at(l, r, x), y: at(t, b, y) } }
    }
  }
  return (
    <>
      <div className="studio-grid">
        <label>
          局部处理
          <select
            aria-label="局部处理"
            disabled={disabled}
            value={action}
            onChange={(e) => setAction(e.currentTarget.value as typeof action)}
          >
            <option value="foreground">保留主体</option>
            <option value="background">保留背景</option>
            <option value="remove">擦除杂物</option>
            <option value="repaint">图片修补</option>
          </select>
        </label>
        <label>
          羽化（像素）
          <input
            type="number"
            min={0}
            max={32}
            step="any"
            aria-label="羽化（像素）"
            disabled={disabled}
            value={feather}
            onChange={(e) => setFeather(e.currentTarget.value)}
          />
        </label>
      </div>
      {moving(clip) && (
        <label className="studio-check">
          <input
            type="checkbox"
            aria-label="跟踪选区"
            checked={track}
            disabled={disabled}
            onChange={(e) => setTrack(e.currentTarget.checked)}
          />
          跟踪选区
        </label>
      )}
      {segment ? (
        <>
          <p className="studio-note">输出透明 WebM。框内留少许背景，采样点放在主体内部。</p>
          <details>
            <summary>主体采样点 · 从选框左上角起</summary>
            <div className="studio-grid">
              <Percent label="框内横向位置（%）" value={x} disabled={disabled} change={setX} />
              <Percent label="框内纵向位置（%）" value={y} disabled={disabled} change={setY} />
            </div>
          </details>
        </>
      ) : action === 'repaint' ? (
        <>
          <label>
            修补图片
            <select
              aria-label="修补图片"
              disabled={disabled || !images.length}
              value={selected ? ref : ''}
              onChange={(e) => setRef(e.currentTarget.value)}
            >
              <option value="">{ref && !selected ? '图片已失效，请重选' : '选择项目图片'}</option>
              {options}
            </select>
          </label>
          {selected && (
            <div className="studio-row">
              <img
                src={assetUrl(selected.asset)}
                loading="lazy"
                alt={selected.name}
                width={60}
                height={44}
                style={{ objectFit: 'contain' }}
              />
              <small>将图片缩放到选区，保留框外画面。</small>
            </div>
          )}
        </>
      ) : (
        <p className="studio-note">用周围画面逐帧填补小块杂物，框外需留有可用背景。</p>
      )}
      <Preview view={view} disabled={disabled} operation={operation} problem={problem} label="预览抠像与修补" />
    </>
  )
}

export function StudioVideo(view: View) {
  const { cut, store, frame, box, selectedIds, onSeek, onBox, busy } = view
  const played = useMemo(() => playedCut(cut), [cut])
  const pictures = useMemo(
    () => [...played.clips, ...(played.overlays ?? [])].filter((item) => item.source && item.source.kind !== 'audio'),
    [played],
  )
  const sources = useMemo(
    () =>
      pictures.map((item) => (
        <option key={item.id} value={item.id}>
          {timecode(item.start, cut.fps)} · {'lane' in item ? `叠加 ${item.lane}` : '主轨'} · {item.name}
          {item.protected ? '（已保护）' : ''}
        </option>
      )),
    [pictures, cut.fps],
  )
  const selected = useMemo(() => {
    if (!selectedIds.length) return
    const ids = new Set(selectedIds)
    return (
      pictures.find((item) => ids.has(item.id))?.id ??
      cut.clips.find((item) => ids.has(item.id))?.id ??
      cut.overlays?.find((item) => ids.has(item.id))?.id
    )
  }, [cut, pictures, selectedIds])
  const [pick, setPick] = useState<{ selection?: string; id: string }>()
  if (pick && pick.selection !== selected) setPick(undefined)
  const id = pick?.id ?? selected
  const chosen = useMemo(() => (id ? pictures.find((item) => item.id === id) : undefined), [id, pictures])
  const main = !id && clipAt(played.clips, frame)
  const active = id
    ? chosen
    : main && main.source && main.source.kind !== 'audio'
      ? main
      : played.overlays?.findLast((item) => inFrame(item, frame))
  const runBlock = useStore(store, (s) => (holds(s, 'run') ? '' : '当前账号没有生成权限。'))
  const disabled = busy || view.readOnly || !!view.blocked
  if (!pictures.length) return <p className="studio-note">请先在时间线添加视频或图片。</p>
  const here = active && inFrame(active, frame)
  const region = active?.effects?.some((e) => !e.disabled && e.mask && flip(e.type))
    ? '请先关闭带遮罩的翻转效果。'
    : !here
      ? '请先定位到片段内，再框选区域。'
      : !box
        ? '请在预览画面框选区域。'
        : ''
  const next = active && !('lane' in active) ? clipAt(played.clips, endOf(active)) : undefined
  const video = active?.source?.kind === 'video'
  return (
    <>
      <section className="studio-section">
        <label>
          处理片段
          <select
            aria-label="处理片段"
            disabled={busy}
            value={active?.id ?? ''}
            onChange={(e) => {
              const item = pictures.find((item) => item.id === e.currentTarget.value)
              if (!item) return
              setPick({ selection: selected, id: item.id })
              if (!inFrame(item, frame)) onSeek(item.start)
            }}
          >
            {!active && <option value="">{id ? '片段不可用，请重选' : '选择画面片段'}</option>}
            {sources}
          </select>
        </label>
        {active && (
          <>
            <div className="studio-row">
              <strong>{active.frames} 帧</strong>
              <button type="button" disabled={busy} onClick={() => onSeek(active.start)}>
                定位片段
              </button>
              <button type="button" disabled={disabled || !here || !onBox} onClick={onBox}>
                {box && here ? '调整选框' : '框选区域'}
              </button>
            </div>
            {here && box && (
              <p className="studio-note">
                {timecode(frame, cut.fps)} · 已框选画面的 {Math.round((box[2] - box[0]) * 100)}% × {Math.round((box[3] - box[1]) * 100)}%
              </p>
            )}
          </>
        )}
      </section>
      {active && (
        <>
          <details name="studio-video" className="studio-section" open={video}>
            <summary>画质增强与补帧</summary>
            <Enhance view={view} disabled={disabled} clip={active} next={next} runBlock={runBlock} />
          </details>
          <details name="studio-video" className="studio-section">
            <summary>运动跟踪</summary>
            <Follow key={active.id} view={view} disabled={disabled} clip={active} played={played} region={region} />
          </details>
          <details name="studio-video" className="studio-section" open={!video}>
            <summary>抠像与局部修补</summary>
            <Matte key={active.id} view={view} disabled={disabled} clip={active} region={region} runBlock={runBlock} />
          </details>
        </>
      )}
    </>
  )
}
