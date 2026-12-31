import { chooseCut } from '@picreation/kernel/shared/cutChanges'
import type { CutDesk, CutGroup, CutMark, CutPreview, CutVisit } from '@picreation/kernel/shared/cutDesk'
import { lockText } from '@picreation/kernel/shared/editCut'
import type { Worded } from '@picreation/kernel/shared/reason'
import { equal } from '@picreation/core'
import type { Episode } from '@picreation/kernel/shared/film'
import { againNote, goOn, newTakes, onNewTakes, replacesText, updatedNote } from '@picreation/kernel/shared/takes'
import { endOf, type Cut, type Track } from '@picreation/kernel/shared/timeline'
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { wordsOf } from '../../shared/failure'
import { pageTurn } from '../agent/follow'
import { liveDesk, openCutVisit } from '../agent/useCutDesk'
import { api } from '../bridge'
import { SidePanel } from '../chrome/SidePanel'
import { Spark } from '../icons'
import { closesOnEscape } from '../modal'
import { useUnsent } from '../panels'
import { Said } from '../said'
import { useStore, type Store } from '../store'
import { timecode } from './assemble'
import { ChangePlayer } from './ChangePlayer'
import { useFilm } from './project'
import './agentChanges.css'

interface Props {
  store: Store
  desk: CutDesk
  visit: CutVisit
  refreshing: boolean
  cut: Cut | undefined
  pointed: CutMark | undefined
  readOnly: boolean
  playing: boolean
  onPause(): void
  onLocate(mark: CutMark, inspect?: boolean): void
  onClose(): void
}

const action = { add: '新增', remove: '移除', change: '调整', replace: '替换', move: '移动' }
const tracks = { picture: '画面', overlay: '叠加', sound: '声音', captions: '字幕', cut: '剪辑' }
const empty = { instruction: '', omitted: [] as string[] }
const status = ({ state, applied, groups }: CutVisit) =>
  state === 'pending'
    ? '待确认'
    : state === 'skipped'
      ? '已跳过'
      : !applied.length
        ? '已还原'
        : `已应用 ${applied.length}/${groups.length} 组`

function span(range: CutMark['before'], fps: number | undefined) {
  if (!range) return '无此片段'
  const frame = (n: number) => (fps ? timecode(n, fps) : `第 ${n} 帧`)
  return range.frames === 1 ? frame(range.start) : `${frame(range.start)} – ${frame(endOf(range) - 1)}`
}

/** A removed item has no inspector. Its original track and any later conflicting edits are checked by the kernel on restore. */
function currentItems(cut: Cut | undefined) {
  const items = new Map<string, string | undefined>()
  if (!cut) return items
  const put = (item: { id: string; protected?: boolean }, track: Track) =>
    items.set(item.id, item.protected ? '镜头已保护' : cut.locked.includes(track) ? lockText(track) : undefined)
  for (const clip of cut.clips) put(clip, 'picture')
  for (const overlay of cut.overlays ?? []) put(overlay, 'picture')
  for (const sound of cut.sounds) put(sound, sound.track)
  for (const caption of cut.captions) put(caption, 'captions')
  return items
}

/** The cut a step waits on as it plays by now, and what of it is for the person to look at again. */
type Waiting = { cut: Cut; episode: Episode }
type View = { side: keyof CutPreview; group?: CutGroup; mark?: CutMark }

function Preview({
  desk,
  visit,
  view,
  selected,
  waiting,
  playing,
  onPause,
}: Pick<Props, 'desk' | 'visit' | 'playing' | 'onPause'> & { view: View; selected: string[]; waiting: Waiting | undefined }) {
  const { documentId, turn, version } = desk
  const [pair, setPair] = useState<CutPreview>()
  const [failure, fail] = useState<Worded>()
  const [attempt, retry] = useState(0)
  useEffect(() => {
    let active = true
    void api.agentCutPreview(documentId, turn, visit.id, version).then(
      (pair) => {
        if (active) setPair(pair)
      },
      (error: unknown) => {
        if (active) fail(wordsOf(error, '无法载入改动预览'))
      },
    )
    return () => {
      active = false
    }
  }, [documentId, turn, visit.id, version, attempt])
  const result = useMemo(() => {
    if (!pair) return
    const ids = view.group ? [view.group.id] : selected
    if (!ids.length) return
    try {
      const before = waiting?.cut ?? pair.before
      const after = waiting ? onNewTakes(pair.before, before, pair.after, waiting.episode, undefined, [], visit.paid) : pair.after
      const candidate = visit.atomic || ids.length === visit.groups.length ? after : chooseCut(before, after, ids)
      const included = new Set(ids)
      const group = view.group ?? {
        id: 'selected',
        label: '所选改动',
        marks: visit.groups.flatMap((group) => (included.has(group.id) ? group.marks : [])),
      }
      return { preview: { before, after: candidate }, group }
    } catch (error) {
      return { error: wordsOf(error, '无法组合所选改动，请调整选择') }
    }
  }, [pair, selected, view, visit, waiting])
  const issue = failure ?? result?.error
  if (issue)
    return (
      <div role="alert">
        {issue.message}
        <Said text={issue.detail} />
        {failure && (
          <button
            type="button"
            onClick={() => {
              fail(undefined)
              retry(attempt + 1)
            }}
          >
            重试预览
          </button>
        )}
      </div>
    )
  if (!result?.preview) return <span role="status">{pair ? '请选择要预览的改动。' : '正在载入预览…'}</span>
  return (
    <ChangePlayer
      preview={result.preview}
      group={result.group}
      initialSide={view.side}
      initialMark={view.mark}
      playing={playing}
      onPause={onPause}
    />
  )
}

/** `cut` with the `pictures` that some of its clips played when a step was made of it. */
function playedThen(cut: Cut, pictures: CutVisit['pictures'] = {}): Cut {
  const clips = cut.clips.map(({ source, ...clip }) => {
    const asset = pictures[clip.id] ?? source?.asset
    return { ...clip, ...(asset && { source: { kind: 'image' as const, name: clip.name, ...source, asset } }) }
  })
  return { ...cut, clips }
}

export const AgentChanges = memo(function AgentChanges({
  store,
  desk,
  visit,
  refreshing,
  cut,
  pointed,
  readOnly,
  playing,
  onPause,
  onLocate,
  onClose,
}: Props) {
  const { groups, atomic } = visit
  const pending = visit.state === 'pending'
  const editor = useFilm(store)
  const turn = useStore(store, pageTurn)
  const running = turn?.turn === desk.turn
  const rev = useStore(store, (s) => s.rev)
  // The step is of the cut as it was when the page had caught up with it. Its preview outlives pictures that finish elsewhere.
  const [shown, show] = useState({ rev, cut })
  if (shown.rev < visit.rev && shown.rev < rev) show({ rev, cut })
  // Pictures can have come while the page was elsewhere, or before it was loaded again.
  const then = useMemo(() => shown.cut && playedThen(shown.cut, visit.pictures), [shown.cut, visit.pictures])
  const takes = pending && then && cut ? newTakes(then, cut) : undefined
  const changed = pending && !equal(then, cut) && !takes
  const episode = editor.film.episodes.find(({ id }) => id === visit.episodeId)
  const waiting = useMemo(() => (takes?.size && cut && episode ? { cut, episode } : undefined), [takes?.size, cut, episode])
  const touched = groups.flatMap(({ marks }) => marks.map(({ item }) => item))
  const updated = waiting && then && updatedNote(then, waiting.cut, waiting.episode, { ids: touched })
  const again = waiting && takes && againNote(takes, visit.made ?? [], waiting.episode)
  const placed = groups.flatMap(({ marks }) =>
    marks.flatMap(({ item, track, kind }) => (track === 'picture' && kind === 'replace' ? item : [])),
  )
  const replaces =
    waiting &&
    replacesText(
      waiting.episode,
      placed.flatMap((item) => takes?.get(item) ?? []),
    )
  const sending = useStore(store, (s) => !!s.agentSending)
  const [sent, setSent] = useState<number>()
  const saving = sending || sent === desk.version || !!turn?.stopping
  const busy = saving || refreshing
  const [draft, change] = useUnsent(store, `cut decision ${desk.turn} ${visit.id}`, empty)
  const principal = useStore(store, (s) => s.principal)
  const [decision, explain] = useUnsent(store, `cut reason ${principal.id} ${desk.documentId} ${desk.turn} ${visit.id}`, '')
  const [failure, fail] = useState<Worded>()
  const [view, compare] = useState<View>()
  const screen = useRef<HTMLDivElement>(null)
  const anchor = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (view) screen.current?.scrollIntoView({ block: 'nearest' })
  }, [view])
  useLayoutEffect(() => {
    if (pointed) anchor.current?.scrollIntoView({ block: 'nearest' })
  }, [pointed])
  const items = useMemo(() => currentItems(cut), [cut])
  const selected = useMemo(() => {
    if (!pending && visit.applied.length) return visit.applied
    const omit = new Set(pending && !atomic ? draft.omitted : [])
    return groups.filter((group) => !omit.has(group.id)).map((group) => group.id)
  }, [pending, atomic, draft.omitted, groups, visit.applied])
  const chosen = useMemo(() => new Set(selected), [selected])
  const locks = useMemo(() => {
    const blocked = new Map<string, string>()
    for (const group of groups) {
      for (const mark of group.marks) {
        const lock = mark.track !== 'cut' && items.get(mark.item)
        if (lock) blocked.set(group.id, lock)
      }
    }
    return blocked
  }, [groups, items])
  const reason = !cut
    ? '原剪辑已删除，请跳过这一步。'
    : readOnly
      ? '剪辑只读，不能修改。'
      : changed
        ? `项目已更新，${goOn(visit.paid, '请跳过这一步，让小派重新检查')}。`
        : again
          ? `${again}，${goOn(visit.paid, '请跳过这一步，让小派重新运行')}。`
          : undefined
  const canRestore = !!visit.applied.length && !atomic
  const pendingVisit = desk.visits.find((one) => one.state === 'pending')
  const decide = async (ids: string[] | 'stop') => {
    if (busy || store.state.agentSending) return
    const request = Symbol()
    const current = () => {
      const state = store.state
      return (
        state.agentSending === request &&
        state.documentId === desk.documentId &&
        state.principal.id === principal.id &&
        state.principal.account === principal.account
      )
    }
    store.set({ agentSending: request })
    fail(undefined)
    try {
      if (ids === 'stop') {
        store.set({ agentManual: desk.turn, agentSeek: null })
        await api.agentAbort(desk.turn)
        return
      }
      // Skipping never writes the cut. A stale or deleted proposal must not strand the turn.
      if (ids.length && !(await editor.flush())) throw new Error('请先保存剪辑，再重试')
      const state = store.state
      if (!current()) return
      if (
        liveDesk(store) !== desk ||
        state.workspace !== 'edit' ||
        state.agentVisit?.turn !== desk.turn ||
        state.agentVisit.visit !== visit.id ||
        (running && pageTurn(state)?.turn !== desk.turn) ||
        (ids.length && (!editor.isCurrent(editor.film) || changed))
      )
        throw new Error('剪辑已更新，请核对后重试')
      const instruction = running && draft.instruction.trim()
      await api.agentCutDecide({
        documentId: desk.documentId,
        turn: desk.turn,
        version: desk.version,
        visit: visit.id,
        rev: state.rev,
        action: pending ? 'accept' : 'restore',
        groups: ids,
        ...(replaces && { pictures: Object.fromEntries(placed.map((item) => [item, takes?.get(item)?.source?.asset ?? ''])) }),
        ...(instruction && { instruction }),
        ...(decision.trim() && { decision: decision.trim() }),
      })
      if (!current()) return
      setSent(desk.version)
      change(empty)
      explain('')
      compare(undefined)
    } catch (error) {
      fail(wordsOf(error, '未能处理这一步，请重试'))
    } finally {
      if (store.state.agentSending === request) store.set({ agentSending: null })
    }
  }
  const footer = (
    <div className="film-studio film-agent-decisions">
      {replaces && !reason && <p role="status">{replaces}</p>}
      {updated && !reason && <p role="status">{updated}</p>}
      {(failure || reason) && (
        <div role="alert">
          {failure?.message ?? reason}
          <Said text={failure?.detail} />
        </div>
      )}
      {(pending || canRestore) && (
        <>
          {running && (
            <label>
              给小派
              <textarea
                aria-label="补充要求"
                rows={1}
                maxLength={4000}
                placeholder={pending ? '补充要求，随接受或跳过发送（可选）' : '还原时补充要求（可选）'}
                value={draft.instruction}
                onChange={(event) => change({ ...draft, instruction: event.target.value })}
                disabled={saving}
              />
            </label>
          )}
          <label>
            仅自己
            <textarea
              aria-label="决定理由"
              rows={1}
              maxLength={1000}
              placeholder="决定理由，记入改动记录（可选）"
              value={decision}
              onChange={(event) => explain(event.target.value)}
              disabled={saving}
            />
          </label>
        </>
      )}
      <div className="studio-row">
        {running && (
          <button
            type="button"
            className="link"
            disabled={busy}
            data-tip="保留已应用的改动，停止后续操作"
            onClick={() => void decide('stop')}
          >
            停止本轮
          </button>
        )}
        {pending ? (
          <>
            <button type="button" disabled={busy} onClick={() => void decide([])}>
              全部跳过
            </button>
            <button
              type="button"
              className="studio-primary"
              disabled={busy || !!reason || !selected.length || selected.some((id) => locks.has(id))}
              onClick={() => void decide(selected)}
            >
              {atomic ? '全部接受并继续' : '接受所选并继续'}
            </button>
          </>
        ) : pendingVisit ? (
          <button type="button" onClick={() => openCutVisit(store, desk.turn, pendingVisit)}>
            查看待确认改动
          </button>
        ) : (
          <span role="status">{busy ? '处理中…' : canRestore ? '还原仅影响所选组' : status(visit)}</span>
        )}
      </div>
    </div>
  )
  return (
    <SidePanel label="小派改动" name={`小派改动 · ${status(visit)}`} icon={<Spark />} close={onClose} action={footer}>
      <div className="film-studio film-agent-changes">
        <div className="studio-section">
          {desk.visits.length > 1 && (
            <select
              aria-label="本轮改动"
              value={visit.id}
              disabled={refreshing}
              onChange={(event) => {
                const next = desk.visits.find((one) => one.id === event.target.value)
                if (!next) return
                store.set({ agentManual: desk.turn, agentSeek: null })
                openCutVisit(store, desk.turn, next)
              }}
            >
              {desk.visits.map((one, i) => (
                <option key={one.id} value={one.id}>
                  {i + 1} · {status(one)} · {one.title} · {one.name}
                </option>
              ))}
            </select>
          )}
          <h3>
            {visit.title} · {visit.name}
          </h3>
          {visit.reason && visit.reason !== visit.title && <p>{visit.reason}</p>}
          {atomic && (
            <p className="studio-warning">
              {atomic} {pending ? '只能整步接受或跳过，不能单独还原。' : '不能单独还原剪辑。'}
            </p>
          )}
        </div>
        <div ref={screen} className="studio-section" onKeyDown={view ? closesOnEscape(() => compare(undefined)) : undefined}>
          <div className="studio-row">
            {!view && (
              <button type="button" disabled={!selected.length} onClick={() => compare({ side: 'before' })}>
                对比原版
              </button>
            )}
            <button
              type="button"
              aria-pressed={!!view && !view.group}
              disabled={!selected.length}
              onClick={() => compare({ side: 'after' })}
            >
              {pending ? '预览所选' : visit.applied.length ? '预览已应用' : '预览提案'}
            </button>
            {pending && (
              <span>
                已选 {selected.length}/{groups.length} 组
              </span>
            )}
            {view && (
              <button type="button" className="link" onClick={() => compare(undefined)}>
                收起预览
              </button>
            )}
          </div>
          {view &&
            (refreshing ? (
              <span role="status">正在更新改动…</span>
            ) : (
              <>
                {view.group && (
                  <p>
                    {atomic ? '对比整步' : '仅对比此组'} · {view.group.label}
                  </p>
                )}
                <Preview
                  key={desk.version}
                  desk={desk}
                  visit={visit}
                  view={view}
                  selected={selected}
                  waiting={waiting}
                  playing={playing}
                  onPause={onPause}
                />
              </>
            ))}
        </div>
        {groups.map((group, i) => {
          const included = chosen.has(group.id)
          const applied = canRestore && included
          const lock = locks.get(group.id)
          const single = group.marks.length === 1 && group.marks[0]
          return (
            <section key={group.id} className="studio-section film-agent-group" aria-label={`第 ${i + 1} 组`}>
              <div className="studio-row">
                <label className="studio-check">
                  {pending && !atomic && (
                    <input
                      type="checkbox"
                      aria-label={`接受第 ${i + 1} 组`}
                      checked={included}
                      disabled={busy}
                      onChange={() =>
                        change({
                          ...draft,
                          omitted: included ? [...draft.omitted, group.id] : draft.omitted.filter((id) => id !== group.id),
                        })
                      }
                    />
                  )}
                  <strong>
                    {i + 1}. {single && `${action[single.kind]}${tracks[single.track]} · `}
                    {group.label}
                  </strong>
                </label>
                {applied ? (
                  <button
                    type="button"
                    aria-label={`还原第 ${i + 1} 组`}
                    disabled={busy || !!lock || !!reason}
                    onClick={() => void decide([group.id])}
                  >
                    {running ? '还原并继续' : '还原这组'}
                  </button>
                ) : pending ? (
                  <span>{included ? '待应用' : '保留原版'}</span>
                ) : (
                  <span>{visit.applied.length && included ? '已应用' : '未采用'}</span>
                )}
              </div>
              {group.linked && <p>{group.linked}</p>}
              {lock && <p className="studio-warning">{lock}，请先解除再修改。</p>}
              {group.marks.map((mark) => {
                const live = mark.track !== 'cut' && items.has(mark.item)
                const active = pointed?.track === mark.track && pointed.item === mark.item
                return (
                  <div
                    key={mark.track + mark.item}
                    className="film-agent-mark"
                    ref={active ? anchor : undefined}
                    data-pointed={active || undefined}
                  >
                    {!single && (
                      <strong>
                        {action[mark.kind]}
                        {tracks[mark.track]} · {mark.name}
                      </strong>
                    )}
                    <p>{mark.detail}</p>
                    {(['before', 'after'] as const).map((side) => {
                      const label = side === 'before' ? '原版' : '改后'
                      const at = mark.track === 'cut' ? '整段剪辑' : span(mark[side], cut?.fps)
                      return (
                        <button
                          key={side}
                          type="button"
                          aria-label={`预览${label} ${mark.name} ${at}`}
                          onClick={() => compare({ side, group, mark })}
                        >
                          {label}
                          <time>{at}</time>
                        </button>
                      )
                    })}
                    {live && (
                      <div className="studio-row">
                        <button type="button" className="link" aria-label={`定位 ${mark.name}`} onClick={() => onLocate(mark)}>
                          定位
                        </button>
                        <button type="button" className="link" aria-label={`检视 ${mark.name}`} onClick={() => onLocate(mark, true)}>
                          打开检视器
                        </button>
                      </div>
                    )}
                  </div>
                )
              })}
            </section>
          )
        })}
      </div>
    </SidePanel>
  )
})
