import { useMemo, useState } from 'react'
import type { FinishOp } from '@picreation/kernel/shared/finish'
import { audible, endOf, type PlayedClip, type PlayedCut, type PlayedSound } from '@picreation/kernel/shared/timeline'
import { timecode } from './assemble'
import type { FinishView } from './finishJob'

const formats = [
  { width: 1080, height: 1920, label: '竖屏 9:16' },
  { width: 1920, height: 1080, label: '横屏 16:9' },
  { width: 1080, height: 1080, label: '方形 1:1' },
  { width: 1080, height: 1350, label: '竖屏 4:5' },
]

const hasGain = (item: PlayedClip | PlayedSound) =>
  item.master?.gain !== 0 &&
  (item.keyframes?.some((key) => key.volume !== undefined) ? item.keyframes.some((key) => !!key.volume) : item.volume > 0)

export function FinishTools({
  view,
  played,
  disabled,
  run,
}: {
  view: FinishView
  played: PlayedCut
  disabled: boolean
  run(operation: FinishOp): void
}) {
  const { cut, selectedIds, range, box, frame } = view
  const [scope, setScope] = useState('all')
  const [reference, setReference] = useState('')
  const [format, setFormat] = useState('')
  const [automatic, setAutomatic] = useState(false)
  const { visible, selected, marked } = useMemo(() => {
    const visible = [...played.clips, ...(played.overlays ?? [])]
    const ids = new Set(selectedIds)
    return {
      visible,
      selected: visible.filter((clip) => ids.has(clip.id)),
      marked: range ? played.clips.filter((clip) => clip.start < range.end && endOf(clip) > range.start) : [],
    }
  }, [played, range, selectedIds])
  const targets = scope === 'all' ? played.clips : scope === 'selected' ? selected : marked
  const ids = () => (scope === 'all' ? {} : { ids: targets.map(({ id }) => id) })
  const size = formats.find((item) => item.label === format) ?? cut
  const resize = size.width !== cut.width || size.height !== cut.height
  const protectedSize = resize && (cut.clips.some((item) => item.protected) || cut.overlays?.some((item) => item.protected))
  const editable = targets.filter((clip) => clip.source && !clip.protected)
  const blocked = cut.locked.includes('picture')
    ? '画面轨已锁定'
    : !targets.length
      ? '范围内没有画面片段'
      : !editable.length
        ? '范围内的镜头均受保护或缺少素材'
        : scope !== 'all' && targets.length > 1000
          ? '一次最多选中 1000 个镜头'
          : ''
  const missing = reference && !visible.some((clip) => clip.id === reference && clip.source)
  const useBox = box && !automatic
  const misplaced = useBox && !editable.some((clip) => clip.start <= frame && endOf(clip) > frame)
  const canMix = useMemo(() => {
    const video = !cut.locked.includes('picture') && !cut.locked.includes('dialogue') && audible(cut, 'dialogue')
    if (video && visible.some((item) => item.source?.kind === 'video' && !item.protected && hasGain(item))) return true
    const pinned = new Set(cut.clips.filter((clip) => clip.protected).map((clip) => clip.id))
    const own = new Set(cut.sounds.filter((s) => !s.source && typeof s.start !== 'number' && pinned.has(s.start[0])).map((s) => s.id))
    return played.sounds.some((item) => !own.has(item.id) && !cut.locked.includes(item.track) && audible(cut, item.track) && hasGain(item))
  }, [cut, played, visible])
  return (
    <div className="finish-sections">
      <section>
        <label className="finish-field">
          画面范围
          <select aria-label="画面范围" disabled={disabled} value={scope} onChange={(event) => setScope(event.currentTarget.value)}>
            <option value="all">全部主轨镜头 · {played.clips.length}</option>
            <option value="selected" disabled={!selected.length}>
              所选画面 · {selected.length}
            </option>
            <option value="marked" disabled={!marked.length}>
              入出点内整镜头 · {marked.length}
            </option>
          </select>
        </label>
        {blocked ? <p>{blocked}</p> : editable.length < targets.length && <p>跳过受保护或缺少素材的镜头</p>}
        <label className="finish-field">
          调色参考
          <select aria-label="调色参考" value={reference} disabled={disabled} onChange={(event) => setReference(event.currentTarget.value)}>
            <option value="">{targets.length > 1 ? '自动匹配色调' : '自动校正'}</option>
            {missing && <option value={reference}>参考镜头已失效</option>}
            {visible.map(
              (clip) =>
                clip.source && (
                  <option value={clip.id} key={clip.id}>
                    {timecode(clip.start, cut.fps)} · {clip.name}
                  </option>
                ),
            )}
          </select>
        </label>
        <button
          type="button"
          disabled={disabled || !!blocked || !!missing}
          onClick={() => run({ type: 'grade', ...ids(), ...(reference && { reference }) })}
        >
          统一调色
        </button>
      </section>
      <section>
        <label className="finish-field">
          画幅
          <select aria-label="重构画幅" value={format} disabled={disabled} onChange={(event) => setFormat(event.currentTarget.value)}>
            <option value="">
              保持 {cut.width} × {cut.height}
            </option>
            {formats.map((item) => (
              <option key={item.label} value={item.label}>
                {item.label} · {item.width} × {item.height}
              </option>
            ))}
          </select>
        </label>
        {resize && <p>{protectedSize ? '有镜头受保护，不能改变画幅' : '画幅改变整个版本，只跟踪范围内的镜头。'}</p>}
        {box ? (
          <label className="finish-inline">
            <input
              type="checkbox"
              disabled={disabled}
              checked={!automatic}
              onChange={(event) => setAutomatic(!event.currentTarget.checked)}
            />
            跟踪 {timecode(frame, cut.fps)} 的选框主体
          </label>
        ) : (
          <p>自动跟踪主体，也可在预览画面框选。</p>
        )}
        {misplaced && <p>选框不在可调整的镜头内</p>}
        <button
          type="button"
          disabled={disabled || !!blocked || !!protectedSize || !!misplaced}
          onClick={() => run({ type: 'reframe', ...ids(), width: size.width, height: size.height, ...(useBox && { box, frame }) })}
        >
          智能重构
        </button>
      </section>
      <section>
        <h3>全片声音</h3>
        <p>{canMix ? '人声增强、降噪、响度平衡，配乐随对白避让。' : '没有可混音的声音，请检查素材、静音和轨道锁。'}</p>
        <button type="button" disabled={disabled || !canMix} onClick={() => run({ type: 'mix' })}>
          智能混音
        </button>
      </section>
    </div>
  )
}
