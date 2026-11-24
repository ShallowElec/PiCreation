/**
 * The recipe bar under the selected picture: what most runs need, without opening anything. The description is edited
 * in place; model, size, count, seed and what must not appear are chips; the run button is always at the right. A
 * picture not made yet (a draft) gets the same bar under an empty frame. Details that are rarely touched live in the
 * picture's depth layers instead.
 */
import { useState, type ReactNode } from 'react'
import { assetUrl, type BackendInfo, type RunState } from '../../shared/api'
import { currentResult, freshness, inputEdges, isStale, readImage, roleName, type Recipe, type Role } from '../../shared/image'
import * as act from '../actions'
import { MOD, tierName } from '../labels'
import { useStore, type Store } from '../store'
import { Chip, MenuItem, NumberField, Text } from './controls'

const SIZES = [
  { label: '1:1', width: 1024, height: 1024 },
  { label: '4:3', width: 1024, height: 768 },
  { label: '3:4', width: 768, height: 1024 },
  { label: '16:9', width: 1344, height: 768 },
  { label: '9:16', width: 768, height: 1344 },
]

/** Results the bar shows as thumbnails; older ones are still in the picture's stack. */
const SHOWN = 8

interface InputChip {
  key: string
  role: Role
  name: string
  asset: string | null
  remove(): void
}

interface BarProps {
  recipe: Recipe
  backend: BackendInfo
  set(patch: Partial<Recipe>): void
  /** Enter in the description: `prompt` is what is written, already sent with `set`. */
  submit(prompt: string): void
  autoFocus?: boolean
  onEscape?(): void
  head: ReactNode
  inputs: InputChip[]
  results?: ReactNode
  status: { text: string; bad: boolean } | null
  actions: ReactNode
  lastSeed?: number
}

function Bar({ recipe, backend, set, submit, autoFocus, onEscape, head, inputs, results, status, actions, lastSeed }: BarProps) {
  const [negative, setNegative] = useState(false)
  const model = backend.models.find((m) => m.id === recipe.model)
  const size = SIZES.find((s) => s.width === recipe.width && s.height === recipe.height)
  return (
    <div className="bar">
      <div className="bar-head">{head}</div>
      {results}
      {inputs.length > 0 && (
        <div className="bar-inputs">
          {inputs.map((i) => (
            <span key={i.key} className="input-chip">
              {i.asset ? <img src={assetUrl(i.asset)} alt="" /> : <span className="thumb-empty" />}
              {roleName[i.role]} · {i.name}
              <button aria-label={`断开「${i.name}」`} title="断开" onClick={i.remove}>
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      <Text
        className="prompt"
        value={recipe.prompt}
        placeholder="描述这张图，回车生成"
        autoFocus={autoFocus}
        onCommit={(prompt) => set({ prompt })}
        onSubmit={submit}
        onEscape={onEscape}
      />
      {(negative || recipe.negative) && (
        <label className="negative">
          <span>不要出现</span>
          <Text
            value={recipe.negative}
            placeholder="比如：文字、水印"
            autoFocus={negative && !recipe.negative}
            onCommit={(v) => set({ negative: v })}
          />
        </label>
      )}
      <div className="chips">
        <Chip label={`${model?.name ?? recipe.model} · ${tierName(recipe.tier)}`} title="模型和档位">
          {(close) =>
            backend.models.flatMap((m) =>
              m.tiers.map((tier) => (
                <MenuItem
                  key={`${m.id}/${tier}`}
                  picked={m.id === recipe.model && tier === recipe.tier}
                  onPick={() => {
                    set({ model: m.id, tier })
                    close()
                  }}
                >
                  {m.name} · {tierName(tier)}
                </MenuItem>
              )),
            )
          }
        </Chip>
        <Chip label={size ? size.label : `${recipe.width}×${recipe.height}`} title={`尺寸 ${recipe.width}×${recipe.height}`}>
          {(close) =>
            SIZES.map((s) => (
              <MenuItem
                key={s.label}
                picked={s === size}
                onPick={() => {
                  set({ width: s.width, height: s.height })
                  close()
                }}
              >
                {s.label}
                <span className="quiet-inline">
                  {s.width}×{s.height}
                </span>
              </MenuItem>
            ))
          }
        </Chip>
        <Chip label={`${recipe.count} 张`} title="每次生成几张">
          {(close) =>
            [1, 2, 3, 4].map((n) => (
              <MenuItem
                key={n}
                picked={n === recipe.count}
                onPick={() => {
                  set({ count: n })
                  close()
                }}
              >
                {n} 张
              </MenuItem>
            ))
          }
        </Chip>
        <Chip label={recipe.seed === null ? '随机种子' : `种子 ${recipe.seed}`} title="种子：固定后同样的配方画出同样的图">
          {() => (
            <>
              <MenuItem picked={recipe.seed === null} onPick={() => set({ seed: null })}>
                每次随机
              </MenuItem>
              <MenuItem picked={recipe.seed !== null} onPick={() => recipe.seed === null && set({ seed: lastSeed ?? 0 })}>
                固定
              </MenuItem>
              {recipe.seed !== null && <NumberField value={recipe.seed} min={0} max={2 ** 32 - 1} onCommit={(seed) => set({ seed })} />}
            </>
          )}
        </Chip>
        {!negative && !recipe.negative && (
          <button className="chip quiet" onClick={() => setNegative(true)}>
            + 不要出现
          </button>
        )}
      </div>
      <div className="bar-foot">
        <span className={`bar-status${status?.bad ? ' bad' : ''}`}>{status?.text}</span>
        <div className="bar-actions">{actions}</div>
      </div>
    </div>
  )
}

/** What a run's state and the picture's freshness say, or null when there is nothing to say. */
export function statusOf(run: RunState | undefined, fresh: ReturnType<typeof freshness>): { text: string; bad: boolean } | null {
  if (run?.state === 'running') return { text: `生成中 ${Math.round(run.progress * 100)}%`, bad: false }
  if (run?.state === 'queued') return { text: '排队中', bad: false }
  if (run?.state === 'failed') return { text: `失败：${run.message}`, bad: true }
  if (fresh === 'empty') return { text: '还没生成', bad: false }
  if (fresh === 'stale-recipe') return { text: '过时：描述或参数改了', bad: false }
  if (fresh === 'stale-inputs') return { text: '过时：输入的图变了', bad: false }
  return null
}

/** The run button's word for the picture's state. */
export function runLabel(run: RunState | undefined, fresh: ReturnType<typeof freshness>): string {
  if (run?.state === 'failed') return '重试'
  if (fresh === 'empty') return '生成'
  if (isStale(fresh)) return '重跑'
  return '再来一张'
}

/** The bar of a picture on the canvas. */
export function NodeBar({
  store,
  id,
  onVariant,
  onOpen,
  onDraw,
}: {
  store: Store
  id: string
  onVariant(): void
  onOpen(): void
  onDraw(): void
}) {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const run = useStore(store, (s) => s.runs.get(id))
  const [renaming, setRenaming] = useState(false)
  const p = readImage(doc.nodes[id])
  if (!p) return null
  const result = currentResult(p)
  const fresh = freshness(doc, id)
  const busy = run?.state === 'running' || run?.state === 'queued'
  const go = () => void act.run(store, [id])

  const head = renaming ? (
    <input
      className="rename"
      defaultValue={p.name}
      autoFocus
      onBlur={(e) => {
        setRenaming(false)
        const name = e.currentTarget.value.trim()
        if (name && name !== p.name) void act.rename(id, name)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur()
        if (e.key === 'Escape') {
          e.stopPropagation()
          setRenaming(false)
        }
      }}
    />
  ) : (
    <span className="name" onDoubleClick={() => setRenaming(true)} title="双击改名">
      {p.name}
    </span>
  )

  const results =
    p.results.length > 1 ? (
      <div className="bar-results">
        {p.results
          .map((r, i) => ({ r, i }))
          .slice(-SHOWN)
          .map(({ r, i }) => (
            <button
              key={r.asset + i}
              className={i === p.current ? 'current' : ''}
              onClick={() => void act.setCurrent(id, i)}
              aria-label={`第 ${i + 1} 张`}
              title={r.made ? `第 ${i + 1} 张 · 种子 ${r.made.seed}` : `第 ${i + 1} 张`}
            >
              <img src={assetUrl(r.asset)} alt="" draggable={false} />
            </button>
          ))}
        {p.results.length > SHOWN && <span className="quiet-inline">共 {p.results.length} 张</span>}
      </div>
    ) : null

  if (!p.recipe) {
    return (
      <div className="bar">
        <div className="bar-head">
          {head}
          <span className="quiet-inline">导入 · {result ? `${result.width}×${result.height}` : ''}</span>
        </div>
        <div className="bar-foot">
          <span />
          <div className="bar-actions">
            <button className="pill primary" onClick={onDraw} title="在旁边新建一张图，以它为参考">
              用它画新图
            </button>
          </div>
        </div>
      </div>
    )
  }

  const inputs = inputEdges(doc, id).map(({ edge, role }) => {
    const source = readImage(doc.nodes[edge.from.node])
    const r = source && currentResult(source)
    return { key: edge.id, role, name: source?.name ?? '?', asset: r ? r.asset : null, remove: () => void act.disconnect(edge.id) }
  })

  return (
    <Bar
      recipe={p.recipe}
      backend={backend}
      set={(patch) => void act.setRecipe(store, id, patch)}
      submit={(prompt) => void act.setRecipe(store, id, { prompt }).then(go)}
      head={head}
      inputs={inputs}
      results={results}
      status={statusOf(run, fresh)}
      lastSeed={result?.made?.seed}
      actions={
        <>
          <button className="pill" onClick={onVariant} title={`同样的配方换个种子，放在旁边（${MOD}D）`}>
            变体
          </button>
          <button className="pill" onClick={onOpen} title="打开采样、LoRA、模型和输入的细节层（Enter）">
            细节
          </button>
          {busy ? (
            <button className="pill" onClick={() => void window.picreation.cancel(id)}>
              取消
            </button>
          ) : (
            <button className="pill primary" onClick={go} title={`${MOD}Enter`}>
              {runLabel(run, fresh)}
            </button>
          )}
        </>
      }
    />
  )
}

/** The bar of a picture not made yet. */
export function DraftBar({
  store,
  draft,
  change,
  create,
  cancel,
}: {
  store: Store
  draft: act.Draft
  change(update: (draft: act.Draft) => act.Draft): void
  create(start: boolean): void
  cancel(): void
}) {
  const backend = useStore(store, (s) => s.backend)
  const doc = useStore(store, (s) => s.doc)
  const inputs = draft.inputs.map((input) => {
    const source = readImage(doc.nodes[input.from])
    const r = source && currentResult(source)
    return {
      key: input.from,
      role: input.role,
      name: source?.name ?? '?',
      asset: r ? r.asset : null,
      remove: () => change((d) => ({ ...d, inputs: d.inputs.filter((x) => x.from !== input.from) })),
    }
  })
  return (
    <Bar
      recipe={draft.recipe}
      backend={backend}
      set={(patch) => change((d) => ({ ...d, recipe: { ...d.recipe, ...patch } }))}
      submit={() => create(true)}
      autoFocus
      onEscape={cancel}
      head={<span className="name quiet-name">新图</span>}
      inputs={inputs}
      status={null}
      actions={
        <>
          <button className="pill" onClick={cancel}>
            取消
          </button>
          <button className="pill primary" onClick={() => create(true)} title="Enter">
            生成
          </button>
        </>
      }
    />
  )
}
