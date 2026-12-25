/**
 * A picture's status line as its card, its recipe bar and its detail cards all show it, so the three cannot drift
 * apart: the status, a run's progress as a bar with the time left and what it costs beside it, the GPU's memory while a
 * local run nears full, a run on a remote machine while the connection to it is lost, and a failed run's fixes as chips,
 * with what its engine said.
 */
import type { RunState } from '@picreation/kernel/shared/api'
import { AWAY, AWAY_SUBMITTING, type MachineInfo } from '@picreation/kernel/shared/calls/machines'
import { gb } from '@picreation/kernel/shared/gpu'
import { money, readImage } from '@picreation/kernel/shared/image'
import { offerWords } from '@picreation/kernel/shared/places'
import type { MouseEvent, ReactNode } from 'react'
import * as act from '../actions'
import { machineCard } from '../chrome/settings/MachineBilling'
import { MachineChip, useMachines, useNow } from '../chrome/settings/Machines'
import { SettingsText } from '../chrome/settings/sections'
import { jump } from '../places/places'
import { Said } from '../said'
import { holds, lostJob, orderedBy, useStore, type Store } from '../store'
import { Chip, Stat, Status } from '../ui/labels'
import { Meter } from '../ui/meters'
import { useAgainCosts, useFailure } from './hooks/useCheck'
import type { SaidCost } from './prices'
import { amounts, LATE, startsInText, type StatusLine } from './RecipeBar'
import { offerOf, runningStep, type StepsOffer } from './stepState'

/** From this share of the GPU's memory in use, a run is near running out, so its picture says how near. */
const VRAM_SHOWN = 0.8

/** The button of `offer`, the place it goes and its price, which runs the steps that is the price of. Nothing on a page that may not run. */
export function OfferButton({ store, offer, onPress }: { store: Store; offer: StepsOffer; onPress(): void }) {
  if (!useStore(store, (s) => holds(s, 'run'))) return null
  return (
    <button className="chip" onClick={onPress}>
      {offerWords(offer)}
    </button>
  )
}

/**
 * What picture `id`'s run `run` may do at once, for money, while the step it is on waits for an engine to start, or once
 * it gave up on it: that step elsewhere, and none after it. Nothing where no other place can, nor for a failure while a
 * job of the steps can be waited for again, which costs nothing.
 */
export function Instead({ store, id, run }: { store: Store; id: string; run: RunState | undefined }) {
  const offer = run?.state === 'running' ? run.waits?.instead : run?.state === 'failed' ? run.instead : undefined
  const lost = useStore(store, (s) => (offer && run?.state === 'failed' ? lostJob(s, id, 'steps') : undefined))
  if (!offer || lost) return null
  const step = run?.state === 'failed' ? run.step?.id : runningStep(run)
  if (step === undefined) return null
  const stepOffer = offerOf(offer, step)
  return (
    <OfferButton
      store={store}
      offer={stepOffer}
      onPress={() => void act.runSteps(store, id, step, { again: true, shown: stepOffer.places })}
    />
  )
}

/** What a running picture says of the GPU's memory, or null: only a local run reports it, and only near full is it news. */
export function vramLine(run: RunState | undefined): string | null {
  const vram = run?.state === 'running' ? run.vram : undefined
  if (!vram || vram.usedBytes < VRAM_SHOWN * vram.totalBytes) return null
  return `显存 ${(vram.usedBytes / 2 ** 30).toFixed(1)} / ${gb(vram.totalBytes)}`
}

/**
 * `status` in the class `className` gives it where it shows, with what `run` adds to it, such as where it may go
 * instead of waiting for an engine (`Instead`). The fixes show only with
 * `onFix`, which makes fix `index` and runs the picture again, so a page that may not run is offered none; a fix on a
 * remote machine, such as raising its cap, is the person's to make on its card, which it takes the page to, and one with
 * an address theirs to make in the browser, which it opens there. A settings path the status names is a link to that
 * section, the 模型库 searched for `model`, the picture's model, when given. With `onWhole`, a click on the line anywhere
 * else does it, to show the whole of what is cut to one line here. `first` stands before the fixes, as waiting again for
 * a job a platform may still charge for does.
 */
export function RunStatus({
  status,
  run,
  className,
  onFix,
  onWhole,
  first,
  store,
  model,
}: {
  status: StatusLine | null
  run: RunState | undefined
  className: string
  onFix?: OnFix
  onWhole?: () => void
  first?: ReactNode
  store: Store
  model?: string | undefined
}) {
  const vram = vramLine(run)
  const away = useAway(store, run?.state === 'running' ? run.machine : undefined)
  return (
    <div className="run-status">
      {away ? (
        <Away m={away} submitting={run?.state === 'running' && run.phase === AWAY_SUBMITTING} />
      ) : (
        <>
          {/* A badge, not a 「失败：」 before the words: a backend's own message has colons of its own. */}
          {status?.failed && <Status tone="danger">失败</Status>}
          <span
            className={`${className}${status?.bad ? ' bad' : ''}${onWhole ? ' opens' : ''}`}
            {...(onWhole ? { onClick: (e: MouseEvent) => !(e.target as Element).closest('button') && onWhole() } : {})}
          >
            {status &&
              (status.progress === undefined ? (
                <SettingsText store={store} text={status.text} model={model} />
              ) : (
                <Meter value={status.progress} label={status.text} valueText={`${Math.round(status.progress * 100)}%`} progress />
              ))}
          </span>
        </>
      )}
      {status?.eta !== undefined && (
        <Stat label="剩余" mono>
          约 {status.eta} 秒
        </Stat>
      )}
      {status?.late && <Chip tone="warn">{LATE}</Chip>}
      {/* Words, as the card's are (RunBadge): a round badge would read as a count, such as the ×N of a run. */}
      {status?.queue && (
        <Stat label="位置" mono>
          第 {status.queue.position} 位
        </Stat>
      )}
      {status?.queue?.startsIn !== undefined && (
        <Stat label="开始" mono>
          {startsInText(status.queue.startsIn)}
        </Stat>
      )}
      {status?.cost && <Chip tone="warn">约 {money(status.cost)}</Chip>}
      {status?.unpriced && <Chip tone="warn">价格未知</Chip>}
      {vram && <span className="run-vram">{vram}</span>}
      <OrderedBy store={store} run={run} />
      {first}
      {onFix && run?.state === 'failed' && run.fixes && <Fixes store={store} run={run} onFix={onFix} />}
      {run && <Instead store={store} id={run.node} run={run} />}
      {run?.state === 'failed' && <Said text={run.detail} />}
    </div>
  )
}

/** Makes fix `index` of a failed run, which runs the picture again at what its button `said` that costs. */
type OnFix = (index: number, said?: SaidCost) => void

/**
 * What fixes failed run `run`. One that runs the picture again says what that costs together, its edit steps too, as
 * 重试 does: of the picture as it is, which one made smaller or shorter costs no more than. That one makes every picture
 * the card asks for, and its tip says that those the run made stay.
 */
export function Fixes({
  store,
  run,
  onFix,
  most,
}: {
  store: Store
  run: Extract<RunState, { state: 'failed' }>
  onFix: OnFix
  /** How many there is room for, the first ones. */
  most?: number
}) {
  const recipe = readImage(useStore(store, (s) => s.doc.nodes[run.node]))?.recipe
  const again = run.fixes?.some((fix) => fix.runs) ? run : undefined
  const failure = useFailure(store, run.node, again)
  const left = useAgainCosts(store, again, failure)
  const all = useAgainCosts(store, run.partial && again, failure, true)
  return run.fixes?.slice(0, most).map((fix, i) => {
    const kept = fix.runs === 'all' && run.partial
    const cost = kept ? all : left
    const price = fix.runs && cost && amounts(cost.costs, cost.unpriced)
    const said = run.kind === 'steps' ? failure && { steps: failure.places } : cost?.said[run.node]
    const unit = recipe?.output === 'video' ? '段' : '张'
    return (
      <button
        key={i}
        className="chip"
        data-tip={kept ? `重新生成 ${recipe?.count} ${unit}，已生成的 ${kept.made} ${unit}保留` : undefined}
        onClick={() => {
          if (fix.machine) jump(store, machineCard(fix.machine, 'cap'))
          else if (fix.url) window.open(fix.url, '_blank', 'noopener')
          else onFix(i, fix.runs && said)
        }}
      >
        {price ? `${fix.label} · ${price}` : fix.label}
      </button>
    )
  })
}

/** Who sent the job that failed run `run` ended on, when that is someone else than the page's person (`orderedBy`). */
export function OrderedBy({ store, run }: { store: Store; run: RunState | undefined }) {
  const by = useStore(store, (s) => orderedBy(s, run))
  return by === undefined ? null : <Chip tip={`只有 ${by} 能重新连接这个任务`}>由 {by} 提交</Chip>
}

/** Remote machine `machine`, which a run is on, while the connection to it is not up; undefined while it is, or for none. */
export function useAway(store: Store, machine: string | undefined): MachineInfo | undefined {
  const { machines } = useMachines(store, machine !== undefined)
  const m = machines?.machines.find((x) => x.id === machine)
  return m && m.state.state !== 'connected' ? m : undefined
}

/**
 * A run whose machine is not connected: the job goes on there, or, `submitting`, it is submitted once the machine is
 * back, as the worker's answer had not come; the app tries again as the machine's state says, and on a machine paid for
 * by the time, the time is still paid for, and what a job made waits there.
 */
export function Away({ m, submitting }: { m: MachineInfo; submitting: boolean }) {
  const lost = m.state.state === 'lost' ? m.state : undefined
  const now = useNow(lost !== undefined)
  const seconds = lost ? Math.ceil((lost.retryAt - now) / 1000) : 0
  return (
    <span className="run-away">
      <Status tone="warn">{submitting ? AWAY_SUBMITTING : AWAY}</Status>
      {lost && lost.retries > 0 && (
        <Stat label="已重试" mono>
          {lost.retries} 次
        </Stat>
      )}
      {lost && (
        <Stat label="下次" mono>
          {seconds > 0 ? `${seconds} 秒后` : '重连中'}
        </Stat>
      )}
      <MachineChip m={m} />
      {m.billed && !submitting && <Chip>结果留在远程</Chip>}
      {/* A machine that shut itself down is not paid for while it is off. */}
      {m.billed && m.state.state !== 'stopped' && <Chip tone="warn">计费中</Chip>}
    </span>
  )
}
