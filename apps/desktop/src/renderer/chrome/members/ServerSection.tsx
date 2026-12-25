/**
 * 服务器, the server's owner's: its disk, what an hour of its GPU costs the people using it (`setGpuRate`, none while it
 * is free), whether a member's download starts without the owner's approval (`downloadsAnyone`) and whether a workflow a
 * member dropped runs without it (`carriedAnyone`), all three the worker's, and how long a project's kernel with no one
 * using it runs on before it stops, the gateway's (`server.settings`).
 */
import { useEffect, useState } from 'react'
import type { Cost } from '@picreation/plugin-api'
import type { ServerSettings } from '@picreation/kernel/shared/gateway'
import type { Worded } from '@picreation/kernel/shared/reason'
import * as act from '../../actions'
import { gateway } from '../../gateway'
import { IconButton } from '../../icons'
import { useStore, type Store } from '../../store'
import { toast } from '../../toast'
import { Switch } from '../../ui/inputs'
import { Meter } from '../../ui/meters'
import { AmountField } from '../settings/MachineBilling'
import { bytes, Foot, Group, ruleBytes, Setting } from '../settings/primitives'
import { onWorker } from './worker'

/** The rate's currency: the server's people are charged in yuan, and budgets in another are not weighed. */
const CURRENCY = 'CNY'
const STEP = 5
const MOST_MINUTES = 240
/** How long the notice of a changed rate offers 撤销. */
const UNDO_MS = 8000

/** The worker's settings shown here: the GPU rate, and whether members' downloads and dropped workflows skip approval. */
interface Worker {
  rate: Cost | null
  anyone: boolean
  flows: boolean
}

export function ServerSection({ store }: { store: Store }) {
  const disk = useStore(store, (s) => s.serverDisk)
  const [worker, setWorker] = useState<Worker | { failed: Worded } | null>(null)
  const [settings, setSettings] = useState<ServerSettings | null>(null)
  useEffect(() => {
    void gateway['server.disk']().then((serverDisk) => store.set({ serverDisk }), act.failed)
    void gateway['server.settings']().then(setSettings, act.failed)
    Promise.all([onWorker('workerHello'), onWorker('downloadsAnyone'), onWorker('carriedAnyone')]).then(
      ([hello, anyone, flows]) => setWorker({ rate: hello.rate, anyone, flows }),
      (error: unknown) => setWorker({ failed: act.wordsOf(error) }),
    )
  }, [store])
  const told = (change: Partial<Worker>) => setWorker((shown) => (shown && !('failed' in shown) ? { ...shown, ...change } : shown))
  /** Saves the GPU rate, which a field saves as it is left, so a notice says it did, with 撤销 back to the one before. */
  const setRate = (amount: number | null, undone = false) => {
    const before = worker && !('failed' in worker) ? worker.rate : null
    const rate = amount === null ? null : { amount, currency: CURRENCY }
    void onWorker('setGpuRate', rate).then(() => {
      told({ rate })
      if (undone) return
      toast(rate ? `显卡费率已改为 ${rate.amount} 元/显卡小时` : '显卡已改为免费', UNDO_MS, {
        label: '撤销',
        run: () => setRate(before?.amount ?? null, true),
      })
    }, act.failed)
  }
  const setAnyone = (on: boolean) => void onWorker('downloadsAnyone', on).then((anyone) => told({ anyone }), act.failed)
  const setFlows = (on: boolean) => void onWorker('carriedAnyone', on).then((flows) => told({ flows }), act.failed)
  const setMinutes = (idleProjectMinutes: number) =>
    void gateway['server.saveSettings']({ idleProjectMinutes }).then(() => setSettings({ idleProjectMinutes }), act.failed)
  const minutes = settings?.idleProjectMinutes
  return (
    <>
      {disk && (
        <Group title="磁盘">
          <div className="pref">
            <Meter
              max={disk.total}
              label="磁盘已用"
              valueText={`已用 ${bytes(disk.total - disk.free)} / 共 ${bytes(disk.total)}`}
              segments={[{ value: disk.total - disk.free, tone: disk.low ? 'danger' : 'accent' }]}
            />
          </div>
          <Foot text={`可用空间少于 ${ruleBytes(disk.floor)} 时，服务器不再接收上传的图片和项目。`} bad={disk.low}>
            {null}
          </Foot>
        </Group>
      )}
      <Group title="显卡与下载">
        {worker && !('failed' in worker) ? (
          <>
            <Setting store={store} id="gpuRate">
              <AmountField
                label="显卡费率"
                inRow
                placeholder="免费"
                amount={worker.rate?.amount}
                suffix="元/显卡小时"
                onSave={(amount) => setRate(amount)}
              />
            </Setting>
            <Setting store={store} id="downloadsAnyone">
              <Switch label="免批准下载" checked={worker.anyone} onChange={setAnyone} />
            </Setting>
            <Setting store={store} id="carriedAnyone">
              <Switch label="免批准工作流" checked={worker.flows} onChange={setFlows} />
            </Setting>
          </>
        ) : (
          worker && (
            <Foot text={worker.failed.message} detail={worker.failed.detail} bad>
              {null}
            </Foot>
          )
        )}
      </Group>
      {minutes !== undefined && (
        <Group title="项目">
          <Setting store={store} id="idleProjects">
            <span className="add-stepper">
              <IconButton
                label={`少 ${STEP} 分钟`}
                small
                disabled={minutes <= STEP}
                onClick={() => setMinutes(Math.max(STEP, minutes - STEP))}
              >
                −
              </IconButton>
              <span className="ui-digits">{minutes} 分钟</span>
              <IconButton
                label={`多 ${STEP} 分钟`}
                small
                disabled={minutes >= MOST_MINUTES}
                onClick={() => setMinutes(Math.min(MOST_MINUTES, minutes + STEP))}
              >
                +
              </IconButton>
            </span>
          </Setting>
        </Group>
      )}
    </>
  )
}
