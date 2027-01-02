/**
 * A start asked for where nothing can make a picture: the menu a run button opens then (StartMenu), and how the start
 * comes along on the new picture's card (StartProgress).
 */
import { runnableModels } from '@picreation/kernel/shared/image'
import type { RefObject } from 'react'
import { wordsOf } from '../../shared/failure'
import { api } from '../bridge'
import { RunMenu } from '../canvas/controls'
import { useOwnStart } from '../chrome/settings/Components'
import { bytes, Pace } from '../chrome/settings/primitives'
import { jump, placeAt } from '../places/places'
import { Said } from '../said'
import { forStarter } from '../state/workspace'
import { useStore, type AwaitedStart, type Store } from '../store'
import { Stat, stateTip, Status } from '../ui/labels'
import { Meter } from '../ui/meters'
import { checkRoom, localTransfer, mayDownload, planTransfer, startupProblem } from './downloads'
import { fetchStart, StartWays, type StartAsk } from './paths'

/**
 * The run button's menu while nothing at all can run: the ways to start, as the empty canvas offers them, so the person
 * starts where they asked instead of being sent to 引擎与平台. `started` hears a start asked for here, and the menu
 * closes.
 */
export function StartMenu({
  store,
  anchor,
  shown,
  started,
}: {
  store: Store
  anchor: RefObject<HTMLElement | null>
  shown: readonly [boolean, (open: boolean) => void]
  started?: (ask: StartAsk) => void
}) {
  return (
    <RunMenu anchor={anchor} shown={shown} menuClass="start-menu">
      {(close) => (
        <StartWays
          store={store}
          started={(ask) => {
            started?.(ask)
            close()
          }}
        />
      )}
    </RunMenu>
  )
}

/** Counts the starts asked for (`AwaitedStart.ask`). */
let asks = 0

/**
 * Has the new picture being written wait on the start `ask` asked for (`State.awaitingStart`), in place of any start
 * asked for before: its card shows the start come along, and the kernel's answer to the ask marks it, unless a later ask
 * took its place meanwhile. `picture` and `runsWith` are those of the start asked for again on a picture's card.
 */
export function awaitStart(store: Store, { call, ...start }: StartAsk & Pick<AwaitedStart, 'picture' | 'runsWith'>): void {
  const ask = ++asks
  const plan = start.plan
  const earlier: string[] = []
  if (plan) {
    for (const group of store.state.downloads.downloads) {
      if (!forStarter(group, plan) || group.state !== 'cancelled' || group.cancelPending) continue
      earlier.push(group.id)
      for (const part of group.parts) if (part.id !== group.id && part.state === 'cancelled') earlier.push(part.id)
    }
  }
  store.set({ awaitingStart: { ask, call: 'asking', ...start, ...(earlier.length && { earlier }) } })
  const answered = (answer: Pick<AwaitedStart, 'call' | 'refused'>) => {
    const now = store.state.awaitingStart
    if (now?.ask === ask) store.set({ awaitingStart: { ...now, ...answer } })
  }
  void call.then(
    () => answered({ call: 'taken' }),
    (error: unknown) => answered({ call: 'failed', refused: wordsOf(error) }),
  )
}

/**
 * How the start a new picture waits on (`State.awaitingStart`) comes along, in place of its empty picture: the
 * download, with how much of it has come, how long it still takes and how fast it comes, as 下载 has them; then the
 * engine's install; then 就绪 once a model can run. A start the kernel refused and a part that failed say why, with 重试,
 * which asks for the start again: what has come of it stays. A download paused or cancelled in 下载 says so. With
 * nothing left to come or to build, the engine is taking up what came, unless it failed, which its tip says why.
 */
export function StartProgress({ store }: { store: Store }) {
  const asked = useStore(store, (s) => s.awaitingStart)
  const own = useOwnStart(store)
  const downloads = useStore(store, (s) => s.downloads.downloads)
  const envs = useStore(store, (s) => s.envs)
  const ready = useStore(store, (s) => runnableModels(s.backend).length > 0)
  const backends = useStore(store, (s) => s.backend.backends)
  // A plan's files, as the kernel tags them with its id, or the recommended start's parts, as its engine fetches them.
  const plan = asked?.plan
  const allowed = useStore(store, mayDownload)
  const start = plan === undefined && own?.model && own.backend.id === asked?.backend ? own : undefined
  const env = envs.find((e) => e.plugin === asked?.env?.plugin && e.id === asked.env.id)
  const transfer = asked?.cancellation
    ? { state: 'cancelled' as const }
    : plan !== undefined
      ? planTransfer(plan, downloads, env, undefined, asked?.earlier)
      : start && localTransfer(start)
  const lost = transfer?.state === 'failed' ? transfer : undefined
  const at = backends.find((b) => b.id === asked?.backend)
  const problem = useStore(store, (s) => startupProblem(s, at))
  const moving = transfer?.state === 'downloading' || transfer?.state === 'installing' ? transfer : undefined
  const refused = asked?.call === 'failed' ? asked.refused : undefined
  const step =
    transfer?.state === 'cancelled'
      ? { word: '已取消', tone: 'neutral' as const }
      : ready
        ? { word: '就绪', tone: 'ok' as const }
        : transfer?.state === 'paused'
          ? { word: '已暂停', tone: 'warn' as const }
          : moving
            ? { word: moving.state === 'downloading' ? '下载中' : '安装中', tone: 'info' as const, ...moving }
            : asked?.call === 'asking'
              ? { word: '下载中', tone: 'info' as const }
              : lost || refused
                ? {
                    word: lost?.word ?? '下载失败',
                    tone: 'danger' as const,
                    why: { problem: refused?.message ?? lost?.problem, detail: refused?.detail ?? lost?.detail },
                  }
                : problem
                  ? { word: '安装失败', tone: 'danger' as const, tip: stateTip('安装失败', problem) }
                  : { word: '安装中', tone: 'info' as const }
  const fraction = 'fraction' in step ? step.fraction : undefined
  const pace = 'pace' in step ? step.pace : undefined
  const why = 'why' in step ? step.why : undefined
  // Only a request rejected before it queued anything needs a new start. Never re-submit a plan to retry a file.
  const fetch = lost
    ? async () => {
        if (lost.size) await checkRoom(lost.size)
        if (mayDownload(store.state)) await lost.retry(store.state)
      }
    : refused && !transfer
      ? plan !== undefined
        ? () => api.startStarter(plan)
        : start && (() => fetchStart(start))
      : undefined
  const again = (call: Promise<unknown>) => {
    if (!asked) return
    const { ask: _, call: __, refused: ___, ...same } = asked
    awaitStart(store, { ...same, call })
  }
  // A step whose share is known is its bar, named by the step with the share beside it; any other is its state.
  return (
    <div className="draft-start" role="status">
      {fraction === undefined ? (
        <Status tone={step.tone} tip={'tip' in step ? step.tip : undefined}>
          {step.word}
        </Status>
      ) : (
        <Meter value={fraction} progress label={step.word} valueText={`${Math.round(fraction * 100)}%`} />
      )}
      {pace && (pace.etaSeconds !== undefined || pace.bytesPerSecond !== undefined) && (
        <div className="draft-start-pace">
          {pace.etaSeconds !== undefined ? (
            <Pace {...pace} />
          ) : (
            <Stat label="速度" mono>
              {bytes(pace.bytesPerSecond)}/s
            </Stat>
          )}
        </div>
      )}
      {why && (
        <div className="draft-start-why">
          {why.problem && <p className="download-problem">{why.problem}</p>}
          {allowed && fetch && (
            <button type="button" className="pill" onClick={() => again(fetch())}>
              重试
            </button>
          )}
          <Said text={why.detail} />
        </div>
      )}
      {('tip' in step || (why && lost?.engine)) && (
        <button type="button" className="link" onClick={() => jump(store, placeAt('engine', at?.plugin ?? asked?.env?.plugin))}>
          引擎与平台
        </button>
      )}
    </div>
  )
}
