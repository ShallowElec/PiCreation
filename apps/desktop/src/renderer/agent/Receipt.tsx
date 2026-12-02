/**
 * A turn's receipt, above the prompt line: how the turn ended and what it spent, how many pictures it made and
 * changed, the model's last reply, 撤销这一轮, and 明细, which unfolds the turn's actions upward as the ledger has them,
 * each with what it was done to and what it cost. Below the turn's line, each provider plugin an agent wrote that needs repair, with 让 Agent 修复 and
 * whether a repair already waits for consent: one the person declined can be proposed again.
 */
import { useState } from 'react'
import type { Receipt, ReceiptEntry } from '@picreation/kernel/shared/agent'
import type { PluginInfo } from '@picreation/kernel/shared/api'
import { readImage } from '@picreation/kernel/shared/image'
import * as act from '../actions'
import { client } from '../bridge'
import { SettingsText } from '../chrome/settings/sections'
import * as icon from '../icons'
import { placeAt } from '../places/places'
import { holds, useStore, type Store } from '../store'
import { Chip, CountBadge } from '../ui/labels'
import { costsText, receiptCounts, receiptLine } from './receiptText'
import { repairEstimate, type Failing } from './repair'

/** What one action cost, in words; nothing for one that cost nothing. */
function entryCost({ cost, estimated, billing }: ReceiptEntry): string {
  if (billing === 'plan') return '套餐内'
  const paid = cost.filter((c) => c.amount > 0)
  return paid.length ? costsText(paid, estimated) : ''
}

/**
 * 让 Agent 修复 for `plugin`, with what the repair is expected to cost; while this page's agent works, it waits. Only a
 * page that may manage plugins offers it, as the repair's trial and proposal need that; with no provider logged in, it
 * leads to the Agent settings instead.
 */
export function RepairLink({ store, plugin }: { store: Store; plugin: Failing }) {
  const estimate = useStore(store, (s) => repairEstimate(s.agent?.receipts ?? [], s.preferences.agent.turnCap))
  const busy = useStore(store, (s) => s.agent?.running.some((t) => t.client === client) ?? false)
  const offered = useStore(store, (s) => s.agent !== null && holds(s, 'manage'))
  const signedOut = useStore(store, (s) => s.agent !== null && !s.agent.providers.some((p) => p.loggedIn !== null))
  if (!offered) return null
  if (signedOut)
    return (
      <button className="link" onClick={() => store.set({ place: placeAt('agent') })}>
        先登录模型提供方，再让 Agent 修复
      </button>
    )
  return (
    <button
      className="link"
      disabled={busy}
      data-tip={busy ? 'Agent 正在做这一轮，做完后再修复' : undefined}
      onClick={() => void act.repairPlugin(store, plugin)}
    >
      让 Agent 修复（{estimate}）
    </button>
  )
}

export function ReceiptCard({
  store,
  receipt,
  undone,
  onUndo,
  onDismiss,
}: {
  store: Store
  receipt: Receipt
  /** The turn was taken back from here already. */
  undone: boolean
  onUndo(): void
  onDismiss(): void
}) {
  const [details, setDetails] = useState(false)
  const doc = useStore(store, (s) => s.doc)
  const plugins = useStore(store, (s) => s.plugins.plugins)
  const failing = plugins.flatMap((p): (Failing & Pick<PluginInfo, 'update'>)[] => (p.repair ? [{ ...p, repair: p.repair }] : []))
  const name = (id: string) => readImage(doc.nodes[id])?.name ?? '已删除的图'
  return (
    <div className="flyout receipt" role="status" aria-label="Agent 这一轮的结果">
      {details && (
        <ul className="receipt-entries">
          {receipt.entries.map((e, i) => (
            <li key={i}>
              <span>
                {e.title}
                {e.targets?.length ? <small className="quiet"> · {e.targets.map(name).join('、')}</small> : null}
              </span>
              <span className="quiet">{entryCost(e)}</span>
            </li>
          ))}
        </ul>
      )}
      <p className={`receipt-line receipt-summary${receipt.outcome === 'done' ? '' : ' bad'}`}>
        <span>{receiptLine(receipt)}</span>
        {receiptCounts(receipt.counts).map(([label, count]) => (
          <Chip key={label}>
            {label}
            <CountBadge count={count} />
          </Chip>
        ))}
      </p>
      {receipt.message && <p className="quiet">{receipt.message}</p>}
      {receipt.reply && <p className="receipt-reply">{receipt.reply}</p>}
      {failing.map((p) => (
        <p key={p.id} className="receipt-line bad">
          「{p.name}」需要修复：{p.repair.errors.at(-1)}
          {p.update && <SettingsText store={store} text={` · 新版本 v${p.update} 等待在「设置 › 插件」确认`} />}{' '}
          <RepairLink store={store} plugin={p} />
        </p>
      ))}
      <footer className="receipt-foot">
        <button className="link" disabled={undone} onClick={onUndo}>
          {undone ? '已撤销这一轮' : '撤销这一轮'}
        </button>
        {receipt.entries.length > 0 && (
          <button className="link" aria-expanded={details} onClick={() => setDetails(!details)}>
            明细
          </button>
        )}
        <button className="icon-button" aria-label="关闭" data-tip="关闭" onClick={onDismiss}>
          <icon.Close size={14} />
        </button>
      </footer>
    </div>
  )
}
