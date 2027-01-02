/**
 * What the project has the machines and platforms do, on every page of a film: 生成中 N in the header while anything
 * runs, waits, is held or failed, or a paid request is left for the person to see to (待确认, 有结果), and nothing
 * otherwise. It opens the queue under it.
 */
import { SETTLED, type OpenRequest, type RunState } from '@picreation/kernel/shared/api'
import { onColab } from '@picreation/kernel/shared/calls/colab'
import { activeCut, activeEpisode, type OpenFilm } from '@picreation/kernel/shared/film'
import { followCut } from '@picreation/kernel/shared/followCut'
import { emptyWords, money, readImage, titleAt } from '@picreation/kernel/shared/image'
import type { JobStatus } from '@picreation/plugin-api'
import { useCallback, useEffect, useRef, useState } from 'react'
import * as act from '../actions'
import { api } from '../bridge'
import { isUnanswered, RESTART, RESTART_TIP } from '../canvas/CardControls'
import { useAgainCosts, useFailure, useRunStep } from '../canvas/hooks/useCheck'
import { againWords, awayTip, madeCount, phaseOf, useQueuePlace, WaitAgain, waiting, waitText } from '../canvas/RecipeBar'
import { saidOf } from '../canvas/prices'
import { OrderedBy } from '../canvas/RunStatus'
import { useHover } from '../hover'
import * as icon from '../icons'
import { goTo } from '../pages'
import { place, Popover } from '../popover'
import { Said } from '../said'
import { chooseShot, holds, lostJob, ordersAgain, useProjectSpent, useStore, type Store } from '../store'
import { Chip, CountBadge, ORDERS_AGAIN, Stat, Status, StatusDot, Unavailable, type Tone } from '../ui/labels'
import { Meter, Ring } from '../ui/meters'
import { comingText, countRuns, isPaused, laneName, mayContinue, queueText } from './queue'

/** The runs of the pictures there, but for one that ended on a request listed below them: that request's row tells it. */
function useQueue(store: Store) {
  const runs = useStore(store, (s) => s.runs)
  const nodes = useStore(store, (s) => s.doc.nodes)
  const requests = useStore(store, (s) => s.openRequests)
  const told = new Set(requests.map((r) => r.id))
  const list = [...runs.values()].filter((r) => nodes[r.node] && !(r.state === 'failed' && told.has(r.request ?? '')))
  return { list, requests, empty: !list.length && !requests.length }
}

export function QueuePill({ store, film }: { store: Store; film: OpenFilm }) {
  const { list, requests, empty } = useQueue(store)
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLSpanElement>(null)
  const close = useCallback(() => setOpen(false), [])
  // Emptied under the pointer, the queue stays until the pointer has left its rows, and this with it.
  if (!open && empty) return null
  const { running, queued, paused, failed, interrupted } = countRuns(list)
  const going = running + queued
  const unsettled = requests.filter((r) => !SETTLED.has(r.status)).length
  const settled = requests.length - unsettled
  const [word, count, tone]: [string, number | '', Tone] = going
    ? ['生成中', going, 'neutral']
    : unsettled
      ? ['待确认', unsettled, 'warn']
      : paused
        ? ['已暂停', paused, 'warn']
        : failed
          ? ['失败', failed, 'danger']
          : interrupted
            ? ['已中断', interrupted, 'neutral']
            : settled
              ? ['有结果', settled, 'info']
              : ['队列', '', 'neutral']
  const done = list.reduce((sum, r) => sum + (r.state === 'running' ? r.progress : 0), 0)
  /** Its shot, where the page shows it; else its card, on the canvas. */
  const show = (id: string) => {
    const shot = readImage(store.state.doc.nodes[id])?.shotId
    const { workspace, doc, backend, home, place: at } = store.state
    const episode = activeEpisode(film)
    const here =
      (workspace === 'board' && episode.story.shots.some((s) => s.id === shot)) ||
      (workspace === 'edit' && followCut(doc, episode, activeCut(episode), backend).clips.some((c) => c.shotId === shot))
    if (shot && here && (home || at.place !== 'canvas')) goTo(store, { workspace, shot })
    else if (shot && here) chooseShot(store, shot)
    else goTo(store, { card: id })
  }
  const said = `${word} ${count}`.trim()
  const each = [queueText(list), unsettled && `${unsettled} 项待确认`, settled && `${settled} 项有结果`].filter(Boolean).join('，')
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
        {going ? <Ring value={done} max={going} /> : <StatusDot tone={tone} />}
        <span className={going ? 'wide-word' : 'queue-word'}>{word}</span>
        {count && <span className="queue-count">{count}</span>}
        {unsettled > 0 && word !== '待确认' && <CountBadge count={unsettled} tone="warn" />}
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
 * The queue: every run of the project's pictures, going, held or failed, what they cost, and what ends them, then the
 * paid requests whose run is over. `show` shows a row's picture.
 */
function QueuePanel({ store, close, show }: { store: Store; close: () => void; show(id: string): void }) {
  const { list, requests, empty } = useQueue(store)
  const doc = useStore(store, (s) => s.doc)
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const spent = useProjectSpent(store)
  const unsure = requests.some((r) => !SETTLED.has(r.status) && !r.unfetched && r.empty !== 'charged')
  const backend = useStore(store, (s) => s.backend)
  const going = list.filter((r) => r.state !== 'failed')
  const server = useStore(store, (s) => s.server)
  const principal = useStore(store, (s) => s.principal)
  const paused = going.filter((r) => mayContinue({ doc, server, principal }, r))
  // Rows that tell what became of a run the app was closed on, each cleared by its ×, all of them at once here.
  const interrupted = list.filter((r) => r.state === 'failed' && r.interrupted)
  const { rows, held, hold } = useSteadyRows(list, (id) => titleAt(doc, id))
  // A queue that empties while it shows has nothing left to show, so it closes, once the pointer has left its rows,
  // where a click would otherwise land on the page behind.
  useEffect(() => {
    if (empty && !held) close()
  }, [empty, held, close])
  return (
    // The rows name what the keyboard begins at, which the head's actions, above them, are not: those end every run.
    <>
      <div className="queue-head">
        <h3>队列</h3>
        {mayRun && (
          <span className="queue-actions">
            {paused.length > 0 && (
              <button
                className="link"
                onClick={() =>
                  void act.continueRuns(
                    store,
                    paused.map((r) => r.node),
                    saidOf(...paused),
                  )
                }
              >
                继续全部
              </button>
            )}
            {interrupted.length > 1 && (
              <button className="link" onClick={() => void act.cancelRuns(store, interrupted)}>
                清除已中断
              </button>
            )}
            {(going.length > 1 || paused.length > 0) && (
              <button className="link" onClick={() => void act.cancelRuns(store, going)}>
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
        {requests.map((request) => (
          <RequestRow key={request.id} store={store} request={request} mayRun={mayRun} show={show} />
        ))}
      </div>
      {list.length > 0 && (
        <p className="library-facts spent">
          <Stat label="进行中合计" mono>
            {comingText(list, doc.nodes, backend)}
          </Stat>
          <Stat label="本项目已花费" mono>
            {spent.length > 0 ? spent.map(money).join(' + ') : unsure ? '待确认' : '未花费'}
          </Stat>
        </p>
      )}
    </>
  )
}

const requestTime = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })

/** What is known of `request`: its state, and what that means for its money; `picture` is the name of its card, if there. */
function requestText(
  { status, platform, title, unfetched, missing, empty, cost }: OpenRequest,
  picture: string | undefined,
): { state: string; tone: Tone; text: string } {
  const at = platform ? `「${platform}」` : '平台'
  if (empty) return { state: '没有结果', tone: 'warn', text: emptyWords(platform, empty === 'charged', cost) }
  if (unfetched) return { state: '结果未保存', tone: 'warn', text: '任务已完成并计费，结果还没有保存到项目' }
  switch (status) {
    case 'unknown':
      if (missing) return { state: '找不到任务', tone: 'warn', text: `${at}已找不到这个任务，可能已经计费` }
      return { state: '状态未知', tone: 'warn', text: `不确定${at}是否收到了这次请求，可能会计费` }
    case 'lost':
      return { state: '连接中断', tone: 'warn', text: `与${at}的连接中断，任务可能已经完成并计费` }
    case 'cancelling':
      return { state: '正在取消', tone: 'warn', text: `正在等待${at}确认取消` }
    case 'stopped':
      return { state: '取消未确认', tone: 'warn', text: `已停止等待，${at}上的任务可能仍会计费` }
    case 'made':
      return { state: '已完成', tone: 'info', text: `任务已完成并计费，再次运行「${title}」时直接使用结果` }
    case 'completed':
      return {
        state: '已完成',
        tone: 'info',
        text: picture === undefined ? '任务已完成并计费，结果在已删除的卡片上' : `任务已完成并计费，结果已保存到「${picture}」`,
      }
    case 'expired':
      return { state: '结果已过期', tone: 'warn', text: '任务已完成并计费，但结果已无法取回' }
    case 'failed':
      return { state: '任务失败', tone: 'neutral', text: `${at}上的任务失败，没有生成结果` }
  }
}

/**
 * A request that cost money, or may, and whose run is over: what is known of it, and the one way on. A job its platform
 * has is waited for again, at no cost; else the platform is asked about it, where it can be, or its own page of jobs
 * opens. Taking it off the list only forgets it: nothing is cancelled at the platform.
 */
function RequestRow({ store, request: r, mayRun, show }: { store: Store; request: OpenRequest; mayRun: boolean; show(id: string): void }) {
  const title = useStore(store, (s) => (r.node === undefined ? undefined : titleAt(s.doc, r.node)))
  const name = title === undefined ? undefined : title || UNNAMED
  // Its run, while its picture is as that was, says why it ended, and can be made anew.
  const run = useStore(store, (s) => (r.node === undefined ? undefined : s.runs.get(r.node)))
  const ended = run?.state === 'failed' && run.request === r.id ? run : undefined
  const failure = useFailure(store, r.node ?? '', ended)
  const again = useAgainCosts(store, ended, failure)
  const [asked, setAsked] = useState<JobStatus | 'asking' | null>(null)
  const { state, tone, text } = requestText(r, name)
  const ask = async () => {
    setAsked('asking')
    setAsked(
      await api.checkRequest(r.id).catch((error: unknown) => {
        act.failed(error)
        return null
      }),
    )
  }
  const open = !SETTLED.has(r.status) && r.status !== 'cancelling'
  return (
    <div className="run">
      {name !== undefined && r.node !== undefined ? (
        <button className="link" data-first onClick={() => show(r.node ?? '')}>
          {name}
        </button>
      ) : (
        <span className="run-gone">{r.node === undefined ? r.title : '已删除的图片'}</span>
      )}
      <span className="run-state">
        <Status tone={tone}>{state}</Status>
        {r.node !== undefined && <Chip tip={`任务：${r.title}`}>{r.title}</Chip>}
        {r.platform && <Chip tip={`平台：${r.platform}`}>{r.platform}</Chip>}
        {r.by !== undefined && <Chip tip={`${r.by} 已不在这个项目中`}>由 {r.by} 提交</Chip>}
        <Chip tip={`时间：${requestTime.format(r.at)}`}>{requestTime.format(r.at)}</Chip>
        {open && !r.unfetched && r.empty !== 'charged' && <Chip tone="warn">{r.cost ? `约 ${money(r.cost)}` : '价格未知'}</Chip>}
      </span>
      {mayRun && (
        <span className="run-actions">
          {r.unsaved && (
            <button className="link" onClick={() => void api.saveRequests().catch(act.failed)}>
              重新保存
            </button>
          )}
          {r.reconnects ? (
            <WaitAgain lost={r} look="link" />
          ) : r.checkable && r.away ? (
            <Unavailable look="link" reason="off" why={awayTip(r)}>
              查询平台
            </Unavailable>
          ) : r.checkable ? (
            <button className="link" disabled={asked === 'asking'} onClick={() => void ask()}>
              查询平台
            </button>
          ) : (
            open &&
            r.page && (
              <a className="link" href={r.page} target="_blank" rel="noreferrer">
                打开平台
              </a>
            )
          )}
          {r.status === 'unknown' && ended && (
            <button
              className="link"
              data-tip={ORDERS_AGAIN}
              onClick={() =>
                void (ended.kind === 'steps'
                  ? act.retrySteps(store, ended, failure?.places)
                  : act.runAnew(store, ended.node, again?.said[ended.node]))
              }
            >
              {againWords(ended, again, undefined, '重新生成')}
            </button>
          )}
          {r.status === 'completed' && name !== undefined && (
            <button className="link" onClick={() => show(r.node ?? '')}>
              查看
            </button>
          )}
          {r.status !== 'cancelling' && (
            <button
              className="link"
              {...(open && { 'data-tip': '不会取消平台上的任务' })}
              onClick={() => void api.dismissRequest(r.id).catch(act.failed)}
            >
              移出列表
            </button>
          )}
        </span>
      )}
      <span className="run-request-text">
        {[
          ended?.message ?? text,
          r.unsaved && '这条记录还没有保存，重新保存后再关闭项目',
          asked === 'asking' && '正在查询平台',
          asked === 'running' && r.checkable && '刚刚查询，平台仍在运行这个任务',
          asked === 'completed' && r.homeless && '任务已完成并计费，撤销删除后可以取回结果',
          asked === 'unknown' && r.checkable && '刚刚查询，平台没有给出任务状态',
        ]
          .filter(Boolean)
          .join('。')}
      </span>
    </div>
  )
}

/** What a queue row calls a picture with no name, as the canvas's other lists do. */
const UNNAMED = '未命名'

/**
 * One run in the queue: its picture, what it does, as its card says it (`phaseOf`), how many pictures it makes, what it
 * costs, where it runs and its place in that place's queue, and the action that ends it. A failure says it as the card
 * does, naming the edit step it stopped on (`useFailure`); one on a step that still cannot run offers 编辑 on that step
 * in place of 重试, which would stop on it again. With a job of its picture lost, 重新连接 waits for that. One on Google
 * Colab offers none, as it was not of the card's recipe.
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
  const title = useStore(store, (s) => titleAt(s.doc, r.node))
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
        ? (r.waits?.why ?? (isUnanswered(r) ? phaseOf(r) : `${phaseOf(r, step)} ${Math.round(r.progress * 100)}%`))
        : isPaused(r)
          ? '已暂停'
          : waitText(r)
  const stopped = r.state === 'failed' && r.kind === 'steps' ? failure?.step : undefined
  const lost = useStore(store, (s) => (r.state === 'failed' && !onColab(r) ? lostJob(s, r.node, r.kind) : undefined))
  const retry = r.state === 'failed' && !lost && !onColab(r) && !(stopped !== undefined && (failure?.stuck || failure?.checking))
  const again = useAgainCosts(store, retry ? r : undefined, failure)
  const orders = useStore(store, (s) => ordersAgain(s, r))
  /** The picture's page is on the canvas. */
  const edit = (step: string) => goTo(store, { edit: { node: r.node, state: step } })
  // A run the app was closed on did not fail: no failure's colour or badge, and making it again is no retry.
  const bad = r.state === 'failed' && !r.interrupted
  return (
    <div className="run">
      <button className="link" data-first onClick={() => show(r.node)}>
        {title || UNNAMED}
      </button>
      <span className={bad ? 'run-state bad' : 'run-state quiet'}>
        {count !== undefined && <Chip tip={`数量 ${count}`}>×{count}</Chip>}
        {bad && <Status tone="danger">失败</Status>}
        {text}
        <OrderedBy store={store} run={r} />
        {r.state === 'queued' && queue && <Chip tip={`排队位置：${queue.position}`}>第 {queue.position} 位</Chip>}
        {place && <Chip tip={`运行于：${place}`}>{place}</Chip>}
        {r.state !== 'failed' && r.cost && <Chip tone="warn">约 {money(r.cost)}</Chip>}
        {r.state !== 'failed' && r.unpriced && <Chip tone="warn">价格未知</Chip>}
      </span>
      {/* Its action ends the row's first line, as every row's does, and the meter takes a line of its own under it. */}
      {mayRun && (
        <span className="run-actions">
          {stopped !== undefined && (
            <icon.IconButton label="编辑" small onClick={() => edit(stopped)}>
              <icon.Pencil />
            </icon.IconButton>
          )}
          {lost && <WaitAgain lost={lost} look="link" />}
          {retry && (
            <icon.IconButton
              label={`${againWords(r, again, p?.recipe ?? undefined, bad || r.partial ? undefined : r.kind === 'steps' && !orders ? '继续' : '重新生成')}${orders ? `：${ORDERS_AGAIN}` : ''}`}
              small
              onClick={() =>
                void (r.kind === 'steps' ? act.retrySteps(store, r, failure?.places) : act.retryPicture(store, r, again?.said ?? {}))
              }
            >
              <icon.Again />
            </icon.IconButton>
          )}
          {mayContinue && (
            <icon.IconButton label="继续" small onClick={() => void act.continueRuns(store, [r.node], saidOf(r))}>
              <icon.Play playing={false} />
            </icon.IconButton>
          )}
          {isUnanswered(r) && (
            <icon.IconButton label={`${RESTART}：${RESTART_TIP}`} small onClick={act.restartEngine}>
              <icon.Again />
            </icon.IconButton>
          )}
          {/* Cancelling a failed run forgets its failure, which takes it off the queue and out of the header's count. */}
          <icon.IconButton
            label={r.state === 'failed' ? '移除' : r.state === 'running' && r.stopping ? '正在停止' : '取消'}
            small
            disabled={r.state === 'running' && !!r.stopping}
            onClick={() => (r.state === 'running' ? act.stopRun(store, r.node) : void api.cancel(r.node).catch(act.failed))}
          >
            {r.state === 'failed' ? <icon.Close size={16} /> : <icon.Stop />}
          </icon.IconButton>
        </span>
      )}
      {r.state === 'failed' && r.detail && <Said text={r.detail} />}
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
