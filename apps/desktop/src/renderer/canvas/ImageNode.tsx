/**
 * One picture on the canvas: a stack of its results with the current one on top. A healthy picture shows nothing but
 * itself; one that is waiting, running, failed or out of date says so underneath, with the one action that fixes it.
 * Opened in depth, the same stack comes apart into its sheets: the words, the way it is drawn, and the picture.
 */
import type { NodeRecord } from '@picreation/core'
import { NoiseVeil } from '@picreation/starry'
import { memo, useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { assetUrl, type BackendInfo, type RunState } from '../../shared/api'
import { currentResult, isStale, roleName, type Freshness, type ImageParams, type Role } from '../../shared/image'
import { isEnter } from '../keys'
import { loraName, modelName, tierName } from '../labels'
import type { Rect } from './camera'

export interface NodeActions {
  run(id: string): void
  cancel(id: string): void
  variant(id: string): void
  open(id: string): void
  setCurrent(id: string, index: number): void
  rename(id: string, name: string): void
}

interface Props {
  node: NodeRecord
  p: ImageParams
  rect: Rect
  freshness: Freshness
  run: RunState | undefined
  selected: boolean
  /** The only selected picture: shows its name, its results and its actions. */
  solo: boolean
  open: boolean
  sheet: number | null
  dropTarget: boolean
  inputs: { role: Role; name: string }[]
  backend: BackendInfo
  actions: NodeActions
}

/** Older results that peek out from under the current one. */
const PEEK = 2
/** Results the fan shows; the rest are in the open picture's 画面 sheet. */
const FAN = 8

function status(p: ImageParams, freshness: Freshness, run: RunState | undefined): { text: string; action?: 'run' | 'cancel' } | null {
  if (run?.state === 'running') return { text: `生成中 ${Math.round(run.progress * 100)}%`, action: 'cancel' }
  if (run?.state === 'queued') return { text: '排队中', action: 'cancel' }
  if (run?.state === 'failed') return { text: `失败：${run.message}`, action: 'run' }
  if (!p.recipe) return null
  if (freshness === 'empty') return { text: '还没生成', action: 'run' }
  if (freshness === 'stale-recipe') return { text: '过时：描述或参数改了', action: 'run' }
  if (freshness === 'stale-inputs') return { text: '过时：输入的图变了', action: 'run' }
  return null
}

function ImageNodeView({ node, p, rect, freshness, run, selected, solo, open, sheet, dropTarget, inputs, backend, actions }: Props) {
  const result = currentResult(p)
  const busy = run?.state === 'running' || run?.state === 'queued'
  const imgRef = useRef<HTMLImageElement>(null)
  const veil = useRef<NoiseVeil | null>(null)
  const seen = useRef<{ asset?: string; busy: boolean }>({ asset: result?.asset, busy })
  const [veiled, setVeiled] = useState(busy || !result)
  const [renaming, setRenaming] = useState(false)

  // A veil lives only while it is needed. Reusing one after hiding it left it blank under GPU compositing, so each
  // covering gets a fresh canvas.
  const veilRef = useCallback((canvas: HTMLCanvasElement | null) => {
    veil.current?.destroy()
    veil.current = null
    if (!canvas) return
    veil.current = new NoiseVeil(canvas)
    veil.current.cover()
  }, [])

  // The picture is covered in star-noise while it is made and develops out of it when it arrives.
  useEffect(() => {
    const before = seen.current
    seen.current = { asset: result?.asset, busy }
    if (busy || !result) setVeiled(true)
    else if (before.busy && before.asset !== result.asset && veil.current)
      void veil.current.develop(imgRef.current, 1800).then(() => {
        // A new run may have started while the picture developed; its veil stays.
        if (!seen.current.busy) setVeiled(false)
      })
    else setVeiled(false)
  }, [busy, result])

  const older = p.results.filter((_, i) => i !== p.current).slice(-PEEK)
  const said = status(p, freshness, run)
  const fan = solo && !open && p.results.length > 1
  const thumb = Math.max(36, rect.h * 0.26)
  const style = {
    transform: `translate(${rect.x}px, ${rect.y}px)`,
    width: rect.w,
    height: rect.h,
    '--gap': `${rect.h * 0.85}px`,
    '--fs': `${rect.w * 0.05}px`,
  } as CSSProperties
  const recipe = p.recipe
  const meta = recipe
    ? `${modelName(backend, recipe.model)} · ${tierName(recipe.tier)} · ${recipe.width}×${recipe.height}`
    : `导入 · ${result ? `${result.width}×${result.height}` : ''}`

  return (
    <div
      className={`node${selected ? ' selected' : ''}${open ? ' open' : ''}${dropTarget ? ' drop' : ''}${isStale(freshness) && !busy ? ' stale' : ''}`}
      data-node={node.id}
      style={style}
    >
      {open && recipe && (
        <>
          <div className={`sheet${sheet === 0 ? ' active' : ''}`} data-sheet="0" style={{ '--i': 0 } as CSSProperties}>
            <span className="sheet-label">01 你的话</span>
            <p className="sheet-words">{recipe.prompt}</p>
            {inputs.length > 0 && <p className="sheet-small">{inputs.map((i) => `${roleName[i.role]}：${i.name}`).join(' · ')}</p>}
          </div>
          <div className={`sheet${sheet === 1 ? ' active' : ''}`} data-sheet="1" style={{ '--i': 1 } as CSSProperties}>
            <span className="sheet-label">02 怎么画</span>
            <p className="sheet-words">
              {modelName(backend, recipe.model)} · {tierName(recipe.tier)}
            </p>
            <p className="sheet-small">{recipe.loras.map((l) => `${loraName(backend, l.id)} ${l.strength}`).join(' · ') || '没有 LoRA'}</p>
            <p className="sheet-small">
              {recipe.sampler} · {recipe.steps} 步 · CFG {recipe.cfg}
            </p>
          </div>
        </>
      )}
      <div className={`pile${open && sheet === 2 ? ' active' : ''}`} data-sheet={open ? '2' : undefined}>
        {older.map((r, i) => (
          <img
            key={r.asset + i}
            className="older"
            src={assetUrl(r.asset)}
            alt=""
            draggable={false}
            style={{ transform: `translate(${(older.length - i) * 7}px, ${-(older.length - i) * 7}px) rotate(${i % 2 ? 1.6 : -1.6}deg)` }}
          />
        ))}
        <div className="card">
          {/* Hidden while the veil covers it: with GPU compositing the picture can otherwise draw over the veil. */}
          {result && (
            <img
              ref={imgRef}
              src={assetUrl(result.asset)}
              alt={p.name}
              draggable={false}
              style={busy ? { visibility: 'hidden' } : undefined}
            />
          )}
          {veiled && <canvas ref={veilRef} className="veil" aria-hidden="true" />}
        </div>
        {open && <span className="sheet-label">03 画面</span>}
      </div>
      {!open && <span className="port" data-port={node.id} title="拖到另一张图上，把这张图作为它的输入" />}
      {fan && (
        <div className="fan" style={{ top: rect.h + 12, height: thumb }}>
          {p.results
            .map((r, i) => ({ r, i }))
            .slice(-FAN)
            .map(({ r, i }) => (
              <button
                key={r.asset + i}
                className={i === p.current ? 'current' : ''}
                style={{ width: (thumb * r.width) / r.height }}
                onClick={() => actions.setCurrent(node.id, i)}
                aria-label={`第 ${i + 1} 张`}
              >
                <img src={assetUrl(r.asset)} alt="" draggable={false} />
              </button>
            ))}
        </div>
      )}
      {!open && (solo || said) && (
        <div className="below" style={{ top: rect.h + (fan ? thumb + 24 : 10) }}>
          {solo &&
            (renaming ? (
              <input
                className="rename"
                defaultValue={p.name}
                autoFocus
                onBlur={(e) => {
                  setRenaming(false)
                  const name = e.currentTarget.value.trim()
                  if (name && name !== p.name) actions.rename(node.id, name)
                }}
                onKeyDown={(e) => {
                  if (isEnter(e)) e.currentTarget.blur()
                  if (e.key === 'Escape') setRenaming(false)
                }}
              />
            ) : (
              <span className="name" onDoubleClick={() => setRenaming(true)} title="双击改名">
                {p.name}
              </span>
            ))}
          {solo && <span className="meta">{meta}</span>}
          {said && <span className={`status${run?.state === 'failed' ? ' bad' : ''}`}>{said.text}</span>}
          <div className="acts">
            {said?.action === 'cancel' && <button onClick={() => actions.cancel(node.id)}>取消</button>}
            {said?.action === 'run' && (
              <button className="primary" onClick={() => actions.run(node.id)}>
                {run?.state === 'failed' ? '重试' : freshness === 'empty' ? '生成' : '重跑'}
              </button>
            )}
            {solo && recipe && !said && (
              <button onClick={() => actions.run(node.id)} title="同样的描述和参数，再出一张叠在上面">
                再来一张
              </button>
            )}
            {solo && recipe && <button onClick={() => actions.variant(node.id)}>变体</button>}
            {solo && recipe && <button onClick={() => actions.open(node.id)}>拆开看</button>}
          </div>
        </div>
      )}
    </div>
  )
}

export const ImageNode = memo(ImageNodeView)
