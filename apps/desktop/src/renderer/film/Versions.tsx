import { useMemo, useState } from 'react'
import { makeVariants } from '@picreation/kernel/shared/cutVariants'
import { lockText } from '@picreation/kernel/shared/editCut'
import type { Variant } from '@picreation/kernel/shared/finish'
import { filmLength, playedCut, type Cut, type StoredCut } from '@picreation/kernel/shared/timeline'
import type { Episode } from '@picreation/kernel/shared/film'
import { storedCut } from '@picreation/kernel/shared/followCut'
import type { Worded } from '@picreation/kernel/shared/reason'
import { wordsOf } from '../../shared/failure'
import { randomId } from '../bridge'
import { SidePanel } from '../chrome/SidePanel'
import { useForms } from '../panels'
import { Said } from '../said'
import type { Store } from '../store'
import { changeRate, copyCut, renameCut } from '@picreation/kernel/shared/assemble'
import { timecode } from './assemble'
import { restored, versionDifferences, type Difference } from './restoreVersion'
import './versions.css'

export interface Comparison {
  left: string
  right: string
  mode: 'split' | 'wipe'
}

const styles: Variant[] = [
  { pace: 'calm', name: '舒缓版' },
  { pace: 'brisk', name: '紧凑版' },
  { pace: 'commercial', name: '广告版' },
]

function namedVariants(episode: Episode, cut: Cut, paces: Variant['pace'][]): Variant[] {
  const used = new Set(episode.cuts.map(({ name }) => name))
  return styles
    .filter(({ pace }) => paces.includes(pace))
    .map(({ name, pace }) => {
      let title = `${name} · ${cut.name}`.slice(0, 128)
      for (let n = 2; used.has(title); n++) title = `${name} ${n} · ${cut.name}`.slice(0, 128)
      return { name: title, pace }
    })
}

/** Compare on A's timebase. Converting a read-only copy of B neither edits nor unlocks the source version. */
export function compareCuts(left: Cut, right: Cut): Difference[] {
  if (left.fps === right.fps) return versionDifferences(left, right)
  const differences = versionDifferences(left, changeRate({ ...right, locked: [] }, left.fps))
  differences.unshift({ kind: '剪辑', frame: 0, text: '帧率不同', locked: left.locked[0], restore: () => changeRate(left, right.fps) })
  return differences
}

export function Versions({
  store,
  episode,
  seen,
  frame,
  readOnly,
  onChange,
  onLeave,
  onSeek,
  compare,
  onCompare,
  onClose,
}: {
  store: Store
  episode: Episode
  /** A cut of the episode with what its clips play. */
  seen(cut: StoredCut): Cut
  frame: number
  readOnly: boolean
  onChange(episode: Episode): Promise<boolean>
  /** Goes on with what opens another version, once nothing would be lost by it. */
  onLeave(go: () => void): void
  onSeek(frame: number): void
  compare?: Comparison
  onCompare?(comparison: Comparison | undefined): void
  onClose(): void
}) {
  const active = episode.cuts.find((cut) => cut.id === episode.activeCut)!
  const names = useForms<{ name: string; language: string }>(store, `cut names ${episode.id}`)
  const [compareId, setCompareId] = useState(compare?.right)
  const [paces, setPaces] = useState<Variant['pace'][]>(['calm', 'brisk'])
  const [saving, setSaving] = useState(false)
  const [removing, setRemoving] = useState<Difference>()
  const [error, setProblem] = useState<Worded | null>(null)
  const setError = (message: string) => setProblem(message ? { message } : null)
  const named = { name: active.name, language: active.language ?? '' }
  const draft = names.filled(active.id, named)
  const cuts = useMemo(() => new Map(episode.cuts.map((cut) => [cut.id, seen(cut)])), [seen, episode.cuts])
  const shown = cuts.get(active.id)!
  const others = useMemo(() => episode.cuts.filter((cut) => cut.id !== active.id), [episode.cuts, active.id])
  const watching = compare?.left === active.id ? compare : undefined
  const donor = others.find((cut) => cut.id === (watching?.right ?? compareId)) ?? others[0]
  const mode = watching?.right === donor?.id ? watching?.mode : undefined
  const right = donor && cuts.get(donor.id)
  const longer = useMemo(() => right && filmLength(playedCut(right)) * shown.fps > filmLength(playedCut(shown)) * right.fps, [shown, right])
  const selectB = (id: string, display = mode) => {
    setCompareId(id)
    if (display) onCompare?.({ left: active.id, right: id, mode: display })
  }

  const changeDraft = (next: Partial<typeof named>) => names.fill(active.id, named, next)

  const change = async (next: Episode) => {
    if (saving) return false
    setSaving(true)
    try {
      const done = await onChange(next)
      if (!done) setError('保存失败，请重试')
      else setError('')
      return done
    } catch (reason) {
      setProblem(wordsOf(reason, '保存失败，请重试'))
      return false
    } finally {
      setSaving(false)
    }
  }
  const save = (next: Episode) => !readOnly && change(next)
  const switchCut = async (id: string) => {
    if (id === active.id || !episode.cuts.some((cut) => cut.id === id)) return false
    const previous = active.id
    const changed = await change({ ...episode, activeCut: id })
    if (changed) setCompareId(previous)
    return changed
  }
  const duplicate = async () => {
    const trimmed = draft.name.trim()
    if (!trimmed) return setError('请输入版本名称')
    const copy = storedCut(copyCut(shown, randomId(), trimmed, draft.language))
    if (await save({ ...episode, cuts: [...episode.cuts, copy], activeCut: copy.id })) {
      names.drop(active.id)
      setCompareId(active.id)
    }
  }
  const rename = async () => {
    const trimmed = draft.name.trim()
    if (!trimmed) return setError('请输入版本名称')
    if (
      await save({
        ...episode,
        cuts: episode.cuts.map((cut) => (cut.id === active.id ? renameCut(cut, trimmed, draft.language) : cut)),
      })
    )
      names.drop(active.id)
  }
  const generate = async () => {
    if (readOnly || saving || !paces.length) return
    try {
      const next = makeVariants(episode, shown, namedVariants(episode, shown, paces), randomId)
      if (await save(next)) selectB(next.cuts[episode.cuts.length]!.id, mode ?? 'split')
    } catch (reason) {
      setProblem(wordsOf(reason, '无法生成备选剪辑，请检查画面和素材时长'))
    }
  }
  const { differences, problem } = useMemo(() => {
    try {
      return { differences: right && compareCuts(shown, right) }
    } catch (reason) {
      return { problem: wordsOf(reason, '无法对比，请检查两个版本的帧率和时长') }
    }
  }, [shown, right])
  const restore = async (item: Difference) => {
    if (readOnly || saving || item.locked || item.protected) return
    try {
      const next = storedCut(restored(shown, item))
      if (await save({ ...episode, cuts: episode.cuts.map((cut) => (cut.id === active.id ? next : cut)) })) setRemoving(undefined)
    } catch (reason) {
      setProblem(wordsOf(reason, '无法恢复，请检查关联片段'))
    }
  }
  return (
    <SidePanel label="版本" name="版本" close={onClose}>
      <div className="film-versions">
        <section className="film-versions-section">
          <label>
            当前版本
            <select
              aria-label="当前版本"
              value={active.id}
              disabled={saving}
              onChange={({ currentTarget: { value } }) => onLeave(() => void switchCut(value))}
            >
              {episode.cuts.map((cut) => (
                <option value={cut.id} key={cut.id}>
                  {cut.name}
                  {cut.language ? ` · ${cut.language}` : ''}
                </option>
              ))}
            </select>
          </label>
          <label>
            名称
            <input
              aria-label="版本名称"
              value={draft.name}
              disabled={readOnly || saving}
              onChange={(event) => changeDraft({ name: event.currentTarget.value })}
            />
          </label>
          <label>
            语言
            <input
              aria-label="语言"
              value={draft.language}
              disabled={readOnly || saving}
              placeholder="例如 国语配音"
              onChange={(event) => changeDraft({ language: event.currentTarget.value })}
            />
          </label>
          <div className="film-versions-actions">
            <button type="button" disabled={readOnly || saving} onClick={() => void rename()}>
              保存名称
            </button>
            <button type="button" disabled={readOnly || saving} onClick={() => onLeave(() => void duplicate())}>
              复制为新版本
            </button>
          </div>
        </section>
        <section className="film-versions-section">
          {!readOnly && (
            <div className="film-versions-variants">
              <h3>备选剪辑 · 可多选</h3>
              <div className="film-versions-actions" role="group" aria-label="剪辑节奏">
                {styles.map(({ pace, name }) => (
                  <button
                    key={pace}
                    type="button"
                    aria-pressed={paces.includes(pace)}
                    disabled={saving}
                    onClick={() => setPaces(paces.includes(pace) ? paces.filter((item) => item !== pace) : [...paces, pace])}
                  >
                    {name}
                  </button>
                ))}
                <button type="button" aria-label="生成备选剪辑" disabled={saving || !paces.length} onClick={() => void generate()}>
                  {paces.length ? `生成 ${paces.length} 版` : '生成备选'}
                </button>
              </div>
            </div>
          )}
          <h3>对比</h3>
          <label>
            A
            <select
              aria-label="A 版本"
              value={active.id}
              disabled={saving}
              onChange={({ currentTarget: { value } }) => onLeave(() => void switchCut(value))}
            >
              {episode.cuts.map((cut) => (
                <option value={cut.id} key={cut.id}>
                  {cut.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            B
            <select
              aria-label="B 版本"
              value={donor?.id ?? ''}
              disabled={saving || !donor}
              onChange={(event) => selectB(event.currentTarget.value)}
            >
              {!donor && <option value="">尚无其他版本</option>}
              {others.map((cut) => (
                <option value={cut.id} key={cut.id}>
                  {cut.name}
                </option>
              ))}
            </select>
          </label>
          {donor && (
            <div className="film-versions-switch">
              {onCompare && (
                <>
                  <button type="button" aria-pressed={mode === 'split'} disabled={saving} onClick={() => selectB(donor.id, 'split')}>
                    分屏对比
                  </button>
                  <button type="button" aria-pressed={mode === 'wipe'} disabled={saving} onClick={() => selectB(donor.id, 'wipe')}>
                    滑动对比
                  </button>
                  {mode && (
                    <button type="button" onClick={() => onCompare(undefined)}>
                      退出对比
                    </button>
                  )}
                </>
              )}
              <button type="button" disabled={saving} onClick={() => onLeave(() => void switchCut(donor.id))}>
                切到 B
              </button>
              <span>
                {mode ? '在画面下方切换 A / B 声音' : `播放头保持 ${timecode(frame, active.fps)}`}
                {longer && ' · 切到 B 查看较长的尾段'}
              </span>
            </div>
          )}
          {!donor ? (
            <p className="film-versions-empty">{readOnly ? '还没有可对比的版本' : '复制或生成新版本后即可对比'}</p>
          ) : problem ? (
            <p className="film-versions-error" role="alert">
              {problem.message}
              <Said text={problem.detail} />
            </p>
          ) : !differences?.length ? (
            <p className="film-versions-empty">没有差异</p>
          ) : (
            <>
              {!readOnly && <p className="film-versions-empty">从 B 恢复单项或采用整段，关联片段随时间调整。</p>}
              <ol className="film-versions-differences">
                {differences.map((item, index) => (
                  <li key={`${item.kind}-${item.frame}-${index}`}>
                    <button type="button" aria-label={`定位 ${timecode(item.frame, active.fps)}`} onClick={() => onSeek(item.frame)}>
                      <time>{timecode(item.frame, active.fps)}</time>
                      <b>{item.kind}</b>
                      <span>{item.text}</span>
                    </button>
                    {!readOnly && (
                      <div className="film-versions-take">
                        <button
                          type="button"
                          className="film-versions-restore"
                          disabled={saving || !!item.locked || item.protected}
                          data-tip={item.protected ? '请先在检视器中解除镜头保护' : item.locked && lockText(item.locked)}
                          aria-label={`${item.remove ? '从 A 移除' : '从 B 恢复'} ${item.text}`}
                          onClick={() => (item.remove ? setRemoving(item) : void restore(item))}
                        >
                          {item.protected ? '已保护' : item.locked ? '已锁定' : item.remove ? '移除' : '恢复'}
                        </button>
                        {item.whole && !item.locked && (
                          <button
                            type="button"
                            className="film-versions-restore"
                            disabled={saving}
                            aria-label={`从 B 采用整段 ${item.whole.name}`}
                            onClick={() => void restore({ ...item, restore: item.whole!.restore })}
                          >
                            采用整段
                          </button>
                        )}
                      </div>
                    )}
                    {!readOnly && removing === item && (
                      <div className="film-versions-actions">
                        <span>从 A 移除此片段及依附内容？</span>
                        <button type="button" disabled={saving} onClick={() => void restore(item)}>
                          确认移除
                        </button>
                        <button type="button" disabled={saving} onClick={() => setRemoving(undefined)}>
                          取消
                        </button>
                      </div>
                    )}
                  </li>
                ))}
              </ol>
            </>
          )}
        </section>
        {error && (
          <div className="film-versions-error" role="alert">
            {error.message}
            <Said text={error.detail} />
          </div>
        )}
      </div>
    </SidePanel>
  )
}
