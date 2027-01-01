/**
 * A start asked for where nothing can make a picture: the menu a run button opens then (StartMenu), and how the start
 * comes along on the new picture's card (StartProgress).
 */
import { runnableModels } from '@picreation/kernel/shared/image'
import type { DownloadGroup } from '@picreation/kernel/shared/models'
import { engineState, envsOf } from '@picreation/kernel/shared/standing'
import type { LibraryItem } from '@picreation/plugin-api'
import type { RefObject } from 'react'
import { wordsOf } from '../../shared/failure'
import { api } from '../bridge'
import { RunMenu } from '../canvas/controls'
import { useOwnStart, uses } from '../chrome/settings/Components'
import { Pace } from '../chrome/settings/primitives'
import { Said } from '../said'
import { useStore, type AwaitedStart, type Store } from '../store'
import { stateTip, Status } from '../ui/labels'
import { Meter } from '../ui/meters'
import { COMING, fetchStart, StartWays, type StartAsk } from './paths'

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
  store.set({ awaitingStart: { ask, call: 'asking', ...start } })
  const answered = (answer: Pick<AwaitedStart, 'call' | 'refused'>) => {
    const now = store.state.awaitingStart
    if (now?.ask === ask) store.set({ awaitingStart: { ...now, ...answer } })
  }
  void call.then(
    () => answered({ call: 'taken' }),
    (error: unknown) => answered({ call: 'failed', refused: wordsOf(error) }),
  )
}

/** What a part of a start that failed says of why. */
const whyOf = (part: Pick<LibraryItem, 'problem' | 'detail'> | undefined) => ({ problem: part?.problem, detail: part?.detail })

/** The pace of `files` together, the slowest saying how long they still take. */
function paceOf(files: readonly DownloadGroup[]) {
  const left = files.flatMap(({ etaSeconds }) => etaSeconds ?? [])
  const speeds = files.flatMap(({ bytesPerSecond }) => bytesPerSecond ?? [])
  return {
    etaSeconds: left.length === files.length ? Math.max(...left) : undefined,
    bytesPerSecond: speeds.length ? speeds.reduce((a, b) => a + b) : undefined,
  }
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
  const components = useStore(store, (s) => s.components)
  const entries = useStore(store, (s) => s.contributions.entries)
  // A plan's files, as the kernel tags them with its id, or the recommended start's parts, as its engine fetches them.
  const plan = asked?.plan
  const tagged = plan === undefined ? [] : downloads.filter((d) => d.starter === plan)
  const start = plan === undefined ? own : undefined
  const files = tagged.filter((d) => COMING.has(d.state))
  const model = start?.model?.state === 'downloading' ? start.model : undefined
  const engine = start?.engine.state === 'downloading' ? start.engine : undefined
  const env = envs.find((e) => e.plugin === asked?.env?.plugin && e.id === asked.env.id)
  const building = env?.state === 'installing' ? env : undefined
  const size = files.reduce((sum, d) => sum + (d.size ?? 0), 0)
  // A file whose size is not known yet leaves the share untold rather than guessed.
  const share = files.length
    ? files.every((d) => d.size !== undefined) && size > 0
      ? files.reduce((sum, d) => sum + d.bytes, 0) / size
      : undefined
    : model?.progress?.fraction
  const lost = tagged.find((d) => d.state === 'failed') ?? (start?.model?.state === 'failed' ? start.model : undefined)
  const unbuilt = start?.engine.state === 'failed' ? start.engine : env?.state === 'failed' ? env : undefined
  // The engine failed as its card says it, and tells why: one not installed yet, or lacking only the model that just
  // came, has not, though it tells a problem meanwhile; one busy, as while it starts or identifies the model that came,
  // is still at work. Nor has one fetching a runtime it needs, though it may tell that as its problem.
  const at = backends.find((b) => b.id === asked?.backend)
  const fetching = at && components.some((c) => c.state === 'downloading' && uses(entries, at, c))
  const failed = at?.problem !== undefined && !fetching && engineState(at, envsOf(at, envs)) === 'failed'
  const step = ready
    ? { word: '就绪', tone: 'ok' as const }
    : files.length || model
      ? { word: '下载中', tone: 'info' as const, fraction: share, pace: files.length ? paceOf(files) : (model?.progress ?? {}) }
      : engine || building
        ? { word: '安装中', tone: 'info' as const, fraction: engine?.progress?.fraction ?? building?.progress?.fraction }
        : asked?.call === 'asking'
          ? { word: '下载中', tone: 'info' as const }
          : asked?.call === 'failed'
            ? { word: '下载失败', tone: 'danger' as const, why: { problem: asked.refused?.message, detail: asked.refused?.detail } }
            : unbuilt || lost
              ? { word: unbuilt ? '安装失败' : '下载失败', tone: 'danger' as const, why: whyOf(unbuilt ?? lost) }
              : tagged.some((d) => d.state === 'paused')
                ? { word: '已暂停', tone: 'warn' as const }
                : tagged.some((d) => d.state === 'cancelled')
                  ? { word: '已取消', tone: 'neutral' as const }
                  : failed
                    ? { word: '安装失败', tone: 'danger' as const, tip: stateTip('安装失败', at.problem) }
                    : { word: '安装中', tone: 'info' as const }
  const fraction = 'fraction' in step ? step.fraction : undefined
  const why = 'why' in step ? step.why : undefined
  // None for a start that is no plan's while the engine that offered it is gone, as with its plugin turned off.
  const fetch = plan !== undefined ? () => api.startStarter(plan) : own && (() => fetchStart(own))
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
      {'pace' in step && (
        <div className="draft-start-pace">
          <Pace {...step.pace} />
        </div>
      )}
      {why && (
        <div className="draft-start-why">
          {why.problem && <p className="download-problem">{why.problem}</p>}
          {fetch && (
            <button type="button" className="pill" onClick={() => again(fetch())}>
              重试
            </button>
          )}
          <Said text={why.detail} />
        </div>
      )}
    </div>
  )
}
