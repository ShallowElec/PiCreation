/**
 * A picture's status line as its card, its recipe bar and its detail cards all show it, so the three cannot drift
 * apart: the status, a run's progress as a bar with the time left and what it costs beside it, the GPU's memory while a
 * local run nears full, a run on a remote machine while the connection to it is lost, and a failed run's fixes as chips.
 */
import type { RunState } from '@picreation/kernel/shared/api'
import { AWAY, AWAY_SUBMITTING, type MachineInfo } from '@picreation/kernel/shared/calls/machines'
import { gb } from '@picreation/kernel/shared/gpu'
import { money, readImage, stepChain } from '@picreation/kernel/shared/image'
import { offerWords, type EngineWait } from '@picreation/kernel/shared/places'
import * as act from '../actions'
import { machineCard } from '../chrome/settings/MachineBilling'
import { MachineChip, useMachines, useNow } from '../chrome/settings/Machines'
import { SettingsText } from '../chrome/settings/sections'
import { jump } from '../places/places'
import { holds, useStore, type Store } from '../store'
import { Chip, Stat, Status } from '../ui/labels'
import { Meter } from '../ui/meters'
import { LATE, startsInText, type StatusLine } from './RecipeBar'
import { lastStep } from './stepState'

/** From this share of the GPU's memory in use, a run is near running out, so its picture says how near. */
const VRAM_SHOWN = 0.8

/**
 * What the steps of picture `id` may do at once, for money, while they wait for an engine to start (`wait`): the place
 * and its price, which runs them there up to step `until`, or as far as the run that waits goes. Nothing where no other
 * place can, or on a page that may not run.
 */
export function Instead({ store, id, wait, until }: { store: Store; id: string; wait: EngineWait; until?: string }) {
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const { instead } = wait
  if (!instead || !mayRun) return null
  const go = () => {
    const p = readImage(store.state.doc.nodes[id])
    void act.runSteps(store, id, until ?? (p ? lastStep(stepChain(p), store.state.runs.get(id)) : undefined), instead)
  }
  return (
    <button className="chip" onClick={go}>
      {offerWords(instead)}
    </button>
  )
}

/** What a running picture says of the GPU's memory, or null: only a local run reports it, and only near full is it news. */
export function vramLine(run: RunState | undefined): string | null {
  const vram = run?.state === 'running' ? run.vram : undefined
  if (!vram || vram.usedBytes < VRAM_SHOWN * vram.totalBytes) return null
  return `显存 ${(vram.usedBytes / 2 ** 30).toFixed(1)} / ${gb(vram.totalBytes)}`
}

/**
 * `status` in the class `className` gives it where it shows, with what `run` adds to it. The fixes show only with
 * `onFix`, which makes fix `index` and runs the picture again, so a page that may not run is offered none; a fix on a
 * remote machine, such as raising its cap, is the person's to make on its card, which it takes the page to, and one with
 * an address theirs to make in the browser, which it opens there. A settings path the status names is a link to that
 * section, the 模型库 searched for `model`, the picture's model, when given.
 */
export function RunStatus({
  status,
  run,
  className,
  onFix,
  store,
  model,
}: {
  status: StatusLine | null
  run: RunState | undefined
  className: string
  onFix?: (index: number) => void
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
          <span className={`${className}${status?.bad ? ' bad' : ''}`}>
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
      {vram && <span className="run-vram">{vram}</span>}
      {onFix &&
        run?.state === 'failed' &&
        run.fixes?.map((fix, i) => (
          <button
            key={i}
            className="chip"
            onClick={() => {
              if (fix.machine) jump(store, machineCard(fix.machine, 'cap'))
              else if (fix.url) window.open(fix.url, '_blank', 'noopener')
              else onFix(i)
            }}
          >
            {fix.label}
          </button>
        ))}
    </div>
  )
}

/** Remote machine `machine`, which a run is on, while the connection to it is not up; undefined while it is, or for none. */
function useAway(store: Store, machine: string | undefined): MachineInfo | undefined {
  const { machines } = useMachines(store, machine !== undefined)
  const m = machines?.machines.find((x) => x.id === machine)
  return m && m.state.state !== 'connected' ? m : undefined
}

/**
 * A run whose machine is not connected: the job goes on there, or, `submitting`, it is submitted once the machine is
 * back, as the worker's answer had not come; the app tries again as the machine's state says, and on a machine paid for
 * by the time, the time is still paid for, and what a job made waits there.
 */
function Away({ m, submitting }: { m: MachineInfo; submitting: boolean }) {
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
