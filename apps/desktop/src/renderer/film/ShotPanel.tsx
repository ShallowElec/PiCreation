import { assetUrl } from '@picreation/kernel/shared/api'
import { onColab } from '@picreation/kernel/shared/calls/colab'
import { activeEpisode, replaceEpisode, type OpenFilm, type Take } from '@picreation/kernel/shared/film'
import {
  connectBlocker,
  freshness,
  inputEdges,
  inputIssue,
  inputSlot,
  isStale,
  kindOf,
  money,
  modelInputs,
  placeOf,
  replacedLine,
  roleName,
  shownResult,
  sumCosts,
  type Role,
} from '@picreation/kernel/shared/image'
import type { StoryDraft, StoryShot } from '@picreation/kernel/shared/story'
import { useMemo, useState } from 'react'
import * as imageActions from '../actions/image'
import * as commands from '../actions/commands'
import { declared, runsFree } from '../canvas/RecipeBar'
import { useProjectSpent, useStore, type Store } from '../store'
import { continuityItems } from '../storyboard/continuity'
import { selectedTake, selectedTakeImpact, shotMedia, shotSettings, type ShotCandidate, type ShotNode } from './shotMedia'
import './shotPanel.css'

export interface ShotPanelProps {
  store: Store
  film: OpenFilm
  story: StoryDraft
  shotId?: string
  readOnly: boolean
  onChange(film: OpenFilm): Promise<boolean>
  onClose(): void
  onCanvas(id: string): void
  onReferences(shotId: string): void
}

const newId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`

function Preview({ candidate, label }: { candidate?: Pick<ShotCandidate, 'source'> | Take; label: string }) {
  if (!candidate) return <div className="shot-preview empty">暂无画面</div>
  const { source } = candidate
  const src = assetUrl(source.asset)
  if (source.kind === 'audio') return <audio className="shot-preview audio" controls preload="metadata" src={src} aria-label={label} />
  if (source.kind === 'video')
    return (
      <video
        className="shot-preview"
        controls
        preload="metadata"
        src={assetUrl(source.asset)}
        poster={source.poster && assetUrl(source.poster)}
        aria-label={label}
      />
    )
  return <img className="shot-preview" src={src} alt={label} />
}

/** A canvas wire follows the picture shown on its card, which can differ from the take pinned to the cut. */
function ReusePicture({
  store,
  film,
  source,
  targets,
  number,
  readOnly,
  onCanvas,
}: Pick<ShotPanelProps, 'store' | 'readOnly' | 'onCanvas'> & {
  film: OpenFilm
  source: ShotNode
  targets: ShotNode[]
  number: string
}) {
  const [targetId, setTargetId] = useState('')
  const [replace, setReplace] = useState<{ role: Role; edge: string } | null>(null)
  const picture = shownResult(source.image)
  if (!picture || kindOf(picture) !== 'image' || !targets.length) return null
  const { doc, backend } = store.state
  const target = targets.length === 1 ? targets[0] : targets.find((item) => item.id === targetId)
  const recipe = target?.image.recipe
  const name = `镜头 ${number}`
  const targetLabel = recipe ? `${name}（${recipe.output === 'video' ? '视频' : '图片'}）` : name
  const linked = target && inputEdges(doc, target.id).find(({ edge }) => edge.from.node === source.id)
  const spec = recipe && modelInputs(backend, recipe.model, recipe.output)
  const inputs = spec?.images ?? []
  const roles = target && recipe ? inputs.filter(({ role }) => !connectBlocker(doc, source.id, target.id, role, backend)) : []
  const blocked =
    target && recipe ? inputs.map((input) => [input, connectBlocker(doc, source.id, target.id, input.role, backend)] as const) : []
  const currentInputs = target ? inputEdges(doc, target.id).map(({ role }) => role) : []
  // A source wire follows the canvas card's current result. The take remains a separately chosen cut version.
  const selected = source.image.shotId ? selectedTake(film, source.image.shotId) : undefined
  const differsFromTake = selected && selected.source.asset !== picture.asset
  const issue = target && recipe ? inputIssue(backend, recipe.model, recipe.output, currentInputs) : null
  const slot = linked && recipe && spec ? inputSlot(backend, recipe.model, spec, linked.role) : undefined
  const linkedIssue = linked && (!slot ? '当前模型不支持' : issue?.startsWith('最多添加') ? issue : null)
  const linkedLabel = linked && (slot?.name ?? roleName[linked.role])
  const confirm =
    replace && target && roles.some(({ role }) => role === replace.role) && replacedLine(doc, target.id, replace.role)?.id === replace.edge
  const connect = (role: Role) => {
    if (!target || readOnly) return
    const edge = replacedLine(doc, target.id, role)
    if (edge && !(confirm && replace.role === role)) return setReplace({ role, edge: edge.id })
    setReplace(null)
    void commands.connect(store, source.id, target.id, role)
  }
  return (
    <div className="shot-reuse" role="group" aria-label={`画布图用于${name}`}>
      <button type="button" className="shot-thumb" onClick={() => onCanvas(source.id)} aria-label={`查看画布图 ${source.image.name}`}>
        <img src={assetUrl(picture.asset)} alt="画布图" />
      </button>
      <div className="shot-reuse-source">
        <small>
          {differsFromTake ? '画布图（与已选版本不同）' : '画布图'} → {targetLabel}
        </small>
        {differsFromTake && (
          <button type="button" className="link" onClick={() => onCanvas(source.id)}>
            查看画布图
          </button>
        )}
      </div>
      {targets.length > 1 && (
        <select
          aria-label={`选择${name} 的图卡`}
          value={target?.id ?? ''}
          onChange={(event) => {
            setTargetId(event.target.value)
            setReplace(null)
          }}
        >
          <option value="" disabled>
            选择图卡
          </option>
          {targets.map((item, index) => (
            <option key={item.id} value={item.id}>
              {index + 1} · {item.image.name}
            </option>
          ))}
        </select>
      )}
      {target &&
        (linked ? (
          linkedIssue ? (
            <div className="shot-input-issue" role="status">
              <span>
                已连接 · {linkedLabel} · {linkedIssue}
              </span>
              <button type="button" className="link" onClick={() => onCanvas(target.id)}>
                换模型
              </button>
            </div>
          ) : (
            <small>已连接 · {linkedLabel}</small>
          )
        ) : !recipe?.model ? (
          <button type="button" className="link" aria-label={`为${name} 选择模型`} onClick={() => onCanvas(target.id)}>
            选择模型
          </button>
        ) : !roles.length ? (
          <div className="shot-input-issue" role="status">
            <span>
              {inputs.length ? (blocked.find(([, reason]) => reason)?.[1] ?? '这张图不能接到下一镜') : '下一镜模型不支持图片输入'}
            </span>
            <button type="button" className="link" onClick={() => onCanvas(target.id)}>
              换模型
            </button>
          </div>
        ) : confirm ? (
          <div className="shot-replace" role="alert">
            <span>
              替换{name} 的{roleName[replace.role]}？
            </span>
            <button type="button" className="link" disabled={readOnly} onClick={() => connect(replace.role)}>
              确认替换
            </button>
            <button type="button" className="link" onClick={() => setReplace(null)}>
              取消
            </button>
          </div>
        ) : (
          roles.map(({ role, name: roleLabel }) => (
            <button
              type="button"
              key={role}
              className="link"
              disabled={readOnly}
              aria-label={`用作${name} 的${roleLabel}`}
              onClick={() => connect(role)}
            >
              {roleLabel}
            </button>
          ))
        ))}
    </div>
  )
}

function quote({ backend, doc }: Pick<Store['state'], 'backend' | 'doc'>, node: ShotNode) {
  const recipe = node.image.recipe
  if (!recipe) return { label: '不可生成', costs: [], unknown: false, place: null }
  const at = placeOf(backend, recipe.model)
  const engine = backend.backends.find((item) => item.id === at)
  const place = !engine ? null : engine.cloud ? '云端' : engine.machine ? '远程' : '本机'
  const costs = declared(backend, doc, recipe)?.costs ?? []
  const unknown = !costs.length && !runsFree(backend, [recipe.model])
  const label = [place, costs.length ? costs.map(money).join(' + ') : unknown ? '价格未知' : ''].filter(Boolean).join(' · ')
  return { label, costs, unknown, place }
}

function batchPrice(quotes: ReturnType<typeof quote>[]) {
  const places = ['本机', '远程', '云端'].flatMap((place) => {
    const count = quotes.filter((q) => q.place === place).length
    return count ? [place + ' ' + count] : []
  })
  const costs = sumCosts(quotes.flatMap((q) => q.costs))
    .map(money)
    .join(' + ')
  const unknown = quotes.filter((q) => q.unknown).length
  return [...places, costs && '预计 ' + costs, unknown && '价格未知 ' + unknown].filter(Boolean).join(' · ')
}

/** A pinned take is an immutable asset hash in Film, never a mutation of a prior cut. */
export function ShotPanel({ store, film, story, shotId, readOnly, onChange, onClose, onCanvas, onReferences }: ShotPanelProps) {
  const [compare, setCompare] = useState<string | null>(null)
  const [confirmRetry, setConfirmRetry] = useState<string | null>(null)
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set())
  const [confirmBatch, setConfirmBatch] = useState<string | null>(null)
  const [selectionNote, setSelectionNote] = useState<string | null>(null)
  const [selectionChange, setSelectionChange] = useState<{ shot: StoryShot; candidate: ShotCandidate } | null>(null)
  const [continuityShotId, setContinuityShotId] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const episode = activeEpisode(film)
  const shots = shotId ? story.shots.filter((shot) => shot.id === shotId) : story.shots
  const shortShot = (shot: StoryShot) => shot.number.trim() || String(story.shots.indexOf(shot) + 1)
  const doc = useStore(store, (s) => s.doc)
  const runs = useStore(store, (s) => s.runs)
  const spent = useProjectSpent(store)
  const backend = useStore(store, (s) => s.backend)
  const media = useMemo(() => shotMedia(doc), [doc])
  const review = shots.flatMap((shot) => {
    const revised = shotSettings(film, shot).some((setting) => setting.stale)
    const selected = selectedTake(film, shot.id)
    return (media.get(shot.id)?.nodes ?? []).map((node) => {
      const selectedHere = selected && shownResult(node.image)?.asset === selected.source.asset
      const stale = isStale(freshness(doc, node.id))
      const run = runs.get(node.id)
      const busy = run?.state === 'queued' || run?.state === 'running'
      const failed = !!node.image.recipe?.model && run?.state === 'failed' && run.kind === 'generate'
      // Running the card again would be no retry of a task on Google Colab (`onColab`).
      const retryable = failed && !onColab(run)
      return { shot, node, revised, stale, selectedHere, run, busy, failed, retryable, price: quote({ backend, doc }, node) }
    })
  })
  const failures = review.filter((item) => item.failed)
  const retryItems = review.filter((item) => item.retryable && (confirmRetry === 'all' || item.shot.id === confirmRetry))
  const retryNodes = retryItems.map((item) => item.node.id)
  const retryPrice = batchPrice(retryItems.map((item) => item.price))
  const eligible = review.filter((item) => !item.busy && item.node.image.recipe?.model)
  const outdated = eligible.filter((item) => item.stale)
  const selectedReview = eligible.filter((item) => checked.has(item.node.id))
  const batchEstimate = batchPrice(selectedReview.map((item) => item.price))
  const shotCount = new Set(selectedReview.map((item) => item.shot.id)).size
  const selection = JSON.stringify([batchEstimate, selectedReview.map((item) => [item.node.id, item.node.image.recipe])])
  const pastSpent = spent.length ? spent.map(money).join(' + ') : '无记录'
  const saveSelection = async (shot: StoryShot, candidate: ShotCandidate) => {
    if (readOnly || saving) return
    const savedShot = episode.shots.find((item) => item.id === shot.id) ?? { id: shot.id, references: [] }
    const existing = episode.takes.find((take) => take.shotId === shot.id && take.source.asset === candidate.source.asset)
    const take: Take = existing ?? {
      id: newId('take'),
      shotId: shot.id,
      source: candidate.source,
      created: candidate.created || Date.now(),
      references: savedShot.references,
      notes: '',
      by: '本机',
    }
    const next = replaceEpisode(film, {
      ...episode,
      takes: existing ? episode.takes : [...episode.takes, take],
      shots: episode.shots.some((item) => item.id === shot.id)
        ? episode.shots.map((item) => (item.id === shot.id ? { ...item, selected: take.id } : item))
        : [...episode.shots, { ...savedShot, selected: take.id }],
    })
    setSaving(true)
    try {
      if (await onChange(next)) {
        setCompare(null)
        setSelectionNote(`已选用「${candidate.source.name}」 剪辑不变`)
        setSelectionChange(null)
      }
    } finally {
      setSaving(false)
    }
  }
  const select = (shot: StoryShot, candidate: ShotCandidate) => {
    if (readOnly || saving || selectionChange) return
    const chosen = selectedTake(film, shot.id)
    if (chosen && chosen.source.asset !== candidate.source.asset) {
      setSelectionChange({ shot, candidate })
      return
    }
    void saveSelection(shot, candidate)
  }
  const retry = async () => {
    setConfirmRetry(null)
    if (readOnly || !retryNodes.length) return
    await imageActions.run(store, retryNodes)
  }
  const runReviewed = async () => {
    setConfirmBatch(null)
    if (readOnly || !selectedReview.length || confirmBatch !== selection) return
    setChecked(new Set())
    await imageActions.run(
      store,
      selectedReview.map((item) => item.node.id),
    )
  }
  return (
    <aside className="shot-panel" aria-label="镜头版本">
      <header className="shot-panel-head">
        <div>
          <strong>{shotId ? '镜头版本' : '选片'}</strong>
          <small>{shots.length} 镜</small>
        </div>
        <button type="button" aria-label="关闭镜头版本" onClick={onClose}>
          ×
        </button>
      </header>
      {!shotId && failures.length > 0 && (
        <section className="shot-batch" aria-label="失败生成">
          <span>{failures.length} 个失败</span>
          {failures.some((item) => item.retryable) && (
            <button type="button" disabled={readOnly} onClick={() => setConfirmRetry('all')}>
              重试失败
            </button>
          )}
        </section>
      )}
      {confirmRetry && retryNodes.length > 0 && (
        <section className="shot-confirm" role="alert">
          <span>
            重试 {retryNodes.length} 个失败任务？{retryPrice}
          </span>
          <button type="button" onClick={() => void retry()}>
            确认
          </button>
          <button type="button" onClick={() => setConfirmRetry(null)}>
            取消
          </button>
        </section>
      )}
      {!shotId && review.length > 0 && (
        <section className="shot-review" aria-label="生成复核">
          <header>
            <b>生成复核</b>
            {outdated.length > 0 && (
              <button
                type="button"
                className="link"
                disabled={readOnly}
                onClick={() => {
                  setChecked(new Set(outdated.map((item) => item.node.id)))
                  setConfirmBatch(null)
                }}
              >
                选择过期
              </button>
            )}
          </header>
          {review.map(({ shot, node, stale, selectedHere, revised, run, busy, failed, price }) => {
            const reason = failed
              ? '失败'
              : run?.state === 'queued'
                ? run.paused
                  ? '已暂停'
                  : '排队中'
                : run?.state === 'running'
                  ? `生成中 ${Math.round(run.progress * 100)}%`
                  : !node.image.results.length
                    ? '待生成'
                    : stale
                      ? '已过期'
                      : revised
                        ? '设定已更新'
                        : selectedHere
                          ? '已选版本'
                          : '已完成'
            return (
              <div key={node.id} className="shot-review-row">
                <label>
                  <input
                    aria-label={`选择 ${shortShot(shot)}`}
                    type="checkbox"
                    checked={checked.has(node.id)}
                    disabled={readOnly || busy || !node.image.recipe?.model}
                    onChange={() =>
                      setChecked((value) => {
                        const next = new Set(value)
                        if (next.has(node.id)) next.delete(node.id)
                        else next.add(node.id)
                        return next
                      })
                    }
                  />
                  <span>
                    镜头 {shortShot(shot)} · {reason}
                  </span>
                </label>
                {node.image.recipe && !node.image.recipe.model && !readOnly ? (
                  <button
                    type="button"
                    className="link"
                    aria-label={`为镜头 ${shortShot(shot)} 选择模型`}
                    onClick={() => onCanvas(node.id)}
                  >
                    选择模型
                  </button>
                ) : (
                  <small>{price.label}</small>
                )}
              </div>
            )
          })}
          <footer>
            <span>
              已选 {shotCount} 镜{selectedReview.length !== shotCount && ' · ' + selectedReview.length + ' 个任务'}
              {batchEstimate && <small>{batchEstimate}</small>}
            </span>
            <small>项目已用 {pastSpent}</small>
            <button type="button" disabled={readOnly || selectedReview.length === 0} onClick={() => setConfirmBatch(selection)}>
              生成
            </button>
          </footer>
        </section>
      )}
      {confirmBatch === selection && selectedReview.length > 0 && (
        <section className="shot-confirm" role="alert">
          <span>
            生成 {selectedReview.length} 个任务？{batchEstimate}
          </span>
          <button type="button" onClick={() => void runReviewed()}>
            确认
          </button>
          <button type="button" onClick={() => setConfirmBatch(null)}>
            取消
          </button>
        </section>
      )}
      {selectionNote && (
        <p className="shot-note" role="status">
          {selectionNote}
          <button type="button" className="link" onClick={() => setSelectionNote(null)}>
            知道了
          </button>
        </p>
      )}
      {selectionChange &&
        (() => {
          const chosen = selectedTake(film, selectionChange.shot.id)
          const impact = chosen && selectedTakeImpact(store, film, story, selectionChange.shot.id, chosen)
          return (
            <section className="shot-confirm" role="alert" aria-label="更换选片">
              <b>更换选片</b>
              {impact?.cuts.length ? <span>剪辑：{impact.cuts.join('、')}</span> : null}
              {impact?.followingShots.length ? <span>后续镜头：{impact.followingShots.join('、')}</span> : null}
              {!impact?.cuts.length && !impact?.followingShots.length && <span>未发现旧版引用</span>}
              <small>旧时间线和画布不变</small>
              <div className="shot-confirm-actions">
                <button type="button" disabled={saving} onClick={() => void saveSelection(selectionChange.shot, selectionChange.candidate)}>
                  确认更换
                </button>
                <button type="button" disabled={saving} onClick={() => setSelectionChange(null)}>
                  取消
                </button>
              </div>
            </section>
          )
        })()}
      <div className="shot-panel-list">
        {shots.map((shot) => {
          const chosen = selectedTake(film, shot.id)
          const options = media.get(shot.id)?.candidates ?? []
          const storyIndex = story.shots.findIndex((item) => item.id === shot.id)
          const nextShot = storyIndex + 1 < story.shots.length ? story.shots[storyIndex + 1] : undefined
          const next = nextShot
            ? (selectedTake(film, nextShot.id) ?? media.get(nextShot.id)?.candidates.find((candidate) => candidate.current))
            : undefined
          const targets = nextShot ? (media.get(nextShot.id)?.nodes.filter((item) => item.image.recipe) ?? []) : []
          const continuity = nextShot ? continuityItems(shot, nextShot) : []
          const settings = shotSettings(film, shot)
          const missing = settings.filter((setting) => setting.missingPicture)
          const stale = settings.filter((setting) => setting.stale)
          const failed = failures.filter((item) => item.shot.id === shot.id)
          return (
            <section key={shot.id} className="shot-card" aria-label={`镜头 ${shortShot(shot)}`}>
              <header>
                <div>
                  <b>镜头 {shortShot(shot)}</b>
                  <small>{shot.action || '未填写动作'}</small>
                </div>
                <button
                  type="button"
                  className={missing.length || stale.length ? 'link shot-needs-ref' : 'link'}
                  onClick={() => onReferences(shot.id)}
                >
                  设定
                </button>
                <button type="button" className="link" onClick={() => onCanvas(options[0]?.node ?? '')} disabled={!options.length}>
                  画布
                </button>
              </header>
              <div className="shot-current">
                <Preview candidate={chosen} label={`${shortShot(shot)} 已选版本`} />
                <div>
                  <b>{chosen?.source.name ?? '未选片'}</b>
                  <small>{chosen ? '选片已锁定；剪辑不变' : options.length ? `${options.length} 个候选` : '暂无候选'}</small>
                </div>
              </div>
              {(stale.length > 0 || missing.length > 0) && (
                <div className="shot-refs" role="status">
                  {stale.length > 0 && <span>设定已更新</span>}
                  {missing.length > 0 && <span>缺图：{missing.map((item) => item.entity.name).join('、')}</span>}
                </div>
              )}
              {failed.length > 0 && (
                <p className="shot-failed">
                  生成失败 · {failed.length} 个{' '}
                  {failed.some((item) => item.retryable) && (
                    <button type="button" className="link" disabled={readOnly} onClick={() => setConfirmRetry(shot.id)}>
                      重试失败
                    </button>
                  )}
                </p>
              )}
              <div className="shot-options" aria-label="候选版本">
                {options.map((candidate) => (
                  <article key={candidate.id} className={chosen?.source.asset === candidate.source.asset ? 'selected' : ''}>
                    <button type="button" className="shot-thumb" onClick={() => setCompare(compare === candidate.id ? null : candidate.id)}>
                      <Preview candidate={candidate} label={`${shortShot(shot)} 候选`} />
                    </button>
                    <small>{candidate.cost ? money(candidate.cost) : '价格未知'}</small>
                    <button
                      type="button"
                      disabled={readOnly || saving || Boolean(selectionChange) || chosen?.source.asset === candidate.source.asset}
                      onClick={() => select(shot, candidate)}
                    >
                      {chosen?.source.asset === candidate.source.asset ? '已选' : '选用'}
                    </button>
                  </article>
                ))}
              </div>
              {nextShot &&
                (media.get(shot.id)?.nodes ?? []).map((source) => (
                  <ReusePicture
                    key={`${source.id}:${shownResult(source.image)?.asset}:${nextShot.id}`}
                    store={store}
                    film={film}
                    source={source}
                    targets={targets}
                    number={shortShot(nextShot)}
                    readOnly={readOnly}
                    onCanvas={onCanvas}
                  />
                ))}
              {compare && options.some((item) => item.id === compare) && (
                <div className="shot-compare" aria-label="版本对比">
                  <div>
                    <small>已选</small>
                    <Preview candidate={chosen} label="已选版本" />
                  </div>
                  <div>
                    <small>候选</small>
                    <Preview candidate={options.find((item) => item.id === compare)} label="候选版本" />
                  </div>
                </div>
              )}
              {nextShot && (
                <div className="shot-continuity-action">
                  <button type="button" className="link" onClick={() => setContinuityShotId(continuityShotId === shot.id ? null : shot.id)}>
                    {continuityShotId === shot.id ? '收起连续性' : '检查连续性'}
                  </button>
                </div>
              )}
              {continuityShotId === shot.id && nextShot && (
                <section className="shot-continuity" aria-label="连续性检查">
                  <header>
                    <b>连续性</b>
                    <small>仅供核对</small>
                  </header>
                  <div className="shot-continuity-pair">
                    <div>
                      <small>{shortShot(shot)}</small>
                      <Preview candidate={chosen ?? options.find((candidate) => candidate.current)} label={`${shortShot(shot)} 画面`} />
                      <p>{shot.action || '未填写动作'}</p>
                    </div>
                    <div>
                      <small>{shortShot(nextShot)}</small>
                      <Preview candidate={next} label={`${shortShot(nextShot)} 画面`} />
                      <p>{nextShot.action || '未填写动作'}</p>
                    </div>
                  </div>
                  <div className="shot-continuity-items">
                    {continuity.map((item) => (
                      <span key={item.label}>
                        {item.label}：{item.before} → {item.after}
                      </span>
                    ))}
                    {continuity.length === 0 && <span>未识别到可核对项</span>}
                  </div>
                </section>
              )}
            </section>
          )
        })}
        {!shots.length && <p className="shot-empty">暂无镜头</p>}
      </div>
    </aside>
  )
}
