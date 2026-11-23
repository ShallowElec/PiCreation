/**
 * The sheet pulled out of an open picture, flat and readable, to edit. It grows out of the sheet it belongs to, so the
 * user sees where it came from; every change is one undoable command, and the picture goes out of date until rerun.
 */
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { assetUrl } from '../../shared/api'
import { currentResult, freshness, inputEdges, readImage, roleName, type Recipe } from '../../shared/image'
import * as act from '../actions'
import { isEnter } from '../keys'
import { MOD, tierName } from '../labels'
import { useStore, type Store } from '../store'
import type { View } from './view'

const SHEETS = [
  { title: '你的话', what: '描述和输入的图' },
  { title: '怎么画', what: '模型、LoRA 和采样' },
  { title: '画面', what: '尺寸、张数和每次的结果' },
]

const SIZES = [
  { label: '1:1', width: 1024, height: 1024 },
  { label: '4:3', width: 1024, height: 768 },
  { label: '3:4', width: 768, height: 1024 },
  { label: '16:9', width: 1344, height: 768 },
  { label: '9:16', width: 768, height: 1344 },
]

interface Props {
  store: Store
  view: View
  node: string
  sheet: number
  root: RefObject<HTMLDivElement | null>
}

export function Editor({ store, view, node, sheet, root }: Props) {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const run = useStore(store, (s) => s.runs.get(node))
  const panel = useRef<HTMLDivElement>(null)
  const p = readImage(doc.nodes[node])

  // Grows out of its sheet: starts over the sheet's box on screen and settles where it stays.
  useLayoutEffect(() => {
    const el = panel.current
    const from = root.current?.querySelector(`[data-node="${node}"] [data-sheet="${sheet}"]`)?.getBoundingClientRect()
    if (!el || !from || matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const to = el.getBoundingClientRect()
    el.animate(
      [
        {
          transformOrigin: '0 0',
          transform: `translate(${from.x - to.x}px, ${from.y - to.y}px) scale(${from.width / to.width}, ${from.height / to.height})`,
          opacity: 0.2,
        },
        { transformOrigin: '0 0', transform: 'none', opacity: 1 },
      ],
      { duration: 340, easing: 'cubic-bezier(.22,.8,.24,1)' },
    )
  }, [node, sheet, root])

  if (!p?.recipe) return null
  const recipe = p.recipe
  const set = (patch: Partial<Recipe>) => void act.setRecipe(store, node, patch)
  const go = () => void act.run(store, [node])
  const state = freshness(doc, node)
  const busy = run?.state === 'running' || run?.state === 'queued'
  const said =
    run?.state === 'running'
      ? `生成中 ${Math.round(run.progress * 100)}%`
      : run?.state === 'queued'
        ? '排队中'
        : run?.state === 'failed'
          ? `失败：${run.message}`
          : state === 'stale-recipe'
            ? '改过了，还没重跑'
            : state === 'stale-inputs'
              ? '输入的图变了，还没重跑'
              : state === 'empty'
                ? '还没生成'
                : '画面和配方一致'

  return (
    <div
      ref={panel}
      className="editor"
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
          ;(document.activeElement as HTMLElement | null)?.blur()
          go()
        }
      }}
    >
      <div className="tabs" role="tablist">
        {SHEETS.map((s, i) => (
          <button
            key={s.title}
            role="tab"
            aria-selected={i === sheet}
            onClick={() => view.setOpen(view.open && { ...view.open, sheet: i })}
          >
            {String(i + 1).padStart(2, '0')} {s.title}
          </button>
        ))}
      </div>
      <p className="what">{SHEETS[sheet]?.what}</p>

      {sheet === 0 && (
        <>
          <Field label="描述">
            <Text value={recipe.prompt} rows={4} onCommit={(prompt) => set({ prompt })} />
          </Field>
          <Field label="不要出现">
            <Text value={recipe.negative} rows={2} placeholder="可以不写" onCommit={(negative) => set({ negative })} />
          </Field>
          <Field label="输入的图">
            {inputEdges(doc, node).length === 0 && (
              <p className="quiet">没有。把别的图右边的点拖到这张图上，就能把它作为参考、重绘或构图。</p>
            )}
            {inputEdges(doc, node).map(({ edge, role }) => {
              const source = readImage(doc.nodes[edge.from.node])
              const r = source && currentResult(source)
              return (
                <div key={edge.id} className="input-row">
                  {r ? <img src={assetUrl(r.asset)} alt="" /> : <span className="thumb-empty" />}
                  <span>
                    {roleName[role]} · {source?.name ?? '?'}
                  </span>
                  <button onClick={() => void act.disconnect(edge.id)}>断开</button>
                </div>
              )
            })}
          </Field>
          {inputEdges(doc, node).some((i) => i.role === 'init') && (
            <Field label={`重绘强度 ${recipe.strength.toFixed(2)}`}>
              <Slider value={recipe.strength} min={0} max={1} step={0.05} onCommit={(strength) => set({ strength })} />
            </Field>
          )}
        </>
      )}

      {sheet === 1 && (
        <>
          <Field label="模型">
            <select
              value={recipe.model}
              onChange={(e) =>
                set({ model: e.target.value, tier: backend.models.find((m) => m.id === e.target.value)?.tiers[0] ?? recipe.tier })
              }
            >
              {backend.models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="档位">
            <Choice
              value={recipe.tier}
              options={(backend.models.find((m) => m.id === recipe.model)?.tiers ?? []).map((t) => ({ value: t, label: tierName(t) }))}
              onChange={(tier) => set({ tier })}
            />
          </Field>
          <Field label="LoRA">
            {recipe.loras.map((lora, i) => (
              <div key={lora.id} className="lora-row">
                <select
                  value={lora.id}
                  onChange={(e) => set({ loras: recipe.loras.map((l, j) => (j === i ? { ...l, id: e.target.value } : l)) })}
                >
                  {backend.loras
                    .filter((l) => l.id === lora.id || !recipe.loras.some((x) => x.id === l.id))
                    .map((l) => (
                      <option key={l.id} value={l.id}>
                        {l.name}
                      </option>
                    ))}
                </select>
                <Slider
                  value={lora.strength}
                  min={0}
                  max={1.5}
                  step={0.05}
                  onCommit={(strength) => set({ loras: recipe.loras.map((l, j) => (j === i ? { ...l, strength } : l)) })}
                />
                <span className="num">{lora.strength.toFixed(2)}</span>
                <button aria-label="去掉这个 LoRA" onClick={() => set({ loras: recipe.loras.filter((_, j) => j !== i) })}>
                  去掉
                </button>
              </div>
            ))}
            {backend.loras.some((l) => !recipe.loras.some((x) => x.id === l.id)) && (
              <button
                className="add"
                onClick={() => {
                  const next = backend.loras.find((l) => !recipe.loras.some((x) => x.id === l.id))
                  if (next) set({ loras: [...recipe.loras, { id: next.id, strength: 0.8 }] })
                }}
              >
                添加 LoRA
              </button>
            )}
          </Field>
          <Field label="采样器">
            <select value={recipe.sampler} onChange={(e) => set({ sampler: e.target.value })}>
              {backend.samplers.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </Field>
          <Field label={`步数 ${recipe.steps}`}>
            <Slider value={recipe.steps} min={1} max={60} step={1} onCommit={(steps) => set({ steps })} />
          </Field>
          <Field label={`CFG ${recipe.cfg}`}>
            <Slider value={recipe.cfg} min={0} max={12} step={0.5} onCommit={(cfg) => set({ cfg })} />
          </Field>
          <Field label="种子">
            <Choice
              value={recipe.seed === null ? 'random' : 'fixed'}
              options={[
                { value: 'random', label: '每次随机' },
                { value: 'fixed', label: '固定' },
              ]}
              onChange={(v) => set({ seed: v === 'random' ? null : (currentResult(p)?.made?.seed ?? 0) })}
            />
            {recipe.seed !== null && <NumberField value={recipe.seed} min={0} max={2 ** 32 - 1} onCommit={(seed) => set({ seed })} />}
          </Field>
        </>
      )}

      {sheet === 2 && (
        <>
          <Field label="尺寸">
            <Choice
              value={`${recipe.width}x${recipe.height}`}
              options={SIZES.map((s) => ({ value: `${s.width}x${s.height}`, label: `${s.label}  ${s.width}×${s.height}` }))}
              onChange={(v) => {
                const size = SIZES.find((s) => `${s.width}x${s.height}` === v)
                if (size) set({ width: size.width, height: size.height })
              }}
            />
          </Field>
          <Field label="每次张数">
            <Choice
              value={String(recipe.count)}
              options={[1, 2, 3, 4].map((n) => ({ value: String(n), label: String(n) }))}
              onChange={(v) => set({ count: Number(v) })}
            />
          </Field>
          <Field label={`结果 · ${p.results.length} 张`}>
            {p.results.length === 0 && <p className="quiet">还没有。</p>}
            <div className="results">
              {p.results.map((r, i) => (
                <button
                  key={r.asset + i}
                  className={i === p.current ? 'current' : ''}
                  onClick={() => void act.setCurrent(node, i)}
                  title={r.made ? `种子 ${r.made.seed}` : '导入'}
                >
                  <img src={assetUrl(r.asset)} alt={`第 ${i + 1} 张`} />
                </button>
              ))}
            </div>
          </Field>
        </>
      )}

      <div className="foot">
        <span className={run?.state === 'failed' ? 'bad' : ''}>{said}</span>
        {busy ? (
          <button onClick={() => void window.picreation.cancel(node)}>取消</button>
        ) : (
          <button className="primary" onClick={go} title={`${MOD}Enter`}>
            {state === 'fresh' ? '再来一张' : '生成'}
          </button>
        )}
      </div>
    </div>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="field">
      <span className="label">{label}</span>
      {children}
    </div>
  )
}

/**
 * Sends a field's unsent draft when the field goes away: closing the sheet with Escape, a click on the canvas or a
 * switch of tab removes the field before its blur could send it.
 */
function useCommitOnLeave<T>(draft: T, value: T, onCommit: (v: T) => void): void {
  const latest = useRef({ draft, value, onCommit })
  latest.current = { draft, value, onCommit }
  useEffect(
    () => () => {
      const { draft: d, value: v, onCommit: commit } = latest.current
      if (d !== v) commit(d)
    },
    [],
  )
}

/** A text area that sends its value when the user leaves it, not on every key. */
function Text({
  value,
  rows,
  placeholder,
  onCommit,
}: {
  value: string
  rows: number
  placeholder?: string
  onCommit: (v: string) => void
}) {
  const [draft, setDraft] = useState(value)
  useEffect(() => setDraft(value), [value])
  useCommitOnLeave(draft, value, onCommit)
  return (
    <textarea
      rows={rows}
      value={draft}
      placeholder={placeholder}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => draft !== value && onCommit(draft)}
    />
  )
}

/** A slider that sends its value once the user lets go, so one drag is one undo step. */
function Slider({
  value,
  min,
  max,
  step,
  onCommit,
}: {
  value: number
  min: number
  max: number
  step: number
  onCommit: (v: number) => void
}) {
  const [draft, setDraft] = useState(value)
  useEffect(() => setDraft(value), [value])
  const commit = () => draft !== value && onCommit(draft)
  return (
    <input
      type="range"
      min={min}
      max={max}
      step={step}
      value={draft}
      onChange={(e) => setDraft(Number(e.target.value))}
      onPointerUp={commit}
      onKeyUp={commit}
      onBlur={commit}
    />
  )
}

function NumberField({ value, min, max, onCommit }: { value: number; min: number; max: number; onCommit: (v: number) => void }) {
  const [draft, setDraft] = useState(String(value))
  useEffect(() => setDraft(String(value)), [value])
  const n = Math.floor(Number(draft))
  const valid = draft.trim() !== '' && Number.isSafeInteger(n) && n >= min && n <= max
  useCommitOnLeave(valid ? n : value, value, onCommit)
  const commit = () => {
    if (valid && n !== value) onCommit(n)
    else setDraft(String(value))
  }
  return (
    <input
      className="number"
      inputMode="numeric"
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => isEnter(e) && commit()}
    />
  )
}

function Choice({
  value,
  options,
  onChange,
}: {
  value: string
  options: { value: string; label: string }[]
  onChange: (v: string) => void
}) {
  return (
    <div className="choice" role="radiogroup">
      {options.map((o) => (
        <button key={o.value} role="radio" aria-checked={o.value === value} onClick={() => o.value !== value && onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  )
}
