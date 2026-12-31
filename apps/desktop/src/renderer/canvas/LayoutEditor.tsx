import { equal } from '@picreation/core'
import type { CreativeTools } from '@picreation/plugin-api'
import { assetUrl, thumbUrl } from '@picreation/kernel/shared/api'
import { readFilm } from '@picreation/kernel/shared/film'
import { cardTitle, readImage, shownResult, type Recipe } from '@picreation/kernel/shared/image'
import { kindOf } from '@picreation/kernel/shared/media'
import {
  layoutPatch,
  regionPatch,
  regionProblem,
  regionsOf,
  styleOf,
  type LayoutStyle,
  type Region,
} from '@picreation/kernel/shared/regions'
import { readText, replacesOwn, type TextMode } from '@picreation/kernel/shared/text'
import { useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type SyntheticEvent } from 'react'
import { createPortal } from 'react-dom'
import type { RecipeEdit } from '../actions'
import { Area, ChevronDown, Close, Crosshair, Eye, Frame, Off, People, Picture, Pointer, Text, Trash, Undo } from '../icons'
import { holdModal } from '../modal'
import { useStore, type Store } from '../store'
import { LayoutAssistant } from './LayoutAssistant'
import { Palette, type PaletteScope } from './Palette'
import './layoutEditor.css'

type Label = Region['label']
type Box = Region['bbox']
type Plan = { regions: Region[]; prompt: string }
type Sampling = { scope: PaletteScope; x: number; y: number; phase: 'loading' | 'queued' | 'ready' | 'failed'; problem?: string }
type Selection = { index: number; focus?: boolean; tool?: Label; sampling?: Sampling }
const names = { object: '物体', character: '人物', text: '文字' }
const icons = { object: Area, character: People, text: Text }
const labels: Label[] = ['object', 'character', 'text']
const visible = (regions: Region[]) => regions.reduce((n, r) => n + Number(!r.hidden), 0)
const stop = (e: SyntheticEvent) => e.stopPropagation()

/** Switching the kind back while editing restores the lettering, but only text boxes save it. */
function forRecipe(regions: Region[]): Region[] {
  const unused = (r: Region) => r.label !== 'text' && r.text !== undefined
  if (!regions.some(unused)) return regions
  return regions.map((region) => {
    if (!unused(region)) return region
    const { text: _text, ...rest } = region
    return rest
  })
}

/** Match the centred, uncropped trace on the board, including the empty margins around a different aspect ratio. */
function traceBounds(ratio: number) {
  const w = Math.min(1, ratio)
  const h = Math.min(1, 1 / ratio)
  return { x: (1 - w) / 2, y: (1 - h) / 2, w, h }
}

function onTrace(plan: Plan, ratio: number): Plan {
  const { x, y, w, h } = traceBounds(ratio)
  return {
    ...plan,
    regions: plan.regions.map(({ bbox: [l, t, r, b], ...rest }) => ({
      ...rest,
      bbox: [x + l * w, y + t * h, x + r * w, y + b * h],
    })),
  }
}

/** Sample the original, not the lossy thumbnail, its grid or its margins. */
function traceColor(image: HTMLImageElement, rect: DOMRect, a: number, b: number): { color: string } | { problem: string } {
  const { naturalWidth: width, naturalHeight: height } = image
  const unreadable = { problem: '无法读取底板颜色，请更换底板或手动输入色值' }
  if (!width || !height) return unreadable
  const { x, y, w, h } = traceBounds(width / height / (rect.width / rect.height))
  const left = Math.floor(((a - x) / w) * width)
  const top = Math.floor(((b - y) / h) * height)
  if (left < 0 || top < 0 || left >= width || top >= height) return { problem: '这里是留白，请点按底板图片' }
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 1
  const ctx = canvas.getContext('2d')
  if (!ctx) return unreadable
  try {
    ctx.drawImage(image, left, top, 1, 1, 0, 0, 1, 1)
    const data = ctx.getImageData(0, 0, 1, 1).data
    if (!data[3]) return { problem: '这里是透明区域，请换个位置' }
    const hex = (n: number) => n.toString(16).padStart(2, '0')
    return { color: `#${hex(data[0]!)}${hex(data[1]!)}${hex(data[2]!)}`.toUpperCase() }
  } catch (error) {
    if (!(error instanceof DOMException)) throw error
    return unreadable
  }
}

function withPalette<T extends Region | LayoutStyle>(item: T, colors: string[]): T {
  const next = { ...item }
  if (colors.length) next.palette = colors
  else delete next.palette
  return next
}

function StyleDetails({ style, change }: { style: LayoutStyle; change(style: LayoutStyle): void }) {
  const [custom, setCustom] = useState(!!style.medium && style.medium !== 'photograph')
  const photo = !style.medium?.trim() || style.medium.trim() === 'photograph'
  const set = (key: Exclude<keyof LayoutStyle, 'palette'>, value: string) => {
    const next = { ...style }
    if (value) next[key] = value
    else delete next[key]
    change(next)
  }
  return (
    <details className="layout-style step-more">
      <summary>
        背景与风格 <ChevronDown />
        {(style.background || style.aesthetics || style.lighting || style.medium || style.photo) && <small>已设置</small>}
      </summary>
      <div>
        <label>
          背景
          <textarea
            rows={2}
            placeholder="远处的雪山与松林"
            value={style.background ?? ''}
            onChange={(e) => set('background', e.target.value)}
          />
        </label>
        <label>
          美学
          <input placeholder="极简、复古" value={style.aesthetics ?? ''} onChange={(e) => set('aesthetics', e.target.value)} />
        </label>
        <label>
          光线
          <input placeholder="清晨的侧逆光" value={style.lighting ?? ''} onChange={(e) => set('lighting', e.target.value)} />
        </label>
        <label>
          媒介
          <select
            value={custom ? 'custom' : (style.medium ?? '')}
            onChange={(e) => {
              setCustom(e.target.value === 'custom')
              set('medium', e.target.value === 'photograph' ? 'photograph' : '')
            }}
          >
            <option value="">自动</option>
            <option value="photograph">摄影</option>
            <option value="custom">自填媒介</option>
          </select>
        </label>
        {custom && (
          <label>
            自填媒介
            <input placeholder="水彩、插画或油画" value={style.medium ?? ''} onChange={(e) => set('medium', e.target.value)} />
          </label>
        )}
        <label>
          {photo ? '摄影描述' : '艺术风格'}
          <input
            placeholder={photo ? '镜头、景深和颗粒感' : '柔和的水彩晕染'}
            value={style.photo ?? ''}
            onChange={(e) => set('photo', e.target.value)}
          />
        </label>
        {photo && !style.medium?.trim() && <small>只填摄影描述时，媒介默认为摄影。</small>}
      </div>
    </details>
  )
}

interface CardLayout {
  store: Store
  edit: RecipeEdit
  recipe: Recipe
  words: string
  from: string | undefined
  mode: TextMode | undefined
  tool: NonNullable<CreativeTools['layout']>
}

export function LayoutButton(props: CardLayout) {
  const [open, setOpen] = useState(false)
  const saved = useMemo(() => regionsOf(props.recipe), [props.recipe])
  const count = visible(saved)
  const { palette, style } = props.tool
  const colors = palette && (palette.global > 0 || palette.region > 0)
  return (
    <>
      <button
        type="button"
        className="layout-trigger"
        aria-haspopup="dialog"
        aria-label={`布局 ${count}`}
        data-tip={`画框安排物体、人物和文字${colors ? '，设置配色' : ''}${style ? '，调整风格' : ''}`}
        onClick={() => setOpen(true)}
      >
        <Frame /> 布局 <span>{count}</span>
      </button>
      {open && createPortal(<LayoutEditor {...props} saved={saved} close={() => setOpen(false)} />, document.body)}
    </>
  )
}

function LayoutEditor({ store, edit, recipe, words, from, mode, tool, saved, close }: CardLayout & { saved: Region[]; close(): void }) {
  const incoming = useStore(store, (s) => (from ? readText(s.doc.nodes[from])?.text : undefined))
  const linked = from !== undefined && replacesOwn(incoming ?? '', mode)
  // A model may expose just one part of the style. Keep the rest when applying a change.
  const savedStyle = useMemo(() => styleOf(recipe), [recipe])
  const [start] = useState(() => ({
    recipe,
    prompt: linked ? (incoming ?? '') : words,
    linked,
    regions: saved,
    tool,
    style: savedStyle,
  }))
  const [plan, setPlan] = useState<Plan>(start)
  const [style, setStyle] = useState(start.style)
  // A replacement can reuse the selected index but must not inherit its unfinished colour input.
  const [revision, setRevision] = useState(0)
  const [before, setBefore] = useState<Plan>()
  const [asset, setAsset] = useState<string>()
  const [traceRatio, setTraceRatio] = useState<number>()
  const [picking, setPicking] = useState(false)
  const [checked, setChecked] = useState(false)
  const [choice, choose] = useState<Selection>({ index: 0, tool: saved.length ? undefined : 'object' })
  const { prompt, regions } = plan
  const { width, height } = start.recipe
  const selected = choice.index
  const current = regions[selected]
  const dialog = useRef<HTMLDialogElement>(null)
  const caption = useRef<HTMLTextAreaElement>(null)
  const text = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    const el = dialog.current!
    const release = holdModal('layout')
    el.showModal()
    el.querySelector<HTMLElement>('.layout-board')?.focus({ preventScroll: true })
    return () => {
      release()
      el.close()
    }
  }, [])
  useLayoutEffect(() => {
    if (!choice.focus) return
    const field = text.current && !text.current.value.trim() ? text.current : caption.current
    field?.focus()
  }, [choice])

  const update = (index: number, region: Region) => setPlan({ prompt, regions: regions.with(index, region) })
  const remove = (index: number) => {
    if (index === selected) setRevision((n) => n + 1)
    setPlan({ prompt, regions: regions.toSpliced(index, 1) })
    choose({ index: index < selected ? selected - 1 : Math.min(selected, regions.length - 2) })
  }
  const replace = (next: Plan) => {
    setRevision((n) => n + 1)
    setPicking(false)
    setPlan(start.linked ? { ...next, prompt: start.prompt } : next)
    choose({ index: 0 })
    setChecked(false)
  }
  const sample = (scope?: PaletteScope) => {
    setPicking(false)
    choose({ index: selected, tool: choice.tool, sampling: scope && { scope, x: 0.5, y: 0.5, phase: 'loading' } })
  }
  const colorsOf = (scope: PaletteScope) => (scope === '全图' ? style : current)?.palette
  const limitOf = (scope: PaletteScope) => tool.palette?.[scope === '全图' ? 'global' : 'region'] ?? 0
  const changePalette = (scope: PaletteScope, colors: string[]) => {
    if (choice.sampling) sample()
    if (scope === '全图') setStyle(withPalette(style, colors))
    else if (current) update(selected, withPalette(current, colors))
  }
  const palette = (scope: PaletteScope) => {
    const limit = limitOf(scope)
    if (!limit) return null
    const sampling = choice.sampling?.scope === scope
    return (
      <Palette
        key={scope === '区域' ? revision : scope}
        scope={scope}
        limit={limit}
        colors={colorsOf(scope)}
        global={scope === '区域' && limitOf('全图') ? style.palette : undefined}
        sampling={sampling}
        sample={traceRatio ? () => sample(sampling ? undefined : scope) : undefined}
        change={(colors) => changePalette(scope, colors)}
      />
    )
  }
  const styled = !equal(style, start.style)
  const reword = !start.linked && prompt !== start.prompt
  // Other tools can edit the same recipe. Patch the live settings, not the opening snapshot.
  const conflict =
    recipe.model !== start.recipe.model ||
    !equal(tool, start.tool) ||
    (styled && !equal(savedStyle, start.style)) ||
    width !== recipe.width ||
    height !== recipe.height ||
    linked !== start.linked ||
    (start.linked && incoming !== start.prompt) ||
    (reword && (words !== start.prompt || recipe.prompt !== start.recipe.prompt)) ||
    (!equal(saved, start.regions) && !equal(regions, start.regions))
  const issue = checked && regionProblem(regions)
  const apply = () => {
    const missing = regions.findIndex((r) => regionProblem([r]) !== null)
    if (missing !== -1) {
      setChecked(true)
      choose({ index: missing, focus: true })
      return
    }
    const next = forRecipe(regions)
    const drawn = !equal(next, start.regions)
    if (styled || drawn || reword) {
      const patch = styled ? layoutPatch(recipe, drawn ? next : saved, style) : drawn ? regionPatch(recipe, next) : {}
      edit.set(
        { ...patch, ...(reword && { prompt }) },
        { ...((styled || drawn) && { creation: recipe.creation }), ...(reword && { prompt: start.recipe.prompt }) },
      )
    }
    close()
  }

  // The portal keeps wheel events off the canvas DOM. React events still bubble up the card tree.
  return (
    <dialog
      ref={dialog}
      className="layout-editor"
      aria-label="画面布局"
      aria-modal="true"
      onCancel={(e) => {
        e.preventDefault()
        if (choice.sampling) sample()
        else if (picking) setPicking(false)
        else close()
      }}
      onKeyDown={stop}
      onPointerDown={stop}
      onPointerMove={stop}
      onPointerUp={stop}
      onPointerCancel={stop}
      onClick={stop}
      onDoubleClick={stop}
      onMouseUp={stop}
      onDragStart={stop}
      onDragEnter={stop}
      onDragLeave={stop}
      onDragOver={stop}
      onDrop={(e) => {
        e.stopPropagation()
        if (e.dataTransfer.files.length) e.preventDefault()
      }}
    >
      <header>
        <strong>画面布局</strong>
        <span className="ui-digits">
          {width} × {height}
        </span>
        <div className="layout-actions">
          {(conflict || issue) && <span role="alert">{conflict ? '卡片已更新，请取消后重新打开布局' : issue}</span>}
          <button type="button" className="btn" onClick={close}>
            取消
          </button>
          <button type="button" className="btn primary" disabled={conflict} onClick={apply}>
            应用布局
          </button>
        </div>
      </header>
      <LayoutBoard
        store={store}
        asset={asset}
        pick={(id) => {
          if (id !== asset) setTraceRatio(undefined)
          setAsset(id)
        }}
        loaded={setTraceRatio}
        picking={picking}
        showPicker={(show) => {
          if (choice.sampling) choose({ index: selected, tool: choice.tool })
          setPicking(show)
        }}
        onColor={(scope, color) => {
          const colors = colorsOf(scope) ?? []
          if (colors.length >= limitOf(scope)) return `${scope}调色板已满`
          if (colors.includes(color)) return `${color} 已在${scope}调色板中`
          changePalette(scope, [...colors, color])
        }}
        width={width}
        height={height}
        regions={regions}
        choice={choice}
        choose={choose}
        update={update}
        remove={remove}
        add={(region, focus) => {
          setPlan({ prompt, regions: [...regions, region] })
          choose({ index: regions.length, focus })
        }}
      />
      <aside>
        <section>
          <label>
            整体描述
            <textarea
              rows={3}
              spellCheck={false}
              readOnly={start.linked}
              placeholder={start.linked ? '请在连接的文本卡片上填写' : '描述场景、氛围和画风，也可以先画框'}
              value={prompt}
              onChange={(e) => setPlan({ regions, prompt: e.target.value })}
            />
          </label>
          {from && <small>{start.linked ? '整体描述来自外接文本，仍可调整布局。' : '生成时还会拼接已连接的提示词片段。'}</small>}
          <LayoutAssistant
            key={asset ?? ''}
            store={store}
            width={width}
            height={height}
            prompt={prompt}
            asset={traceRatio ? asset : undefined}
            onPlan={(next, fromPicture) => {
              setBefore(plan)
              replace(fromPicture && traceRatio ? onTrace(next, traceRatio / (width / height)) : next)
            }}
          />
          {before && (
            <button
              type="button"
              className="btn small"
              onClick={() => {
                replace(before)
                setBefore(undefined)
              }}
            >
              <Undo /> 撤销替换
            </button>
          )}
          {palette('全图')}
          {tool.style && <StyleDetails style={style} change={setStyle} />}
        </section>
        {current && (
          <section key={selected} data-kind={current.label}>
            <div className="layout-heading">
              <strong>区域 {selected + 1}</strong>
              {current.hidden && <small>已隐藏</small>}
              <select
                aria-label="区域类型"
                value={current.label}
                onChange={(e) => update(selected, { ...current, label: e.target.value as Label })}
              >
                {labels.map((label) => (
                  <option key={label} value={label}>
                    {names[label]}
                  </option>
                ))}
              </select>
            </div>
            {current.label === 'text' && (
              <label>
                框内文字
                <textarea
                  ref={text}
                  rows={2}
                  spellCheck={false}
                  aria-invalid={checked && !current.hidden && !current.text?.trim()}
                  placeholder="按原样书写，回车换行"
                  value={current.text ?? ''}
                  onChange={(e) => update(selected, { ...current, text: e.target.value })}
                />
              </label>
            )}
            <label>
              区域描述
              <textarea
                ref={caption}
                rows={3}
                spellCheck={false}
                aria-invalid={checked && !current.hidden && !current.caption.trim()}
                placeholder={
                  current.label === 'text'
                    ? '字体、颜色和排版'
                    : current.label === 'character'
                      ? '外貌、姿势和表情'
                      : '物体的外形、材质和颜色'
                }
                value={current.caption}
                onChange={(e) => update(selected, { ...current, caption: e.target.value })}
              />
            </label>
            {palette('区域')}
          </section>
        )}
        {regions.length > 0 && (
          <section className="layout-list">
            <div className="layout-heading">
              全部区域 <small>{visible(regions)} 个参与生成</small>
            </div>
            {regions.map((r, i) => (
              <div key={i} data-kind={r.label} className={r.hidden ? 'hidden-region' : undefined}>
                <button
                  type="button"
                  aria-label={`选择区域 ${i + 1}`}
                  aria-pressed={selected === i}
                  onClick={() => choose({ index: i, focus: true })}
                >
                  <b>
                    {i + 1} · {names[r.label]}
                  </b>
                  <span>{(r.label === 'text' ? r.text : r.caption)?.trim()}</span>
                  {r.label === 'text' && !r.text?.trim() ? <small>待填文字</small> : !r.caption.trim() && <small>待填描述</small>}
                </button>
                <button
                  type="button"
                  aria-label={`${r.hidden ? '显示' : '隐藏'}区域 ${i + 1}`}
                  onClick={() => update(i, { ...r, hidden: !r.hidden })}
                >
                  {r.hidden ? <Off /> : <Eye />}
                </button>
                <button type="button" aria-label={`删除区域 ${i + 1}`} onClick={() => remove(i)}>
                  <Trash />
                </button>
              </div>
            ))}
          </section>
        )}
      </aside>
    </dialog>
  )
}

/** Only local project assets; choosing one here never imports, wires or edits a picture. */
function TracePicker({ store, pick }: { store: Store; pick(id: string): void }) {
  const nodes = useStore(store, (s) => s.doc.nodes)
  const images = useMemo(() => {
    const choices = new Map<string, string>()
    for (const node of Object.values(nodes)) {
      const picture = readImage(node)
      if (!picture) continue
      const name = cardTitle({ nodes }, picture)
      const shown = shownResult(picture)
      if (shown && kindOf(shown) === 'image') choices.set(shown.asset, name)
      picture.results.forEach((r, i) => {
        if (kindOf(r) === 'image' && !choices.has(r.asset)) choices.set(r.asset, `${name} · ${i + 1}`)
      })
    }
    for (const { source } of readFilm(nodes).film.materials)
      if (source.kind === 'image' && !choices.has(source.asset)) choices.set(source.asset, source.name)
    return [...choices]
  }, [nodes])
  return (
    <div className="layout-assets" role="group" aria-label="项目图片">
      <small>{images.length ? '选择项目图片作底板，不会连接到生成卡片。' : '项目中还没有图片，先在画布上导入或生成一张。'}</small>
      {images.map(([id, name]) => (
        <button type="button" key={id} onClick={() => pick(id)}>
          <img src={thumbUrl(id)} loading="lazy" alt="" draggable={false} />
          <span>{name}</span>
        </button>
      ))}
    </div>
  )
}

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(n, max))
const percent = (n: number) => `${n * 100}%`
function reshape([l, t, r, b]: Box, dx: number, dy: number, corner: string | undefined, w: number, h: number): Box {
  if (!corner) {
    const x = clamp(dx, -l, 1 - r)
    const y = clamp(dy, -t, 1 - b)
    return [l + x, t + y, r + x, b + y]
  }
  const minW = Math.min(1 / w, r - l)
  const minH = Math.min(1 / h, b - t)
  return [
    corner.endsWith('w') ? clamp(l + dx, 0, r - minW) : l,
    corner.startsWith('n') ? clamp(t + dy, 0, b - minH) : t,
    corner.endsWith('e') ? clamp(r + dx, l + minW, 1) : r,
    corner.startsWith('s') ? clamp(b + dy, t + minH, 1) : b,
  ]
}

interface Drag {
  pointer: number
  regions: Region[]
  rect: DOMRect
  x: number
  y: number
  index: number
  click: number
  corner?: string
}

interface Board {
  store: Store
  asset: string | undefined
  pick(id?: string): void
  loaded(ratio: number): void
  picking: boolean
  showPicker(show: boolean): void
  onColor(scope: PaletteScope, color: string): string | undefined
  width: number
  height: number
  regions: Region[]
  choice: Selection
  choose(selection: Selection): void
  update(i: number, region: Region): void
  remove(i: number): void
  add(region: Region, focus: boolean): void
}

/** Pointer capture and the moving outline stay here. Only the final box goes into the editor's draft. */
function LayoutBoard({
  store,
  asset,
  pick,
  loaded,
  picking,
  showPicker,
  onColor,
  width,
  height,
  regions,
  choice,
  choose,
  update,
  remove,
  add,
}: Board) {
  const { index: selected, tool, sampling } = choice
  const [opacity, setOpacity] = useState(65)
  const [trace, setTrace] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [preview, setPreview] = useState<{ index: number; box: Box }>()
  const drag = useRef<Drag | null>(null)
  const board = useRef<HTMLDivElement>(null)
  const originalImage = useRef<HTMLImageElement>(null)
  const samplingScope = sampling?.scope
  useLayoutEffect(() => {
    if (samplingScope) board.current?.focus({ preventScroll: true })
  }, [samplingScope])
  const sampleAt = (rect: DOMRect, x: number, y: number) => {
    const source = originalImage.current
    if (!sampling || !source || sampling.phase === 'failed') return
    // The click belongs to this selection only. Changing tools, trace or region discards it with the sampler.
    if (!source.complete) return choose({ ...choice, sampling: { ...sampling, x, y, phase: 'queued' } })
    const result = traceColor(source, rect, x, y)
    const problem = 'problem' in result ? result.problem : onColor(sampling.scope, result.color)
    if (problem) choose({ ...choice, sampling: { ...sampling, x, y, phase: 'ready', problem } })
  }
  const create = (bbox: Box, focus: boolean) => add({ label: tool ?? 'object', caption: '', bbox }, focus)
  const arm = (label?: Label) => {
    showPicker(false)
    choose({ index: selected, tool: label })
    board.current?.focus()
  }
  const press = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button || !e.isPrimary || drag.current) return
    const rect = e.currentTarget.getBoundingClientRect()
    const x = clamp((e.clientX - rect.left) / rect.width, 0, 1)
    const y = clamp((e.clientY - rect.top) / rect.height, 0, 1)
    if (sampling) return sampleAt(rect, x, y)
    const corner = (e.target as HTMLElement).dataset.corner
    // A drag takes the selected box; successive clicks step down the stack, even through identical boxes.
    const hits: number[] = []
    regions.forEach(({ hidden, bbox: [l, t, r, b] }, i) => {
      if (!hidden && x >= l && x <= r && y >= t && y <= b) hits.push(i)
    })
    const at = hits.indexOf(selected)
    const hit = at >= 0 ? selected : hits.at(-1)
    const index = corner ? selected : tool || hit === undefined ? regions.length : hit
    const click = corner ? selected : (hits[at - 1] ?? hits.at(-1) ?? -1)
    e.currentTarget.focus({ preventScroll: true })
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { pointer: e.pointerId, regions, rect, x, y, index, click, corner }
  }
  const cancel = () => {
    drag.current = null
    setPreview(undefined)
  }
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const g = drag.current
    if (!g || e.pointerId !== g.pointer) return
    if (sampling || g.regions !== regions) return cancel()
    const { rect, x, y, index, corner } = g
    const a = clamp((e.clientX - rect.left) / rect.width, 0, 1)
    const b = clamp((e.clientY - rect.top) / rect.height, 0, 1)
    const dx = a - x
    const dy = b - y
    const original = regions[index]
    const moved = original
      ? Math.hypot(dx * rect.width, dy * rect.height) >= 3
      : Math.min(Math.abs(dx) * rect.width, Math.abs(dy) * rect.height) >= 4
    const box: Box = original
      ? reshape(original.bbox, dx, dy, corner, width, height)
      : [Math.min(x, a), Math.min(y, b), Math.max(x, a), Math.max(y, b)]
    if (e.type === 'pointermove') return setPreview(moved ? { index, box } : undefined)
    cancel()
    if (!moved) choose({ index: g.click, tool: g.click === -1 ? tool : undefined })
    else if (original) {
      update(index, { ...original, bbox: box })
      choose({ index })
    } else create(box, e.pointerType !== 'touch')
  }
  const active = preview?.index ?? selected
  const outline = (i: number, r: Region) => {
    const [l, t, right, bottom] = preview?.index === i ? preview.box : r.bbox
    return (
      <div
        key={i}
        className={`layout-region${i === active ? ' active' : ''}`}
        data-kind={r.label}
        style={{ left: percent(l), top: percent(t), width: percent(right - l), height: percent(bottom - t) }}
      >
        <b>
          {i + 1} · {names[r.label]}
        </b>
        <span>{r.label === 'text' ? r.text : r.caption}</span>
        {i === active &&
          !tool &&
          ['nw', 'ne', 'sw', 'se'].map((corner) => <i key={corner} className="layout-handle" data-corner={corner} />)}
      </div>
    )
  }
  return (
    <div className="layout-workspace">
      <div className="layout-tools" role="group" aria-label="画框工具">
        <button type="button" aria-label="选择" aria-pressed={!tool && !sampling} onClick={() => arm()}>
          <Pointer />
        </button>
        {labels.map((label) => {
          const Icon = icons[label]
          return (
            <button type="button" key={label} data-kind={label} aria-pressed={tool === label && !sampling} onClick={() => arm(label)}>
              <Icon /> {names[label]}
            </button>
          )
        })}
        <button type="button" aria-label="描图底板" aria-expanded={picking} onClick={() => showPicker(!picking)}>
          <Picture /> <span>描图底板</span>
        </button>
      </div>
      <div className="layout-surface">
        <div
          ref={board}
          className={`layout-board${sampling ? ' sampling' : tool ? ' drawing' : ''}`}
          role="group"
          aria-label="布局画板"
          aria-busy={sampling && (sampling.phase === 'loading' || sampling.phase === 'queued')}
          aria-description={
            sampling ? '方向键移动取色点，回车取色，Esc 取消' : '回车添加或编辑区域，方向键移动，按住 Shift 缩放，Delete 删除'
          }
          tabIndex={picking ? -1 : 0}
          style={{ width: `min(100cqw, ${(100 * width) / height}cqh)`, aspectRatio: `${width} / ${height}` }}
          onPointerDown={press}
          onPointerMove={move}
          onPointerUp={move}
          onLostPointerCapture={(e) => {
            if (drag.current?.pointer === e.pointerId) cancel()
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.metaKey || e.ctrlKey || e.altKey) return
            if (drag.current) {
              if (e.key === 'Escape') {
                e.preventDefault()
                cancel()
              }
              return
            }
            const dx = Number(e.key === 'ArrowRight') - Number(e.key === 'ArrowLeft')
            const dy = Number(e.key === 'ArrowDown') - Number(e.key === 'ArrowUp')
            if (sampling) {
              if (e.key === 'Enter') {
                e.preventDefault()
                sampleAt(e.currentTarget.getBoundingClientRect(), sampling.x, sampling.y)
              } else if (dx || dy) {
                e.preventDefault()
                const step = e.shiftKey ? 10 : 1
                const x = clamp(sampling.x + (dx * step) / width, 0, 1 - Number.EPSILON)
                const y = clamp(sampling.y + (dy * step) / height, 0, 1 - Number.EPSILON)
                const phase = sampling.phase === 'queued' ? 'loading' : sampling.phase
                if (phase !== 'failed') choose({ ...choice, sampling: { scope: sampling.scope, x, y, phase } })
              }
              return
            }
            const r = regions[selected]
            if (e.key === 'Enter') {
              e.preventDefault()
              if (tool || !r) create([0.25, 0.25, 0.75, 0.75], true)
              else choose({ index: selected, focus: true })
            } else if (r && (e.key === 'Delete' || e.key === 'Backspace')) remove(selected)
            else if (r && !r.hidden && e.key.startsWith('Arrow')) {
              e.preventDefault()
              update(selected, { ...r, bbox: reshape(r.bbox, dx / width, dy / height, e.shiftKey ? 'se' : undefined, width, height) })
            }
          }}
        >
          {asset && (
            <img
              key={asset}
              src={thumbUrl(asset, 1024)}
              alt="描图底板"
              draggable={false}
              style={{ opacity: sampling ? 1 : opacity / 100, visibility: sampling?.phase === 'ready' ? 'hidden' : undefined }}
              onLoad={({ currentTarget }) => {
                loaded(currentTarget.naturalWidth / currentTarget.naturalHeight)
                setTrace('ready')
              }}
              onError={() => setTrace('failed')}
            />
          )}
          {sampling && asset && (
            <img
              key={`${asset}:${sampling.scope}`}
              ref={originalImage}
              src={assetUrl(asset)}
              alt="取色原图"
              draggable={false}
              style={{ visibility: sampling.phase === 'ready' ? 'visible' : 'hidden' }}
              onLoad={({ currentTarget }) => {
                if (currentTarget !== originalImage.current) return
                if (sampling.phase === 'queued') sampleAt(currentTarget.getBoundingClientRect(), sampling.x, sampling.y)
                else choose({ ...choice, sampling: { ...sampling, phase: 'ready' } })
              }}
              onError={({ currentTarget }) => {
                if (currentTarget === originalImage.current) {
                  choose({ ...choice, sampling: { ...sampling, phase: 'failed', problem: '原图未加载，请更换底板或手动输入色值' } })
                }
              }}
            />
          )}
          {sampling ? (
            <span className="layout-sample-point" style={{ left: percent(sampling.x), top: percent(sampling.y) }}>
              <Crosshair />
            </span>
          ) : (
            <>
              {regions.map((r, i) => !r.hidden && outline(i, r))}
              {preview?.index === regions.length && outline(regions.length, { label: tool ?? 'object', caption: '', bbox: preview.box })}
            </>
          )}
        </div>
        {picking && (
          <TracePicker
            store={store}
            pick={(id) => {
              if (id !== asset) setTrace('loading')
              pick(id)
              showPicker(false)
            }}
          />
        )}
      </div>
      <div className="layout-hint">
        {sampling ? (
          <>
            {sampling.problem ? (
              <span role="alert">{sampling.problem}</span>
            ) : (
              <span role="status">
                {sampling.phase === 'loading'
                  ? '正在载入取色原图…'
                  : sampling.phase === 'queued'
                    ? '原图载入后将在所选位置取色…'
                    : `点按底板为${sampling.scope}取色，或用方向键和回车`}
              </span>
            )}
            <button type="button" aria-label="取消取色" onClick={() => choose({ index: selected, tool })}>
              取消取色 <Close size={16} />
            </button>
          </>
        ) : asset ? (
          <>
            {trace === 'failed' ? (
              <span role="alert">底板未加载，请更换图片</span>
            ) : trace === 'loading' ? (
              <span role="status">正在载入底板…</span>
            ) : (
              <label>
                底板不透明度
                <input
                  type="range"
                  aria-label="底板不透明度"
                  min={0}
                  max={100}
                  value={opacity}
                  onChange={(e) => setOpacity(e.target.valueAsNumber)}
                />
                {opacity}%
              </label>
            )}
            <button type="button" aria-label="移除底板" onClick={() => pick()}>
              <Close size={16} />
            </button>
          </>
        ) : tool ? (
          `拖出${names[tool]}框，可叠在其他区域上`
        ) : (
          '拖空白处画框，拖角缩放，重复点选切换重叠区域'
        )}
      </div>
    </div>
  )
}
