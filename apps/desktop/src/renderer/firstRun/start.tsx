/**
 * The ways to start where a picture was asked for while nothing can run: the menu a run button opens then (StartMenu),
 * holding the first-run map's ways, and how a start asked for there comes along on the new picture's card
 * (StartProgress).
 */
import { runnableModels } from '@picreation/kernel/shared/image'
import { engineState } from '@picreation/kernel/shared/standing'
import type { RefObject } from 'react'
import { RunMenu } from '../canvas/controls'
import { useOwnStart, uses } from '../chrome/settings/Components'
import { useStore, type Store } from '../store'
import { stateTip, Status } from '../ui/labels'
import { Meter } from '../ui/meters'
import { CloudPath, LocalPath, ServerPath, useLookup, type StartAsk } from './paths'

/**
 * The run button's menu while nothing at all can run: the cloud's keys and this machine's recommended start, as the
 * first-run map offers them, so the person starts where they asked instead of being sent to 引擎与平台; for a member
 * of a server, the server and what it runs in the machine's place. `started` hears a start asked for here, and the
 * menu closes.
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
        <Ways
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

/** StartMenu's ways, recommended as the map recommends them: this machine where a plan fits it, else the cloud. */
function Ways({ store, started }: { store: Store; started(ask: StartAsk): void }) {
  const member = useStore(store, (s) => s.server?.role === 'member')
  const { lookup, recheck } = useLookup()
  const known = lookup !== undefined && !(lookup instanceof Error)
  const fits = known && lookup.plans.length > 0
  return (
    <div className="first-run-paths">
      {member && <ServerPath store={store} />}
      <CloudPath store={store} recommended={!member && known && !fits} />
      {!member && <LocalPath store={store} lookup={lookup} recheck={recheck} recommended={fits} started={started} />}
    </div>
  )
}

/** Counts the starts asked for (`AwaitedStart.ask`). */
let asks = 0

/**
 * Has the new picture being written wait on the start `ask` asked for (`State.awaitingStart`), in place of any start
 * asked for before: its card shows the start come along, and the kernel's answer to the ask marks it, unless a later ask
 * took its place meanwhile.
 */
export function awaitStart(store: Store, { call, ...start }: StartAsk): void {
  const ask = ++asks
  store.set({ awaitingStart: { ask, call: 'asking', ...start } })
  const answered = (outcome: 'taken' | 'failed') => () => {
    const now = store.state.awaitingStart
    if (now?.ask === ask) store.set({ awaitingStart: { ...now, call: outcome } })
  }
  void call.then(answered('taken'), answered('failed'))
}

/** The states of a download that has yet to come in. */
const COMING: ReadonlySet<string> = new Set(['queued', 'running', 'verifying'])

/**
 * How the start a new picture waits on (`State.awaitingStart`) comes along, in place of its empty picture: the
 * download, with how much of it has come; then the engine's install; then 就绪 once a model can run. A start the kernel
 * refused, a part that failed and a download paused or cancelled in 下载 each say so; 下载 and 引擎与平台 say why. With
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
  const lost = asked?.call === 'failed' || tagged.some((d) => d.state === 'failed') || start?.model?.state === 'failed'
  // The engine failed as its card says it, and tells why: one not installed yet, or lacking only the model that just
  // came, has not, though it tells a problem meanwhile; one that tells none, as MOSS while it identifies the model that
  // came, is still at work. Nor has one fetching a runtime it needs, as MOSS its CUDA libraries once installed, which it
  // tells as its problem as well.
  const at = backends.find((b) => b.id === asked?.backend)
  const itsEnvs = envs.filter((e) => e.plugin === at?.plugin)
  const fetching = at && components.some((c) => c.state === 'downloading' && uses(entries, at, c))
  const failed = at?.problem !== undefined && !fetching && engineState(at, itsEnvs) === 'failed'
  const step = ready
    ? { word: '就绪', tone: 'ok' as const }
    : files.length || model
      ? { word: '下载中', tone: 'info' as const, fraction: share }
      : engine || building
        ? { word: '安装中', tone: 'info' as const, fraction: engine?.progress?.fraction ?? building?.progress?.fraction }
        : asked?.call === 'asking'
          ? { word: '下载中', tone: 'info' as const }
          : start?.engine.state === 'failed' || env?.state === 'failed'
            ? { word: '安装失败', tone: 'danger' as const }
            : lost
              ? { word: '下载失败', tone: 'danger' as const }
              : tagged.some((d) => d.state === 'paused')
                ? { word: '已暂停', tone: 'warn' as const }
                : tagged.some((d) => d.state === 'cancelled')
                  ? { word: '已取消', tone: 'neutral' as const }
                  : failed
                    ? { word: '安装失败', tone: 'danger' as const, tip: stateTip('安装失败', at.problem) }
                    : { word: '安装中', tone: 'info' as const }
  const fraction = 'fraction' in step ? step.fraction : undefined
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
    </div>
  )
}
