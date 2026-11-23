/**
 * An open picture's detail layers: the settings that are rarely touched, each group on a layer of its own under the
 * picture, far enough apart to read. The camera faces one layer at a time; that layer's controls work in place, the
 * others are dimmed and a click on one slides the camera there.
 */
import type { CSSProperties, ReactNode } from 'react'
import { assetUrl } from '../../shared/api'
import { currentResult, inputEdges, readImage, roleName } from '../../shared/image'
import * as act from '../actions'
import { loraName } from '../labels'
import { useStore, type Store } from '../store'
import { LAYER_WIDTH, layerGap, type Rect } from './camera'
import { Chip, Choice, Field, MenuItem, Slider } from './controls'

/** The layers from the top of the stack down; the picture itself is the top one. */
export const LAYERS = ['画面', '采样', 'LoRA', '模型', '输入'] as const

const fixed = (digits: number) => (v: number) => v.toFixed(digits)

export function Layers({ store, id, rect, focused }: { store: Store; id: string; rect: Rect; focused: number }) {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const p = readImage(doc.nodes[id])
  if (!p?.recipe) return null
  const recipe = p.recipe
  const set = (patch: Parameters<typeof act.setRecipe>[2]) => void act.setRecipe(store, id, patch)
  const inputs = inputEdges(doc, id)
  const unused = backend.loras.filter((l) => !recipe.loras.some((x) => x.id === l.id))

  const bodies: ReactNode[] = [
    null,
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

  const gap = layerGap(rect)
  const scale = rect.w / LAYER_WIDTH
  const cx = rect.x + rect.w / 2
  const cy = rect.y + rect.h / 2
  return (
    <>
      {bodies.map(
        (body, i) =>
          i > 0 && (
            <div
              key={i}
              className={`layer${i === focused ? ' focused' : ''}`}
              data-layer={i}
              style={
                {
                  width: LAYER_WIDTH,
                  transform: `translate3d(${cx}px, ${cy}px, calc(var(--depth) * ${-i * gap}px)) scale(${scale}) translate(-50%, -50%)`,
                } as CSSProperties
              }
            >
              <span className="layer-label">
                {String(i + 1).padStart(2, '0')} {LAYERS[i]}
              </span>
              <div className="layer-body">{body}</div>
            </div>
          ),
      )}
    </>
  )
}
