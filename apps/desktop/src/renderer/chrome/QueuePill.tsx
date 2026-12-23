/**
 * What the project has the machines and platforms do, on every page of a film: 生成中 N in the header while anything
 * runs, waits, is held or failed, and nothing otherwise. It opens the queue under it.
 */
import type { RunState } from '@picreation/kernel/shared/api'
import { onColab } from '@picreation/kernel/shared/calls/colab'
import { activeCut, activeEpisode, type OpenFilm } from '@picreation/kernel/shared/film'
import { followCut } from '@picreation/kernel/shared/followCut'
import { money, readImage } from '@picreation/kernel/shared/image'
import { useCallback, useEffect, useRef, useState } from 'react'
import * as act from '../actions'
import { api } from '../bridge'
import { useFailure, useRunStep } from '../canvas/hooks/useCheck'
import { madeCount, phaseOf, useQueuePlace, waiting } from '../canvas/RecipeBar'
import { useHover } from '../hover'
import * as icon from '../icons'
import { goTo } from '../pages'
import { place, Popover } from '../popover'
import { chooseShot, holds, useProjectSpent, useStore, type Store } from '../store'
import { Chip, CountBadge, Stat, Status, StatusDot } from '../ui/labels'
import { Meter, Ring } from '../ui/meters'
import { comingText, countRuns, isPaused, laneName, mayContinue, queueText } from './queue'

export function QueuePill({ store, film }: { store: Store; film: OpenFilm }) {
  const runs = useStore(store, (s) => s.runs)
  const nodes = useStore(store, (s) => s.doc.nodes)
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLSpanElement>(null)
  const close = useCallback(() => setOpen(false), [])
  // Runs of pictures that are gone are not shown anywhere, so they are not counted either.
  const list = [...runs.values()].filter((r) => nodes[r.node])
  // Emptied under the pointer, the queue stays until the pointer has left its rows, and this with it.
  if (!open && list.length === 0) return null
  const { running, queued, paused, failed, interrupted } = countRuns(list)
  const going = running + queued
  const [word, count] = going
    ? ['生成中', going]
    : paused
      ? ['已暂停', paused]
      : failed
        ? ['失败', failed]
        : interrupted
          ? ['已中断', interrupted]
          : ['队列', '']
  const done = list.reduce((sum, r) => sum + (r.state === 'running' ? r.progress : 0), 0)
  /** Its shot, where the page shows it; else its card, on the canvas. */
  const show = (id: string) => {
    const shot = readImage(store.state.doc.nodes[id])?.shotId
    const { workspace, doc, backend } = store.state
    const episode = activeEpisode(film)
    const here =
      (workspace === 'board' && episode.story.shots.some((s) => s.id === shot)) ||
      (workspace === 'edit' && followCut(doc, episode, activeCut(episode), backend).clips.some((c) => c.shotId === shot))
    if (shot && here) chooseShot(store, shot)
    else void goTo(store, { card: id })
  }
  const said = `${word} ${count}`.trim()
  const each = queueText(list)
  return (
    <span className="queue-pill" ref={root}>
      <button
        type="button"
        className={open ? 'home-nav-btn lit' : 'home-nav-btn'}
        aria-label={said}
        aria-description={each}
        aria-expanded={open}
        data-tip={open ? undefined : each}
        onClick={() => setOpen(!open)}
      >
        {going ? <Ring value={done} max={going} /> : <StatusDot tone={failed && !paused ? 'danger' : paused ? 'warn' : 'neutral'} />}
        <span className={going ? 'wide-word' : 'queue-word'}>{word}</span>
        {count && <span className="queue-count">{count}</span>}
        {failed > 0 && word !== '失败' && <CountBadge count={failed} tone="danger" />}
      </button>
      {open && (
        <Popover
          anchor={root}
          close={close}
          className="flyout wide queue-panel"
          where={({ top, bottom, right }, size, screen) =>
            place({ top, bottom, right, left: right - size.width }, size, screen, 'below', 'start', 6)
          }
        >
          <QueuePanel store={store} close={close} show={show} />
        </Popover>
      )}
    </span>
  )
}

/**
 * The queue: every run of the project's pictures, going, held or failed, what they cost, and what ends them. `show`
 * shows a row's picture.
 */
function QueuePanel({ store, close, show }: { store: Store; close: () => void; show(id: string): void }) {
  const runs = useStore(store, (s) => s.runs)
  const doc = useStore(store, (s) => s.doc)
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const list = [...runs.values()].filter((r) => doc.nodes[r.node])
  const spent = useProjectSpent(store)
  const backend = useStore(store, (s) => s.backend)
  const going = list.filter((r) => r.state !== 'failed')
  const server = useStore(store, (s) => s.server)
  const principal = useStore(store, (s) => s.principal)
  const paused = going.filter((r) => mayContinue({ doc, server, principal }, r))
  // Rows that tell what became of a run the app was closed on, each cleared by its ×, all of them at once here.
  const interrupted = list.filter((r) => r.state === 'failed' && r.interrupted)
  const { rows, held, hold } = useSteadyRows(list, (id) => readImage(doc.nodes[id])?.name)
  // A queue that empties while it shows has nothing left to show, so it closes, once the pointer has left its rows,
  // where a click would otherwise land on the page behind.
  useEffect(() => {
    if (list.length === 0 && !held) close()
  }, [list.length, held, close])
  return (
    // The rows name what the keyboard begins at, which the head's actions, above them, are not: those end every run.
    <>
      <div className="queue-head">
        <h3>队列</h3>
        {mayRun && (
          <span className="queue-actions">
            {paused.length > 0 && (
              <button className="link" onClick={() => void api.continueRuns(paused.map((r) => r.node)).catch(act.failed)}>
                继续全部
              </button>
            )}
            {interrupted.length > 1 && (
              <button className="link" onClick={() => void act.cancelRuns(interrupted)}>
                清除已中断
              </button>
            )}
            {(going.length > 1 || paused.length > 0) && (
              <button className="link" onClick={() => void act.cancelRuns(going)}>
                全部取消
              </button>
            )}
          </span>
        )}
      </div>
      <div className="queue-rows" {...hold}>
        {rows.map(({ run: r, ended, name }) =>
          ended ? (
            <EndedRow key={r.node} id={r.node} name={name} gone={!doc.nodes[r.node]} show={show} />
          ) : (
            <QueueRow key={r.node} store={store} run={r} mayRun={mayRun} mayContinue={paused.some((h) => h.node === r.node)} show={show} />
          ),
        )}
      </div>
      {list.length > 0 && (
        <p className="library-facts spent">
          <Stat label="进行中合计" mono>
            {comingText(list, doc.nodes, backend)}
          </Stat>
          <Stat label="本项目已花费" mono>
            {spent.length > 0 ? spent.map(money).join(' + ') : '未花费'}
          </Stat>
        </p>
      )}
    </>
  )
}

/** What a queue row calls a picture with no name, as the canvas's other lists do. */
const UNNAMED = '未命名'

/**
 * One run in the queue: its picture, what it does, as its card says it (`phaseOf`), how many pictures it makes, what it
 * costs, where it runs and its place in that place's queue, and the action that ends it. A failure says it as the card
 * does, naming the edit step it stopped on (`useFailure`); one on a step that still cannot run offers 编辑 on that step
 * in place of 重试, which would stop on it again. One on Google Colab offers none, as it was not of the card's recipe.
 */
function QueueRow({
  store,
  run: r,
  mayRun,
  mayContinue,
  show,
}: {
  store: Store
  run: RunState
  mayRun: boolean
  /** It was held after a restart, and this page may let it go. */
  mayContinue: boolean
  show(id: string): void
}) {
  const p = readImage(useStore(store, (s) => s.doc.nodes[r.node]))
  const step = useRunStep(store, r.node, r)
  const failure = useFailure(store, r.node, r)
  const queue = useQueuePlace(store, r.node)
  const place = laneName(
    r,
    useStore(store, (s) => s.backend),
    useStore(store, (s) => s.machines?.machines),
    useStore(store, (s) => s.server !== undefined),
  )
  const count = madeCount(r, p?.recipe?.count ?? 1)
  const text =
    r.state === 'failed'
      ? (failure?.line ?? r.message)
      : r.state === 'running' && !waiting(r)
        ? `${phaseOf(r, step)} ${Math.round(r.progress * 100)}%`
        : isPaused(r)
          ? '已暂停'
          : '排队中'
  const stopped = r.state === 'failed' && r.kind === 'steps' ? failure?.step : undefined
  const retry = r.state === 'failed' && !onColab(r) && !(stopped !== undefined && (failure?.stuck || failure?.checking))
  /** The step's editor is on the canvas. */
  const edit = async (step: string) => {
    if (await goTo(store, {})) store.set({ editNode: { node: r.node, step } })
  }
  // A run the app was closed on did not fail: no failure's colour or badge, and making it again is no retry.
  const bad = r.state === 'failed' && !r.interrupted
  return (
    <div className="run">
      <button className="link" data-first onClick={() => show(r.node)}>
        {p?.name || UNNAMED}
      </button>
      <span className={bad ? 'run-state bad' : 'run-state quiet'}>
        {count !== undefined && <Chip tip={`数量 ${count}`}>×{count}</Chip>}
        {bad && <Status tone="danger">失败</Status>}
        {text}
        {r.state === 'queued' && queue && <Chip tip={`排队位置：${queue.position}`}>第 {queue.position} 位</Chip>}
        {place && <Chip tip={`运行于：${place}`}>{place}</Chip>}
        {r.state !== 'failed' && r.cost && <Chip tone="warn">约 {money(r.cost)}</Chip>}
      </span>
      {/* Its action ends the row's first line, as every row's does, and the meter takes a line of its own under it. */}
      {mayRun && (
        <span className="run-actions">
          {stopped !== undefined && (
            <icon.IconButton label="编辑" small onClick={() => void edit(stopped)}>
              <icon.Pencil />
            </icon.IconButton>
          )}
          {retry && (
            <icon.IconButton label={bad ? '重试' : '重新生成'} small onClick={() => void act.run(store, [r.node])}>
              <icon.Again />
            </icon.IconButton>
          )}
          {mayContinue && (
            <icon.IconButton label="继续" small onClick={() => void api.continueRuns([r.node]).catch(act.failed)}>
              <icon.Play playing={false} />
            </icon.IconButton>
          )}
          {/* Cancelling a failed run forgets its failure, which takes it off the queue and out of the header's count. */}
          <icon.IconButton label={r.state === 'failed' ? '移除' : '取消'} small onClick={() => void api.cancel(r.node).catch(act.failed)}>
            {r.state === 'failed' ? <icon.Close size={16} /> : <icon.Stop />}
          </icon.IconButton>
        </span>
      )}
      {r.state === 'running' && !waiting(r) ? <Meter value={r.progress} progress /> : <span className="run-room" aria-hidden="true" />}
    </div>
  )
}

/**
 * The queue's rows, or while the pointer is over them (`hold`), the rows as they stood when it came, in that order: a
 * run that starts, fails or ends meanwhile keeps its row's place, an ended one as `ended`, with the name its picture had
 * (`nameOf` then), as one whose picture was deleted has none now, and new ones join at the end, so the row under the
 * pointer stays the one it was aimed at. Every row is as tall, its meter's line kept while it has none (QueueRow), so
 * one that starts grows by nothing. `held` while the pointer is there.
 */
function useSteadyRows(list: readonly RunState[], nameOf: (id: string) => string | undefined) {
  const [held, setHeld] = useState<readonly string[] | null>(null)
  // Each run as last seen, with its picture's name then: only those of the rows that show or are held.
  const last = useRef(new Map<string, { run: RunState; name: string | undefined }>())
  for (const r of list) last.current.set(r.node, { run: r, name: nameOf(r.node) })
  const joined = held && list.filter((r) => !held.includes(r.node))
  if (held && joined?.length) setHeld([...held, ...joined.map((r) => r.node)])
  const kept = new Set([...(held ?? []), ...list.map((r) => r.node)])
  for (const node of last.current.keys()) if (!kept.has(node)) last.current.delete(node)
  const now = new Map(list.map((r) => [r.node, r]))
  const rows = held
    ? held.flatMap((node) => {
        const seen = last.current.get(node)
        const run = now.get(node) ?? seen?.run
        return run ? [{ run, ended: !now.has(node), name: seen?.name }] : []
      })
    : list.map((run) => ({ run, ended: false, name: nameOf(run.node) }))
  const hold = useHover((on) => setHeld(on ? list.map((r) => r.node) : null))
  return { rows, held: held !== null, hold }
}

/**
 * A run that ended while the pointer was over the queue, in its row's place until the pointer leaves: its picture, by
 * the name `name` it had, and 已结束, with nothing to click where its actions were. The name shows the picture while it
 * is there, and once it is `gone`, as deleted, is only words.
 */
function EndedRow({ id, name, gone, show }: { id: string; name: string | undefined; gone: boolean; show(id: string): void }) {
  return (
    <div className="run">
      {gone ? (
        <span className="run-gone">{name || UNNAMED}</span>
      ) : (
        <button className="link" onClick={() => show(id)}>
          {name || UNNAMED}
        </button>
      )}
      <span className="run-state quiet">已结束</span>
      <span className="run-actions" />
      <span className="run-room" aria-hidden="true" />
    </div>
  )
}
