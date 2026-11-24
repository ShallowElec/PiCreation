/**
 * An open picture's details. In 3D they are cards the size of the picture, stacked under it, each saying only what it
 * holds, so the stack reads at a glance. The settings themselves are edited in the panel beside the stack, which shows
 * the layer the camera faces.
 */
import type { CSSProperties, ReactNode } from 'react'
import { assetUrl, type RunState } from '../../shared/api'
import { currentResult, inputEdges, readImage, roleName, type Freshness } from '../../shared/image'
import * as act from '../actions'
import { loraName } from '../labels'
import { useStore, type Store } from '../store'
import { LAYER_WIDTH, layerGap, type Rect } from './camera'
import { Chip, Choice, Field, MenuItem, Slider } from './controls'
import { runLabel, statusOf } from './RecipeBar'

/** The layers from the top of the stack down; the picture itself is the top one. */
export const LAYERS = [
  { name: '画面', what: '每次生成的结果' },
  { name: '采样', what: '采样器 · 调度器 · 步数 · CFG' },
  { name: 'LoRA', what: '叠加的风格和元素' },
  { name: '模型', what: 'VAE · CLIP skip' },
  { name: '输入', what: '参考 · 重绘 · 构图' },
] as const

const number = (i: number) => String(i + 1).padStart(2, '0')
const fixed = (digits: number) => (v: number) => v.toFixed(digits)

/** The detail layers under the open picture, each the picture's size. */
export function LayerCards({ store, id, rect, focused }: { store: Store; id: string; rect: Rect; focused: number }) {
  const doc = useStore(store, (s) => s.doc)
  const p = readImage(doc.nodes[id])
  if (!p?.recipe) return null
  const loras = p.recipe.loras.length
  const inputs = inputEdges(doc, id).length
  // How many there are, where that is what tells one picture from another at a glance.
  const counts: (string | null)[] = [null, null, loras ? `${loras} 个` : '没有', null, inputs ? `${inputs} 张` : '没有']
  const gap = layerGap(rect)
  const scale = rect.w / LAYER_WIDTH
  return (
    <>
      {LAYERS.map(
        (layer, i) =>
          i > 0 && (
            <div
              key={layer.name}
              className={`layer${i === focused ? ' focused' : ''}`}
              data-layer={i}
              style={
                {
                  width: LAYER_WIDTH,
                  height: LAYER_WIDTH * (rect.h / rect.w),
                  transform: `translate3d(${rect.x}px, ${rect.y}px, calc(var(--depth) * ${-i * gap}px)) scale(${scale})`,
                } as CSSProperties
              }
            >
              <span className="layer-number">{number(i)}</span>
              <span className="layer-name">{layer.name}</span>
              <span className="layer-what">{layer.what}</span>
              {counts[i] && <span className="layer-count">{counts[i]}</span>}
            </div>
          ),
      )}
    </>
  )
}

/** The panel beside an open picture: the settings of the layer the camera faces, and the way to the others. */
export function DetailPanel({
  store,
  id,
  layer,
  onLayer,
  run,
  freshness,
}: {
  store: Store
  id: string
  layer: number
  onLayer(i: number): void
  run: RunState | undefined
  freshness: Freshness
}) {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const p = readImage(doc.nodes[id])
  if (!p?.recipe) return null
  const recipe = p.recipe
  const set = (patch: Parameters<typeof act.setRecipe>[2]) => void act.setRecipe(store, id, patch)
  const inputs = inputEdges(doc, id)
  const unused = backend.loras.filter((l) => !recipe.loras.some((x) => x.id === l.id))
  const busy = run?.state === 'running' || run?.state === 'queued'
  const status = statusOf(run, freshness)

  const bodies: ReactNode[] = [
    <>
      {p.results.length === 0 && <p className="quiet">还没有生成过。</p>}
      <div className="results">
        {p.results.map((r, i) => (
          <button
            key={r.asset + i}
            className={i === p.current ? 'current' : ''}
            onClick={() => void act.setCurrent(id, i)}
            title={r.made ? `第 ${i + 1} 张 · 种子 ${r.made.seed}` : `第 ${i + 1} 张`}
          >
            <img src={assetUrl(r.asset)} alt={`第 ${i + 1} 张`} />
          </button>
        ))}
      </div>
    </>,
    <>
      <Field label="采样器">
        <Choice
          value={recipe.sampler}
          options={backend.samplers.map((s) => ({ value: s, label: s }))}
          onChange={(sampler) => set({ sampler })}
        />
      </Field>
      <Field label="调度器">
        <Choice
          value={recipe.scheduler}
          options={backend.schedulers.map((s) => ({ value: s, label: s }))}
          onChange={(scheduler) => set({ scheduler })}
        />
      </Field>
      <Field label="步数">
        <Slider value={recipe.steps} min={1} max={60} step={1} onCommit={(steps) => set({ steps })} />
      </Field>
      <Field label="CFG">
        <Slider value={recipe.cfg} min={0} max={12} step={0.5} format={fixed(1)} onCommit={(cfg) => set({ cfg })} />
      </Field>
    </>,
    <>
      {recipe.loras.length === 0 && <p className="quiet">没有用 LoRA。</p>}
      {recipe.loras.map((lora, i) => (
        <div key={lora.id} className="lora-row">
          <span>{loraName(backend, lora.id)}</span>
          <Slider
            value={lora.strength}
            min={0}
            max={1.5}
            step={0.05}
            format={fixed(2)}
            onCommit={(strength) => set({ loras: recipe.loras.map((l, j) => (j === i ? { ...l, strength } : l)) })}
          />
          <button className="pill small" onClick={() => set({ loras: recipe.loras.filter((_, j) => j !== i) })}>
            去掉
          </button>
        </div>
      ))}
      {unused.length > 0 && (
        <Chip label="+ 添加 LoRA">
          {(close) =>
            unused.map((l) => (
              <MenuItem
                key={l.id}
                picked={false}
                onPick={() => {
                  set({ loras: [...recipe.loras, { id: l.id, strength: 0.8 }] })
                  close()
                }}
              >
                {l.name}
              </MenuItem>
            ))
          }
        </Chip>
      )}
    </>,
    <>
      <Field label="VAE">
        <Choice value={recipe.vae} options={backend.vaes.map((v) => ({ value: v.id, label: v.name }))} onChange={(vae) => set({ vae })} />
      </Field>
      <Field label="CLIP skip">
        <Choice
          value={String(recipe.clipSkip)}
          options={[1, 2, 3, 4].map((n) => ({ value: String(n), label: String(n) }))}
          onChange={(v) => set({ clipSkip: Number(v) })}
        />
      </Field>
    </>,
    <>
      {inputs.length === 0 && <p className="quiet">没有输入。把别的图右边的点拖到这张图上，它就成了参考、重绘或构图。</p>}
      {inputs.map(({ edge, role }) => {
        const source = readImage(doc.nodes[edge.from.node])
        const r = source && currentResult(source)
        return (
          <div key={edge.id} className="input-row">
            {r ? <img src={assetUrl(r.asset)} alt="" /> : <span className="thumb-empty" />}
            <span>
              {roleName[role]} · {source?.name ?? '?'}
            </span>
            <button className="pill small" onClick={() => void act.disconnect(edge.id)}>
              断开
            </button>
          </div>
        )
      })}
      {inputs.some((i) => i.role === 'init') && (
        <Field label="重绘强度">
          <Slider value={recipe.strength} min={0} max={1} step={0.05} format={fixed(2)} onCommit={(strength) => set({ strength })} />
        </Field>
      )}
    </>,
  ]

  return (
    <aside className="panel" aria-label="细节">
      <div className="panel-head">
        <span className="name">{p.name}</span>
        <nav className="panel-tabs" aria-label="层">
          {LAYERS.map((l, i) => (
            <button key={l.name} aria-current={i === layer} onClick={() => onLayer(i)}>
              {l.name}
            </button>
          ))}
        </nav>
      </div>
      <div className="panel-body">{bodies[layer]}</div>
      <div className="panel-foot">
        <span className={`bar-status${status?.bad ? ' bad' : ''}`}>{status?.text ?? '画面和配方一致'}</span>
        {busy ? (
          <button className="pill" onClick={() => void window.picreation.cancel(id)}>
            取消
          </button>
        ) : (
          <button className="pill primary" onClick={() => void act.run(store, [id])}>
            {runLabel(run, freshness)}
          </button>
        )}
      </div>
    </aside>
  )
}
