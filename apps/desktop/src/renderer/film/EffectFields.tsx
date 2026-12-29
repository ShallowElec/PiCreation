import { useMemo, useState } from 'react'
import { nextTimelineId } from '@picreation/kernel/shared/editCut'
import type { StyleOp } from '@picreation/kernel/shared/editEffects'
import type { Adjustment, Blend, Effect } from '@picreation/kernel/shared/effects'
import { filmLength, playedCut, type Cut, type Overlay, type PlayedClip } from '@picreation/kernel/shared/timeline'
import { ChevronDown, Eye, IconButton, Off, Plus, Trash } from '../icons'
import { EffectParameters } from './EffectParameters'
import { Field, NumberField } from './InspectorFields'

type Picture = PlayedClip | Overlay
interface Props {
  cut: Cut
  clip: Picture
  selectedIds: readonly string[] | undefined
  range: { start: number; end: number } | undefined
  frame: number | undefined
  onSeek: ((frame: number) => void) | undefined
  onTrackMask: ((id: string, index: number) => void) | undefined
  disabled: boolean
  styleCut(op: StyleOp): void
  fail(message: string): void
}

export const effectNames: Record<Effect['type'], string> = {
  blur: '模糊',
  sharpen: '锐化',
  mosaic: '马赛克',
  vignette: '暗角',
  grain: '颗粒',
  flipX: '水平翻转',
  flipY: '垂直翻转',
  tones: '高光与阴影',
  lut: 'LUT 调色',
  key: '色度抠像',
  mask: '遮罩裁切',
}
const blends: Record<Blend, string> = {
  normal: '正常',
  multiply: '正片叠底',
  screen: '滤色',
  overlay: '叠加',
  darken: '变暗',
  lighten: '变亮',
  difference: '差值',
}
const allowedOnLayer = (type: Effect['type']) => type !== 'key' && type !== 'mask'
const kinds = Object.keys(effectNames) as Effect['type'][]

function added(type: Effect['type']): Effect {
  switch (type) {
    case 'mask':
      return { type, mask: { shape: 'ellipse', x: 0.5, y: 0.5, width: 0.5, height: 0.5 } }
    case 'flipX':
    case 'flipY':
      return { type }
    case 'tones':
      return { type, highlights: -0.2, shadows: 0.2 }
    case 'lut':
      return { type, look: 'cinema', amount: 1 }
    case 'key':
      return { type, color: '#00ff00', similarity: 0.2, softness: 0.1 }
    case 'blur':
    case 'sharpen':
    case 'mosaic':
    case 'vignette':
    case 'grain':
      return { type, amount: 0.35 }
  }
}

/** A mixed timeline selection can include sounds, groups and the source picture itself. */
function useDestinations({ cut, clip, selectedIds }: Props) {
  return useMemo(() => {
    const selection = new Set(selectedIds)
    const all = [...cut.clips, ...(cut.overlays ?? [])].filter((item) => item.id !== clip.id && !item.protected && !item.excluded)
    return { all, chosen: all.filter((item) => selection.has(item.id)) }
  }, [cut.clips, cut.overlays, clip.id, selectedIds])
}

type Properties = Extract<StyleOp, { action: 'copy' }>['properties']
const labels: Record<Properties[number], string> = {
  effects: '效果与遮罩',
  grade: '调色',
  transform: '静态变换',
  transition: '转场',
  retime: '播放效果',
  blend: '混合模式',
}

function CopyFields(props: Props) {
  const { clip, disabled, styleCut } = props
  const { all, chosen } = useDestinations(props)
  const [destination, setDestination] = useState(chosen.length ? 'chosen' : '')
  const [properties, setProperties] = useState<Properties>(['effects'])
  if (!all.length) return <p className="film-inspector-note">没有其他可编辑的画面</p>
  const targets = destination === 'chosen' ? chosen : destination === 'all' ? all : all.filter((item) => `one:${item.id}` === destination)
  const canUse = (key: Properties[number]) => {
    if (key === 'blend') return 'lane' in clip && targets.every((target) => 'lane' in target)
    if (key === 'retime') return clip.source?.kind === 'video' && targets.every((target) => target.source?.kind === 'video')
    return true
  }
  const included = properties.filter(canUse)
  return (
    <div className="film-fx-editor">
      <Field label="复制到">
        <select aria-label="复制到" value={destination} disabled={disabled} onChange={(e) => setDestination(e.currentTarget.value)}>
          <option value="">选择目标画面</option>
          {!!chosen.length && <option value="chosen">已选的其他可编辑画面 · {chosen.length}</option>}
          <option value="all">其他全部可编辑画面 · {all.length}</option>
          {all.map((item, i) => (
            <option key={item.id} value={`one:${item.id}`}>
              {i + 1} · {item.name}
              {'lane' in item ? ` · 叠加轨 ${item.lane}` : ''}
            </option>
          ))}
        </select>
      </Field>
      <div className="film-inspector-actions" role="group" aria-label="要复制的属性">
        {(Object.keys(labels) as Properties).map((key) => (
          <button
            type="button"
            key={key}
            disabled={disabled || !canUse(key)}
            aria-pressed={included.includes(key)}
            onClick={() => setProperties(properties.includes(key) ? properties.filter((p) => p !== key) : [...properties, key])}
          >
            {labels[key]}
          </button>
        ))}
      </div>
      <p className="film-inspector-note">
        {targets.length > 500 ? '一次最多复制到 500 个画面' : '覆盖目标的对应属性，跳过已保护和已排除的画面。'}
      </p>
      <div className="film-inspector-actions">
        <button
          type="button"
          disabled={disabled || !targets.length || targets.length > 500 || !included.length}
          onClick={() => styleCut({ action: 'copy', from: clip.id, ids: targets.map((item) => item.id), properties: included })}
        >
          应用到 {targets.length} 个画面
        </button>
      </div>
    </div>
  )
}

interface StackProps {
  editor: Props
  target: Picture | Adjustment
}
function Presets({ editor, target, replace }: StackProps & { replace(effects: Effect[]): void }) {
  const { disabled, styleCut, cut } = editor
  const { chosen } = useDestinations(editor)
  const presets = cut.effectPresets ?? []
  const [picked, setPicked] = useState('')
  const [name, setName] = useState('')
  const preset = presets.find((item) => item.name === picked)
  const key = name.trim()
  const exists = presets.some((item) => item.name === key)
  const layer = !('fit' in target)
  const incompatible = layer && preset?.effects.some((effect) => !allowedOnLayer(effect.type))
  return (
    <div className="film-fx-editor">
      {!!presets.length && (
        <>
          <Field label="效果预设">
            <select aria-label="效果预设" value={preset?.name ?? ''} disabled={disabled} onChange={(e) => setPicked(e.currentTarget.value)}>
              <option value="">选择本剪辑的预设</option>
              {presets.map(({ name }) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </Field>
          {preset && (
            <>
              <p className="film-inspector-note">
                {incompatible ? '调整图层不支持抠像或遮罩裁切' : preset.effects.map((effect) => effectNames[effect.type]).join(' → ')}
              </p>
              <div className="film-inspector-actions">
                <button type="button" disabled={disabled || incompatible} onClick={() => replace(preset.effects)}>
                  替换当前效果
                </button>
                {!layer && !!chosen.length && (
                  <button
                    type="button"
                    disabled={disabled || chosen.length >= 500}
                    onClick={() => styleCut({ action: 'set', ids: [target.id, ...chosen.map((item) => item.id)], effects: preset.effects })}
                  >
                    替换所选 {chosen.length + 1} 个画面的效果
                  </button>
                )}
                <button
                  type="button"
                  className="film-inspector-danger"
                  disabled={disabled}
                  onClick={() => styleCut({ action: 'preset', name: preset.name, effects: null })}
                >
                  删除预设
                </button>
              </div>
            </>
          )}
        </>
      )}
      <div className="film-fx-line film-inspector-actions">
        <Field label="另存为">
          <input
            type="text"
            aria-label="预设名称"
            value={name}
            maxLength={128}
            placeholder="预设名称"
            disabled={disabled || !target.effects?.length}
            onChange={(e) => setName(e.currentTarget.value)}
          />
        </Field>
        <button
          type="button"
          disabled={disabled || !key || !target.effects?.length || (!exists && presets.length >= 64)}
          onClick={() => {
            styleCut({ action: 'preset', name: key, effects: target.effects! })
            setPicked(key)
          }}
        >
          {exists ? '覆盖预设' : '保存预设'}
        </button>
      </div>
      {!target.effects?.length && <p className="film-inspector-note">添加效果后可保存为预设</p>}
      {!exists && presets.length >= 64 && <p className="film-inspector-note">已达 64 个预设，请先删除或覆盖已有预设</p>}
    </div>
  )
}

function Stack({ editor, target }: StackProps) {
  const { disabled, frame, onSeek, onTrackMask, styleCut, fail } = editor
  const [active, setActive] = useState<number>()
  const [showPresets, setShowPresets] = useState(false)
  const effects = target.effects ?? []
  const layer = !('fit' in target)
  const replace = (effects: Effect[]) =>
    styleCut(layer ? { action: 'adjust', layer: { ...target, effects } } : { action: 'set', ids: [target.id], effects })
  const trackable = !layer && target.source?.kind === 'video' && !target.excluded && !target.retime?.freeze && target.frames > 1
  const move = (from: number, to: number) => {
    const next = effects.slice()
    next[from] = effects[to]!
    next[to] = effects[from]!
    replace(next)
    if (active === from || active === to) setActive(active === from ? to : from)
  }
  return (
    <>
      <div className="film-fx-line film-inspector-actions">
        <Field label="添加效果">
          <select
            aria-label="添加效果"
            disabled={disabled || effects.length >= 16}
            value=""
            onChange={(e) => {
              const type = e.currentTarget.value as Effect['type']
              if (!type) return
              replace([...effects, added(type)])
              setActive(effects.length)
            }}
          >
            <option value="">{effects.length >= 16 ? '已达 16 项上限' : '选择效果…'}</option>
            {kinds.map(
              (type) =>
                (!layer || allowedOnLayer(type)) && (
                  <option key={type} value={type}>
                    {effectNames[type]}
                  </option>
                ),
            )}
          </select>
        </Field>
        <button type="button" aria-expanded={showPresets} onClick={() => setShowPresets(!showPresets)}>
          效果预设
        </button>
      </div>
      {showPresets && (
        <Presets
          editor={editor}
          target={target}
          replace={(effects) => {
            replace(effects)
            setActive(undefined)
          }}
        />
      )}
      {effects.map((effect, index) => {
        const expanded = index === active
        const label = `${index + 1} · ${effectNames[effect.type]}`
        const update = (next: Effect) => replace(effects.with(index, next))
        return (
          <div key={`${index}:${effect.type}`} className="film-fx-entry">
            <div className="film-fx-line">
              <button
                className="film-fx-name"
                type="button"
                aria-label={`编辑效果 ${label}`}
                aria-expanded={expanded}
                onClick={() => setActive(expanded ? undefined : index)}
              >
                <ChevronDown />
                {label}
                {effect.disabled ? <small>已停用</small> : effect.mask && effect.type !== 'mask' && <small>遮罩</small>}
              </button>
              <IconButton
                small
                label={`${effect.disabled ? '启用' : '停用'}效果 ${label}`}
                disabled={disabled}
                onClick={() => update({ ...effect, disabled: !effect.disabled })}
              >
                {effect.disabled ? <Off /> : <Eye />}
              </IconButton>
              <IconButton small label={`上移效果 ${label}`} disabled={disabled || index === 0} onClick={() => move(index, index - 1)}>
                <span className="film-fx-up">
                  <ChevronDown />
                </span>
              </IconButton>
              <IconButton
                small
                label={`下移效果 ${label}`}
                disabled={disabled || index === effects.length - 1}
                onClick={() => move(index, index + 1)}
              >
                <ChevronDown />
              </IconButton>
              <IconButton
                small
                label={`删除效果 ${label}`}
                disabled={disabled}
                onClick={() => {
                  replace(effects.toSpliced(index, 1))
                  if (active !== undefined && active >= index) setActive(expanded ? undefined : active - 1)
                }}
              >
                <Trash />
              </IconButton>
            </div>
            {expanded && (
              <EffectParameters
                effect={effect}
                aspect={editor.cut.width / editor.cut.height}
                change={update}
                disabled={disabled}
                fail={fail}
                frame={frame}
                span={target}
                onSeek={onSeek}
                onTrack={trackable && onTrackMask ? () => onTrackMask(target.id, index) : undefined}
              />
            )}
          </div>
        )
      })}
    </>
  )
}

function LayerName({ name, disabled, save }: { name: string; disabled: boolean; save(name: string): void }) {
  const [draft, setDraft] = useState(name)
  return (
    <Field label="名称">
      <input
        type="text"
        aria-label="调整图层名称"
        disabled={disabled}
        value={draft}
        maxLength={128}
        onChange={(e) => setDraft(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Enter') e.currentTarget.blur()
          if (e.key === 'Escape') {
            e.stopPropagation()
            setDraft(name)
          }
        }}
        onBlur={() => {
          const next = draft.trim() || name
          if (next !== name && !disabled) save(next)
          setDraft(next)
        }}
      />
    </Field>
  )
}

function Layers({ editor }: { editor: Props }) {
  const { cut, clip, range, frame, onSeek, disabled, styleCut, fail } = editor
  const layers = cut.adjustments ?? []
  const [id, setId] = useState(
    () => layers.find((item) => frame !== undefined && frame >= item.start && frame < item.start + item.frames)?.id,
  )
  const layer = layers.find((item) => item.id === id) ?? layers[0]
  const span = range ? { start: range.start, frames: range.end - range.start } : { start: clip.start, frames: clip.frames }
  const add = () => {
    const id = nextTimelineId(cut, 'adjustment', new Set(layers.map((item) => item.id)))
    styleCut({ action: 'adjust', layer: { id, name: `调整图层 ${id.split('-').at(-1)}`, ...span, effects: [] } })
    setId(id)
  }
  if (!layer)
    return (
      <div className="film-inspector-actions">
        <button type="button" disabled={disabled} onClick={add}>
          {range ? '在选区添加调整图层' : '在此片段添加调整图层'}
        </button>
      </div>
    )
  const update = (patch: Partial<Adjustment>) => {
    styleCut({ action: 'adjust', layer: { ...layer, ...patch } })
    setId(layer.id)
  }
  return (
    <div className="film-fx-editor">
      <div className="film-fx-line">
        <Field label="图层">
          <select aria-label="选择调整图层" value={layer.id} onChange={(e) => setId(e.currentTarget.value)}>
            {layers.map((item, i) => (
              <option key={item.id} value={item.id}>
                {i + 1} · {item.name}
                {item.disabled ? '（已停用）' : ''}
              </option>
            ))}
          </select>
        </Field>
        <IconButton
          small
          label={range ? '在选区添加调整图层' : '在此片段添加调整图层'}
          disabled={disabled || layers.length >= 32}
          onClick={add}
        >
          <Plus />
        </IconButton>
        <IconButton
          small
          label={layer.disabled ? '启用调整图层' : '停用调整图层'}
          disabled={disabled}
          onClick={() => update({ disabled: !layer.disabled })}
        >
          {layer.disabled ? <Off /> : <Eye />}
        </IconButton>
        <IconButton small label="删除调整图层" disabled={disabled} onClick={() => styleCut({ action: 'removeAdjustment', id: layer.id })}>
          <Trash />
        </IconButton>
      </div>
      <LayerName key={`${layer.id}:${layer.name}`} name={layer.name} disabled={disabled} save={(name) => update({ name })} />
      <div className="film-inspector-grid film-text-grid">
        <NumberField
          label="开始"
          name="调整图层开始帧"
          value={layer.start}
          unit="帧"
          min={0}
          disabled={disabled}
          onValue={(start) => (Number.isInteger(start) && start >= 0 ? update({ start }) : fail('开始帧必须是非负整数'))}
        />
        <NumberField
          label="时长"
          name="调整图层时长"
          value={layer.frames}
          unit="帧"
          min={1}
          disabled={disabled}
          onValue={(frames) => (Number.isInteger(frames) && frames > 0 ? update({ frames }) : fail('时长至少为一帧'))}
        />
      </div>
      <div className="film-inspector-actions">
        {onSeek && (
          <button type="button" onClick={() => onSeek(layer.start)}>
            定位图层
          </button>
        )}
        <button type="button" disabled={disabled} onClick={() => update(span)}>
          {range ? '覆盖选区' : '覆盖此片段'}
        </button>
        <button type="button" disabled={disabled} onClick={() => update({ start: 0, frames: filmLength(playedCut(cut)) })}>
          铺满全片
        </button>
      </div>
      <Stack key={layer.id} editor={editor} target={layer} />
    </div>
  )
}

export function EffectFields(props: Props) {
  const { cut, clip, disabled, styleCut } = props
  const [open, setOpen] = useState<string>()
  const toggle = (name: string, count?: number) => (
    <button type="button" aria-label={name} aria-expanded={open === name} onClick={() => setOpen(open === name ? undefined : name)}>
      {name}
      {!!count && <small>{count}</small>}
    </button>
  )
  return (
    <section className="film-inspector-section">
      <div className="film-inspector-actions film-fx-switch" role="group" aria-label="画面效果">
        {toggle('效果与遮罩', clip.effects?.length)}
        {toggle('调整图层', cut.adjustments?.length)}
        {toggle('复制属性')}
      </div>
      {open === '效果与遮罩' && (
        <>
          {('lane' in clip || (clip.blend && clip.blend !== 'normal')) && (
            <Field label="混合模式">
              <select
                aria-label="混合模式"
                disabled={disabled}
                value={clip.blend ?? 'normal'}
                onChange={(e) => styleCut({ action: 'set', ids: [clip.id], blend: e.currentTarget.value as Blend })}
              >
                {Object.entries(blends).map(([key, name]) => (
                  <option key={key} value={key} disabled={key !== 'normal' && !('lane' in clip)}>
                    {name}
                  </option>
                ))}
              </select>
            </Field>
          )}
          <Stack editor={props} target={clip} />
        </>
      )}
      {open === '调整图层' && <Layers editor={props} />}
      {open === '复制属性' && <CopyFields {...props} />}
    </section>
  )
}
