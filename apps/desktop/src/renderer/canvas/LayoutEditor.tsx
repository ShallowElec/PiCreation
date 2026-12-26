import { equal } from '@picreation/core'
import { thumbUrl } from '@picreation/kernel/shared/api'
import { readFilm } from '@picreation/kernel/shared/film'
import { readImage, shownResult, type Recipe } from '@picreation/kernel/shared/image'
import { kindOf } from '@picreation/kernel/shared/media'
import { regionPatch, regionProblem, regionsOf, type Region } from '@picreation/kernel/shared/regions'
import { readText, replacesOwn, type TextMode } from '@picreation/kernel/shared/text'
import { useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type SyntheticEvent } from 'react'
import { createPortal } from 'react-dom'
import type { RecipeEdit } from '../actions'
import { Area, Close, Eye, Frame, Off, People, Picture, Pointer, Text, Trash, Undo } from '../icons'
import { holdModal } from '../modal'
import { useStore, type Store } from '../store'
import { LayoutAssistant } from './LayoutAssistant'
import './layoutEditor.css'

type Label = Region['label']
type Box = Region['bbox']
type Plan = { regions: Region[]; prompt: string }
type Selection = { index: number; focus?: boolean; tool?: Label }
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
function onTrace(plan: Plan, ratio: number): Plan {
  const w = Math.min(1, ratio)
  const h = Math.min(1, 1 / ratio)
  const x = (1 - w) / 2
  const y = (1 - h) / 2
  return {
    ...plan,
    regions: plan.regions.map(({ bbox: [l, t, r, b], ...rest }) => ({
      ...rest,
      bbox: [x + l * w, y + t * h, x + r * w, y + b * h],
    })),
  }
}

interface CardLayout {
  store: Store
  edit: RecipeEdit
  recipe: Recipe
  words: string
  from: string | undefined
  mode: TextMode | undefined
}

export function LayoutButton(props: CardLayout) {
  const [open, setOpen] = useState(false)
  const saved = useMemo(() => regionsOf(props.recipe), [props.recipe])
  const count = visible(saved)
  return (
    <>
      <button
        type="button"
        className="layout-trigger"
        aria-haspopup="dialog"
        aria-label={`布局 ${count}`}
        data-tip="画框安排物体、人物和文字"
        onClick={() => setOpen(true)}
      >
        <Frame /> 布局 <span>{count}</span>
      </button>
      {open && createPortal(<LayoutEditor {...props} saved={saved} close={() => setOpen(false)} />, document.body)}
    </>
  )
}

function LayoutEditor({ store, edit, recipe, words, from, mode, saved, close }: CardLayout & { saved: Region[]; close(): void }) {
  const incoming = useStore(store, (s) => (from ? readText(s.doc.nodes[from])?.text : undefined))
  const linked = from !== undefined && replacesOwn(incoming ?? '', mode)
  const [start] = useState(() => ({ recipe, prompt: linked ? (incoming ?? '') : words, linked, regions: saved }))
  const [plan, setPlan] = useState<Plan>(start)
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
    setPlan({ prompt, regions: regions.toSpliced(index, 1) })
    choose({ index: index < selected ? selected - 1 : Math.min(selected, regions.length - 2) })
  }
  const replace = (next: Plan) => {
    setPicking(false)
    setPlan(start.linked ? { ...next, prompt: start.prompt } : next)
    choose({ index: 0 })
    setChecked(false)
  }
  const reword = !start.linked && prompt !== start.prompt
  // A different plugin's settings may have changed in the meantime. Patch the live recipe, not the opening snapshot.
  const conflict =
    recipe.model !== start.recipe.model ||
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
    if (drawn || reword) {
      edit.set(
        { ...(drawn && regionPatch(recipe, next)), ...(reword && { prompt }) },
        { ...(drawn && { plugins: recipe.plugins }), ...(reword && { prompt: start.recipe.prompt }) },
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
        if (picking) setPicking(false)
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
        showPicker={setPicking}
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
          {from && <small>{start.linked ? '整体描述来自外接文本，只应用区域。' : '生成时还会拼接已连接的提示词片段。'}</small>}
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
      const shown = shownResult(picture)
      if (shown && kindOf(shown) === 'image') choices.set(shown.asset, picture.name)
      picture.results.forEach((r, i) => {
        if (kindOf(r) === 'image' && !choices.has(r.asset)) choices.set(r.asset, `${picture.name} · ${i + 1}`)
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
  width,
  height,
  regions,
  choice,
  choose,
  update,
  remove,
  add,
}: Board) {
  const { index: selected, tool } = choice
  const [opacity, setOpacity] = useState(65)
  const [trace, setTrace] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [preview, setPreview] = useState<{ index: number; box: Box }>()
  const drag = useRef<Drag | null>(null)
  const board = useRef<HTMLDivElement>(null)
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
    if (g.regions !== regions) return cancel()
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
        <button type="button" aria-label="选择" aria-pressed={!tool} onClick={() => arm()}>
          <Pointer />
        </button>
        {labels.map((label) => {
          const Icon = icons[label]
          return (
            <button type="button" key={label} data-kind={label} aria-pressed={tool === label} onClick={() => arm(label)}>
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
          className={`layout-board${tool ? ' drawing' : ''}`}
          role="group"
          aria-label="布局画板"
          aria-description="回车添加或编辑区域，方向键移动，按住 Shift 缩放，Delete 删除"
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
            const r = regions[selected]
            if (e.key === 'Enter') {
              e.preventDefault()
              if (tool || !r) create([0.25, 0.25, 0.75, 0.75], true)
              else choose({ index: selected, focus: true })
            } else if (r && (e.key === 'Delete' || e.key === 'Backspace')) remove(selected)
            else if (r && !r.hidden && e.key.startsWith('Arrow')) {
              e.preventDefault()
              const dx = Number(e.key === 'ArrowRight') - Number(e.key === 'ArrowLeft')
              const dy = Number(e.key === 'ArrowDown') - Number(e.key === 'ArrowUp')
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
              style={{ opacity: opacity / 100 }}
              onLoad={({ currentTarget }) => {
                loaded(currentTarget.naturalWidth / currentTarget.naturalHeight)
                setTrace('ready')
              }}
              onError={() => setTrace('failed')}
            />
          )}
          {regions.map((r, i) => !r.hidden && outline(i, r))}
          {preview?.index === regions.length && outline(regions.length, { label: tool ?? 'object', caption: '', bbox: preview.box })}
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
        {asset ? (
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
