import { equal } from '@picreation/core'
import type { AgentRecovery } from '@picreation/kernel/shared/agent'
import { activeCut, activeEpisode, openFilm, readFilm } from '@picreation/kernel/shared/film'
import { money } from '@picreation/kernel/shared/image'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { wordsOf } from '../../shared/failure'
import * as act from '../actions'
import { api } from '../bridge'
import { reportBeforePrompt } from '../canvas/viewReport'
import { finishModel, sendPlan } from '../film/finishJob'
import * as icon from '../icons'
import { dateTime } from '../labels'
import { jump, placeAt } from '../places/places'
import { place, Popover } from '../popover'
import { holds, useStore, type Store } from '../store'
import { BUSY, runningTurn } from './conversation'
import { pageTurn, showCutStep } from './follow'

const materials =
  '请按本项目当前集的剧本做成短片。先核对分镜，缺的镜头从剧本拆出。逐镜检查已有素材和正在生成的任务，优先复用，不重复下单。' +
  '用项目现有的可用模型补齐缺少的画面、对白配音、环境声和拟音。先列出制作计划、每项模型和费用、总预算，等我确认后再生成。' +
  '完成后把画面和声音排进当前剪辑版本，检查同步、剪辑和成片，告诉我还有哪些问题。'

interface Props {
  store: Store
  onStarted(): void
}

type Mode = 'recovery' | 'materials'

/** The preview a button of `anchor` opens, new each time it is looked at again. */
function TaskMenu({
  anchor,
  below,
  ...rest
}: Props & { mode: Mode; anchor: RefObject<HTMLElement | null>; below: boolean; count?(value: number): void; close(): void }) {
  const [version, setVersion] = useState({ number: 0, selected: '' })
  return (
    <Popover
      anchor={anchor}
      where={(at, menu, screen) => place(at, menu, screen, below ? 'below' : 'above', 'center', 8)}
      className="menu agent-task-menu"
      close={rest.close}
    >
      <TaskPreview
        key={version.number}
        {...rest}
        selected={version.selected}
        refresh={(selected = '') => setVersion((value) => ({ number: value.number + 1, selected }))}
      />
    </Popover>
  )
}

/** Only the count lives in the dock. Never put a private instruction in a tip, or reuse a ticket from an earlier preview. */
export function TaskActions({ store, folded, film, onStarted }: Props & { folded: boolean; film: boolean }) {
  const [count, setCount] = useState<number | string>(0)
  const [isOpen, show] = useState(false)
  const waiting = useRef<HTMLSpanElement>(null)
  const sending = useStore(store, (s) => !!s.agentSending)
  const documentId = useStore(store, (s) => s.documentId)
  useEffect(() => {
    let listening = true
    void api.agentRecoveries(documentId).then(
      (tasks) => {
        if (listening) setCount(tasks.length)
      },
      (error: unknown) => {
        if (listening) setCount(wordsOf(error, '无法读取中断任务').message)
      },
    )
    return () => {
      listening = false
    }
  }, [store, documentId])
  if (!count && !isOpen) return null
  const actions = (
    <>
      <span ref={waiting} role="status">
        <button
          type="button"
          className="agent-changes-link"
          data-pending="true"
          data-tip={typeof count === 'string' ? count : '查看进度和费用，确认后再续作'}
          aria-label="查看中断任务"
          aria-description={typeof count === 'string' ? count : `${count} 个任务待续作`}
          aria-expanded={isOpen}
          aria-haspopup="dialog"
          disabled={sending}
          onClick={() => show(!isOpen)}
        >
          <icon.Clock />
          {typeof count === 'string' ? '中断任务读取失败 · 重试' : count ? `${count} 个任务待续作` : '中断任务'}
        </button>
      </span>
      {isOpen && (
        <TaskMenu
          store={store}
          mode="recovery"
          anchor={waiting}
          below={film}
          onStarted={onStarted}
          count={setCount}
          close={() => show(false)}
        />
      )}
    </>
  )
  return folded ? <div className="agent-line folded">{actions}</div> : actions
}

/** Asks 小派 to plan all that the script of the open episode still lacks, once there is a script or a shot. */
export function Materials({ store, onStarted }: Props) {
  const [isOpen, show] = useState(false)
  const anchor = useRef<HTMLSpanElement>(null)
  const sending = useStore(store, (s) => !!s.agentSending)
  const opened = useStore(store, (s) => s.opened)
  const nodes = useStore(store, (s) => (holds(s, 'run') ? s.doc.nodes : undefined))
  const canPlan = useMemo(() => {
    if (!nodes) return false
    const { story } = activeEpisode(openFilm(readFilm(nodes).film, opened))
    return story.shots.length > 0 || !!story.script.trim()
  }, [nodes, opened])
  if (!canPlan) return null
  return (
    <>
      <span ref={anchor} className="agent-materials">
        <button
          type="button"
          data-tip="先预览请求，不会直接生成素材"
          aria-expanded={isOpen}
          aria-haspopup="dialog"
          disabled={sending}
          onClick={() => show(!isOpen)}
        >
          <icon.Film />
          从剧本备齐素材
        </button>
      </span>
      {isOpen && <TaskMenu store={store} mode="materials" anchor={anchor} below onStarted={onStarted} close={() => show(false)} />}
    </>
  )
}

function preview(store: Store) {
  const { documentId, principal, rev, opened, workspace, agentReview, doc } = store.state
  const film = openFilm(readFilm(doc.nodes).film, opened)
  return { documentId, principal, rev, opened, workspace, agentReview, film, connection: store.cuts, model: finishModel(store.state) }
}

function TaskPreview({
  store,
  mode,
  onStarted,
  count,
  selected,
  refresh,
  close,
}: Props & {
  mode: Mode
  count?(value: number): void
  selected: string
  refresh(id?: string): void
  close(): void
}) {
  const [view] = useState(() => preview(store))
  const [tasks, setTasks] = useState<AgentRecovery[]>()
  const [index, select] = useState(0)
  const [dropping, discard] = useState(false)
  const [error, fail] = useState('')
  const active = useRef(false)
  const { documentId, principal, rev, film, model } = view
  const episode = activeEpisode(film)
  const planning = mode === 'materials'
  const item = tasks?.[index]
  const task = item?.unreadable ? undefined : item
  const target = task?.target
  const original = target && film.episodes.find((item) => item.id === target.episodeId)
  const cut = original?.cuts.find((item) => item.id === target?.cutId)
  const different = target && (target.episodeId !== episode.id || target.cutId !== episode.activeCut)
  const changeModel = !model || (task && (task.provider !== model.provider || task.model !== model.model))
  const sending = useStore(store, (s) => !!s.agentSending)
  /** Of another window, as this line is not drawn while the page's own goes on. */
  const busy = useStore(store, (s) => !!runningTurn(s))
  const sameSession = () => {
    const s = store.state
    return (
      s.online &&
      !s.closed &&
      !s.paused &&
      !s.signedOut &&
      s.documentId === documentId &&
      s.principal === principal &&
      store.cuts === view.connection &&
      holds(s, 'edit')
    )
  }
  const current = () => {
    const s = store.state
    return (
      sameSession() &&
      s.rev === rev &&
      s.opened === view.opened &&
      s.workspace === view.workspace &&
      !s.home &&
      !s.exportDialog &&
      s.place.place === 'canvas' &&
      (!planning || (s.agentReview === view.agentReview && holds(s, 'run'))) &&
      equal(finishModel(s), model)
    )
  }
  const stale = useStore(store, () => !current())
  useLayoutEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  useEffect(() => {
    if (planning) return
    const load = async () => {
      await reportBeforePrompt(store)
      if (!active.current) return
      const items = await api.agentRecoveries(documentId)
      if (!active.current) return
      setTasks(items)
      if (selected)
        select(
          Math.max(
            0,
            items.findIndex((item) => item.id === selected),
          ),
        )
      count?.(items.length)
    }
    void load().catch((error: unknown) => {
      if (active.current) fail(wordsOf(error, '无法读取中断任务').message)
    })
  }, [store, documentId, planning, count, selected])

  const decide = async () => {
    if (!tasks || !item || store.state.agentSending || runningTurn(store.state) || !current()) return
    const request = Symbol()
    const followPrompt = {}
    store.set({ agentSending: request })
    try {
      if (dropping) {
        await api.agentDiscard(documentId, item.id)
        if (active.current && sameSession()) {
          count?.(tasks.length - 1)
          if (tasks.length > 1) refresh()
          else close()
        }
        return
      }
      if (!task || changeModel || different || task.stopped) return
      if (!(await act.allSaved('发送')) || !active.current || !current()) return
      await reportBeforePrompt(store)
      if (!active.current || !current() || store.state.agentSending !== request) return
      if (runningTurn(store.state)) return fail(BUSY)
      // Capture writes that arrive before the resume acknowledgement, just as a fresh prompt does.
      store.set({ followPrompt, agentEdit: null })
      const { turn } = await api.agentResume(documentId, task.id)
      // The turn may already be running or finished, unmounting this notice before the reply arrives.
      if (store.state.agentSending !== request || !sameSession()) return
      const s = store.state
      const started = pageTurn(s) ?? s.agent?.receipts.find((receipt) => receipt.turn === turn)
      const following = s.followPrompt === followPrompt && s.agentManual !== turn
      if (following && target && current() && view.workspace !== 'edit' && !started?.step && !started?.desk?.pending)
        showCutStep(store, { ...target, rev, frame: 0 })
      onStarted()
      const entry = { turn, text: task.instruction ?? task.label, resumed: true as const }
      store.set({
        agentPrompts: [entry, ...store.state.agentPrompts],
        openAgent: true,
        ...(following ? { followPrompt: { turn } } : { agentManual: turn, agentSeek: null }),
      })
      if (active.current) {
        count?.(tasks.length - 1)
        close()
      }
    } catch (error) {
      if (!sameSession()) return
      if (active.current) fail(wordsOf(error, dropping ? '无法放弃续作' : '无法确认续作状态，请先查阅任务').message)
      else act.failed(error)
    } finally {
      if (store.state.agentSending === request)
        store.set({ agentSending: null, ...(store.state.followPrompt === followPrompt && { followPrompt: null }) })
    }
  }
  const ask = async () => {
    if (!model || store.state.agentSending || !current()) return
    try {
      await sendPlan(store, materials, 'generate', () => {
        if (!active.current || !current()) throw new Error('项目或模型已变更，请重新查看请求')
      })
      if (sameSession()) onStarted()
      close()
    } catch (error) {
      if (active.current && sameSession()) fail(wordsOf(error, '无法确认发送状态，请先查看小派的进度').message)
    }
  }
  const title = planning ? '素材制作请求' : '中断任务'
  return (
    <section className="agent-task" role="dialog" aria-label={title}>
      <header>
        <strong tabIndex={-1} data-first>
          {title}
        </strong>
        {tasks && tasks.length > 1 && (
          <>
            <button type="button" className="link" disabled={!index || sending || dropping} onClick={() => select(index - 1)}>
              上一项
            </button>
            {index + 1} / {tasks.length}
            <button
              type="button"
              className="link"
              disabled={index === tasks.length - 1 || sending || dropping}
              onClick={() => select(index + 1)}
            >
              下一项
            </button>
          </>
        )}
        <icon.IconButton label="关闭预览" onClick={close}>
          <icon.Close size={14} />
        </icon.IconButton>
      </header>
      {error || stale ? (
        <>
          <p role="alert">{error || '项目、剪辑或模型设置已变更，请重新确认。'}</p>
          <button type="button" className="link" disabled={sending} onClick={() => refresh()}>
            重新查看
          </button>
        </>
      ) : !planning && !item ? (
        <p role="status">{tasks ? '已没有待续作的任务。' : '正在核对中断任务…'}</p>
      ) : (
        <>
          {item?.unreadable ? (
            <>
              <strong>{item.label}</strong>
              <p role="status">{item.stopped}</p>
            </>
          ) : task ? (
            <>
              <strong>{task.label}</strong>
              <span className="quiet">
                {dateTime(task.at)} · {task.review ? '剪辑先审后改' : '直接应用剪辑'}
              </span>
              {task.instruction && task.instruction !== task.label && (
                <details key={task.id}>
                  <summary>查看任务原文</summary>
                  <p className="agent-task-text" tabIndex={0}>
                    {task.instruction}
                  </p>
                </details>
              )}
              {target && (
                <div>
                  {cut && original ? `${original.name} · ${cut.name}` : '原剪辑版本已不存在'}
                  {cut && (different || view.workspace !== 'edit') && (
                    <button
                      type="button"
                      className="link"
                      disabled={sending}
                      onClick={() => {
                        if (current()) showCutStep(store, { ...target, rev, frame: 0 }, () => refresh(task.id))
                      }}
                    >
                      查看原剪辑
                    </button>
                  )}
                </div>
              )}
              <p className="agent-task-text">{task.completed.length ? `已完成：${task.completed.join('、')}` : '还没有完成的步骤'}</p>
              {task.interrupted && <p>中断时：{task.interrupted}</p>}
              <p className="agent-task-next">{task.changed && '项目已变更。'}小派会先核对已有结果，再继续未完成的步骤。</p>
            </>
          ) : (
            <>
              <strong>
                {episode.name} · {activeCut(episode).name}
              </strong>
              <p>{materials}</p>
              <p className="agent-task-next">沿用小派的对话上下文，允许读取项目剧本、分镜和素材信息。</p>
            </>
          )}
          {dropping ? (
            <p role="alert">
              {item?.unreadable ? '只移除这条记录，不改动项目。' : '放弃后不能从这里续作。保留已完成的改动，不会取消已提交的生成。'}
            </p>
          ) : (
            !item?.unreadable && (
              <>
                {task?.stopped && <p role="status">{task.stopped}</p>}
                {changeModel || !model ? (
                  <p>
                    {task ? `续作需要 ${task.provider} · ${task.model}` : '请先登录并选择对话模型'}
                    {holds(store.state, 'own') && (
                      <button type="button" className="link" onClick={() => jump(store, placeAt('agent'))}>
                        去设置
                      </button>
                    )}
                  </p>
                ) : (
                  <p>
                    {task ? '将原任务和进度发送给' : '将请求发送给'} {model.name}（{model.provider}）· {model.model}。
                    {model.billing === 'plan'
                      ? `对话使用账号套餐，本轮上限 ${money(model.cap)}。`
                      : `对话按用量计费，本轮达到 ${money(model.cap)} 后停止，最后一次请求可能超出上限。`}
                  </p>
                )}
                {task && <p>{task.blockedSpend ? '本轮可取回已有结果、剪辑和导出，不能发起新的生成。' : '付费生成需重新确认预算。'}</p>}
              </>
            )
          )}
          <footer>
            {item && (
              <button type="button" className="link" disabled={sending} onClick={() => discard(!dropping)}>
                {dropping ? '返回' : '放弃续作'}
              </button>
            )}
            {(dropping || !item?.unreadable) && (
              <button
                type="button"
                className={dropping ? 'btn small' : 'btn small primary'}
                disabled={sending || (!planning && busy) || (!dropping && !!(task?.stopped || different || changeModel))}
                data-tip={!planning && busy ? BUSY : undefined}
                onClick={() => void (planning ? ask() : decide())}
              >
                {sending ? '正在处理…' : planning ? '发送备料请求' : dropping ? '确认放弃' : '确认续作'}
              </button>
            )}
          </footer>
        </>
      )}
    </section>
  )
}
