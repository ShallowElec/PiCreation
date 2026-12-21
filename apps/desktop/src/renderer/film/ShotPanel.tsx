import { assetUrl } from '@picreation/kernel/shared/api'
import { activeEpisode, replaceEpisode, type Film, type Take } from '@picreation/kernel/shared/film'
import { connectBlocker, money, replacedLine, type Role } from '@picreation/kernel/shared/image'
import type { StoryDraft, StoryShot } from '@picreation/kernel/shared/story'
import { useMemo, useState } from 'react'
import * as imageActions from '../actions/image'
import * as commands from '../actions/commands'
import { declared, runsFree } from '../canvas/RecipeBar'
import type { Store } from '../store'
import { failedShotNodes, selectedTake, shotCandidates, shotNodes, type ShotCandidate } from './shotMedia'
import './shotPanel.css'

export interface ShotPanelProps {
  store: Store
  film: Film
  story: StoryDraft
  shotId?: string
  readOnly: boolean
  onChange(film: Film): Promise<boolean>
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

function refsFor(film: Film, shotId: string) {
  const episode = activeEpisode(film)
  const shot = episode.shots.find((item) => item.id === shotId)
  return (shot?.references ?? []).map((reference) => {
    const entity = film.entities.find((item) => item.id === reference.entityId)
    const revision = entity?.revisions.find((item) => item.id === reference.revisionId)
    return { reference, entity, revision, stale: Boolean(entity && entity.current !== reference.revisionId) }
  })
}

function shortShot(shot: StoryShot): string {
  return shot.number || shot.action || '未命名镜头'
}

const roleName: Record<Role, string> = { reference: '参考', init: '底图', control: '构图', first: '首帧', last: '尾帧' }

function estimate(store: Store, recipe: ReturnType<typeof shotNodes>[number]['image']['recipe']): string {
  if (!recipe) return '不可生成'
  const known = declared(store.state.backend, store.state.doc, recipe)
  if (known?.costs.length) return `预计 ${known.costs.map(money).join(' + ')}`
  return runsFree(store.state.backend, [recipe.model]) ? '本机' : '费用未知'
}

/** A pinned take is an immutable asset hash in Film, never a mutation of a prior cut. */
export function ShotPanel({ store, film, story, shotId, readOnly, onChange, onClose, onCanvas, onReferences }: ShotPanelProps) {
  const [compare, setCompare] = useState<string | null>(null)
  const [confirmRetry, setConfirmRetry] = useState<string | null>(null)
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set())
  const [confirmBatch, setConfirmBatch] = useState(false)
  const [connection, setConnection] = useState<{ from: string; to: string; role: Role } | null>(null)
  const [connectionNote, setConnectionNote] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const episode = activeEpisode(film)
  const shots = shotId ? story.shots.filter((shot) => shot.id === shotId) : story.shots
  const candidates = useMemo(() => new Map(shots.map((shot) => [shot.id, shotCandidates(store, shot.id)])), [store, shots])
  const nodes = useMemo(() => new Map(shots.map((shot) => [shot.id, shotNodes(store, shot.id)])), [store, shots])
  const failures = failedShotNodes(store, shotId)
  const review = shots.flatMap((shot) => {
    const stale = refsFor(film, shot.id).some((reference) => reference.stale)
    const selected = selectedTake(film, shot.id)
    return (nodes.get(shot.id) ?? []).flatMap((node) => {
      const selectedHere = selected && node.image.results.some((result) => result.asset === selected.source.asset)
      return !node.image.recipe || !node.image.results.length || stale || selectedHere
        ? [{ shot, node, stale, selectedHere: Boolean(selectedHere) }]
        : []
    })
  })
  const selectedReview = review.filter((item) => checked.has(item.node.id))
  const batchEstimate = selectedReview.length ? selectedReview.map((item) => estimate(store, item.node.image.recipe)).join('；') : '未选择'
  const pastSpent = store.state.spent?.length ? store.state.spent.map(money).join(' + ') : '无记录'
  const select = async (shot: StoryShot, candidate: ShotCandidate) => {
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
      if (await onChange(next)) setCompare(null)
    } finally {
      setSaving(false)
    }
  }
  const retry = async () => {
    const targets = confirmRetry === 'all' ? failures : failedShotNodes(store, confirmRetry ?? undefined)
    setConfirmRetry(null)
    if (!targets.length) return
    await imageActions.run(store, targets)
  }
  const runReviewed = async () => {
    setConfirmBatch(false)
    await imageActions.run(
      store,
      selectedReview.filter((item) => item.node.state !== 'queued' && item.node.state !== 'running').map((item) => item.node.id),
    )
  }
  const requestConnect = (from: string, to: string, role: Role) => {
    const blocker = connectBlocker(store.state.doc, from, to, role, store.state.backend)
    if (blocker) return setConnectionNote(blocker)
    if (replacedLine(store.state.doc, to, role)) return setConnection({ from, to, role })
    void commands.connect(store, from, to, role)
  }
  const approveConnect = async () => {
    const next = connection
    setConnection(null)
    if (next) await commands.connect(store, next.from, next.to, next.role)
  }
  return (
    <aside className="shot-panel" aria-label="镜头版本">
      <header className="shot-panel-head">
        <div>
          <strong>{shotId ? '镜头版本' : '生成复核'}</strong>
          <small>{shots.length} 镜</small>
        </div>
        <button type="button" aria-label="关闭镜头版本" onClick={onClose}>
          ×
        </button>
      </header>
      {!shotId && failures.length > 0 && (
        <section className="shot-batch" aria-label="失败生成">
          <span>{failures.length} 个失败</span>
          <button type="button" disabled={readOnly} onClick={() => setConfirmRetry('all')}>
            重试失败
          </button>
        </section>
      )}
      {confirmRetry && (
        <section className="shot-confirm" role="alert">
          <span>仅重试 {(confirmRetry === 'all' ? failures : failedShotNodes(store, confirmRetry)).length} 个失败镜头？</span>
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
            <small>先选镜头，再确认生成</small>
          </header>
          {review.map(({ shot, node, stale, selectedHere }) => {
            const busy = node.state === 'queued' || node.state === 'running'
            const reason =
              node.state === 'failed'
                ? '失败'
                : busy
                  ? node.state === 'queued'
                    ? '排队中'
                    : '生成中'
                  : !node.image.results.length
                    ? '待生成'
                    : stale
                      ? '参考已更新'
                      : selectedHere
                        ? '已选版本'
                        : '已完成'
            return (
              <label key={node.id} className="shot-review-row">
                <input
                  aria-label={`选择 ${shortShot(shot)}`}
                  type="checkbox"
                  checked={checked.has(node.id)}
                  disabled={readOnly || busy || !node.image.recipe}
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
                  {shortShot(shot)} · {reason}
                </span>
                <small>{estimate(store, node.image.recipe)}</small>
              </label>
            )
          })}
          <footer>
            <span>
              已选 {selectedReview.length} 镜 · 本次 {batchEstimate}
            </span>
            <small>已花 {pastSpent}</small>
            <button type="button" disabled={readOnly || selectedReview.length === 0} onClick={() => setConfirmBatch(true)}>
              生成
            </button>
          </footer>
        </section>
      )}
      {confirmBatch && (
        <section className="shot-confirm" role="alert">
          <span>
            确认生成 {selectedReview.length} 镜？{selectedReview.map((item) => estimate(store, item.node.image.recipe)).join('；')}
          </span>
          <button type="button" onClick={() => void runReviewed()}>
            确认
          </button>
          <button type="button" onClick={() => setConfirmBatch(false)}>
            取消
          </button>
        </section>
      )}
      {connection && (
        <section className="shot-confirm" role="alert">
          <span>将替换目标镜头的{roleName[connection.role]}连接，继续？</span>
          <button type="button" onClick={() => void approveConnect()}>
            确认替换
          </button>
          <button type="button" onClick={() => setConnection(null)}>
            取消
          </button>
        </section>
      )}
      {connectionNote && (
        <p className="shot-note" role="status">
          {connectionNote}
          <button type="button" className="link" onClick={() => setConnectionNote(null)}>
            知道了
          </button>
        </p>
      )}
      <div className="shot-panel-list">
        {shots.map((shot, index) => {
          const chosen = selectedTake(film, shot.id)
          const options = candidates.get(shot.id) ?? []
          const previous = index > 0 ? selectedTake(film, shots[index - 1]!.id) : undefined
          const next = index + 1 < shots.length ? selectedTake(film, shots[index + 1]!.id) : undefined
          const nextNode = index + 1 < shots.length ? nodes.get(shots[index + 1]!.id)?.[0] : undefined
          const refs = refsFor(film, shot.id)
          const missing = refs.filter((item) => !item.revision || item.revision.references.length === 0)
          const stale = refs.filter((item) => item.stale)
          const failed = failedShotNodes(store, shot.id)
          return (
            <section key={shot.id} className="shot-card" aria-label={`镜头 ${shortShot(shot)}`}>
              <header>
                <div>
                  <b>{shortShot(shot)}</b>
                  <small>{shot.action || '未填写动作'}</small>
                </div>
                <button type="button" className="link" onClick={() => onCanvas(options[0]?.node ?? '')} disabled={!options.length}>
                  画布
                </button>
              </header>
              <div className="shot-current">
                <Preview candidate={chosen} label={`${shortShot(shot)} 已选版本`} />
                <div>
                  <b>{chosen?.source.name ?? '未选片'}</b>
                  <small>{options.length ? `${options.length} 个候选` : '暂无候选'}</small>
                </div>
              </div>
              {(stale.length > 0 || missing.length > 0) && (
                <div className="shot-refs" role="status">
                  {stale.length > 0 && <span>参考已更新</span>}
                  {missing.length > 0 && <span>缺参考：{missing.map((item) => item.entity?.name ?? '设定').join('、')}</span>}
                  <button type="button" className="link" onClick={() => onReferences(shot.id)}>
                    补参考
                  </button>
                </div>
              )}
              {failed.length > 0 && (
                <p className="shot-failed">
                  生成失败 · {failed.length} 个{' '}
                  <button type="button" className="link" disabled={readOnly} onClick={() => setConfirmRetry(shot.id)}>
                    重试失败
                  </button>
                </p>
              )}
              <div className="shot-options" aria-label="候选版本">
                {options.map((candidate) => (
                  <article key={candidate.id} className={chosen?.source.asset === candidate.source.asset ? 'selected' : ''}>
                    <button type="button" className="shot-thumb" onClick={() => setCompare(compare === candidate.id ? null : candidate.id)}>
                      <Preview candidate={candidate} label={`${shortShot(shot)} 候选`} />
                    </button>
                    <small>{candidate.cost ? money(candidate.cost) : '费用未知'}</small>
                    <button
                      type="button"
                      disabled={readOnly || saving || chosen?.source.asset === candidate.source.asset}
                      onClick={() => void select(shot, candidate)}
                    >
                      {chosen?.source.asset === candidate.source.asset ? '已选' : '选用'}
                    </button>
                    {candidate.current && nextNode && (
                      <div className="shot-reuse">
                        {(['reference', 'first', 'last'] as const)
                          .filter((role) => !connectBlocker(store.state.doc, candidate.node, nextNode.id, role, store.state.backend))
                          .map((role) => (
                            <button
                              key={role}
                              type="button"
                              className="link"
                              disabled={readOnly}
                              onClick={() => requestConnect(candidate.node, nextNode.id, role)}
                            >
                              给下一镜{roleName[role]}
                            </button>
                          ))}
                      </div>
                    )}
                  </article>
                ))}
              </div>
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
              {(previous || next) && (
                <div className="shot-neighbors">
                  <Preview candidate={previous} label="前一镜" />
                  <Preview candidate={next} label="后一镜" />
                </div>
              )}
            </section>
          )
        })}
        {!shots.length && <p className="shot-empty">暂无镜头</p>}
      </div>
    </aside>
  )
}
