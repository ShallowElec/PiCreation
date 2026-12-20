/**
 * A turn's receipt, above the prompt line: how the turn ended and what it spent, how many pictures it made and
 * changed, the model's last reply, 撤销这一轮 when it changed anything, the way on from how it ended (调整上限 for one
 * that reached its cap, 重试 for one that failed but for a login refused, which fails again until the login is changed
 * where its message leads), and 明细, which unfolds upward what the turn changed, each change with the cards it changed,
 * which a click shows on the canvas, then what was spent, and what the model's provider said of a failed request. Below
 * the turn's line, each provider plugin an agent wrote that needs repair, with 让 Agent 修复.
 */
import { useState } from 'react'
import type { Receipt, ReceiptEntry } from '@picreation/kernel/shared/agent'
import { readImage } from '@picreation/kernel/shared/image'
import { readWords } from '@picreation/kernel/shared/text'
import * as act from '../actions'
import { client } from '../bridge'
import * as icon from '../icons'
import { SettingsText } from '../chrome/settings/sections'
import { placeAt } from '../places/places'
import { holds, useStore, type Store } from '../store'
import { Chip, CountBadge, Status, type Tone } from '../ui/labels'
import { costsText, detailLines, receiptCounts, receiptLine } from './receiptText'
import { repairEstimate, type Failing } from './repair'

/** The colour of the dot that says how a turn ended. */
const TONE: Record<Receipt['outcome'], Tone> = { done: 'ok', aborted: 'neutral', capped: 'warn', error: 'danger' }

/** What one action cost, in words; nothing for one that cost nothing. */
function entryCost({ cost, estimated, billing }: ReceiptEntry): string {
  if (billing === 'plan') return '套餐内'
  const paid = cost.filter((c) => c.amount > 0)
  return paid.length ? costsText(paid, estimated) : ''
}

/**
 * 让 Agent 修复 for `plugin`, with what the repair is expected to cost; while this page's agent works, it waits. Only a
 * page that may administer plugins offers it, as the repair's trial and proposal need that; with no provider logged in, it
 * leads to the Agent settings instead.
 */
export function RepairLink({ store, plugin }: { store: Store; plugin: Failing }) {
  const estimate = useStore(store, (s) => repairEstimate(s.agent?.receipts ?? [], s.preferences.agent.turnCap))
  const busy = useStore(store, (s) => s.agent?.running.some((t) => t.client === client) ?? false)
  const offered = useStore(store, (s) => s.agent !== null && holds(s, 'admin'))
  const signedOut = useStore(store, (s) => s.agent !== null && !s.agent.providers.some((p) => p.loggedIn !== null))
  if (!offered) return null
  if (signedOut)
    return (
      <button className="link" onClick={() => store.set({ place: placeAt('agent') })}>
        先登录模型提供商，再让 Agent 修复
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
  onRetry,
  onDismiss,
}: {
  store: Store
  receipt: Receipt
  /** The turn was taken back from here already. */
  undone: boolean
  onUndo(): void
  /** Asks again what the turn was asked; absent where the words are not this page's to send again. */
  onRetry?: (() => void) | undefined
  onDismiss(): void
}) {
  const [details, setDetails] = useState(false)
  const doc = useStore(store, (s) => s.doc)
  const plugins = useStore(store, (s) => s.plugins.plugins)
  const failing = plugins.flatMap((p): Failing[] => (p.repair ? [{ ...p, repair: p.repair }] : []))
  // A card the turn changed is named as the canvas names it, picture, text or note; one deleted since is named as gone.
  const name = (id: string) => {
    const node = doc.nodes[id]
    return node && (readImage(node)?.name ?? readWords(node)?.name ?? '卡片')
  }
  const lines = detailLines(receipt.entries)
  const line = receiptLine(receipt)
  const counts = receiptCounts(receipt.counts)
  return (
    <div className="flyout receipt" role="status" aria-label="Agent 这一轮的结果">
      {details && receipt.detail && <p className="receipt-detail">{receipt.detail}</p>}
      {details && lines.length > 0 && (
        <ul className="receipt-entries">
          {lines.map((e, i) => (
            <li key={i}>
              <span className="receipt-entry">
                {e.title}
                {e.calls !== undefined && e.calls > 1 && <CountBadge count={e.calls} />}
                {e.targets?.map((target, j) => {
                  const shown = name(target)
                  return shown ? (
                    <Chip key={j} tip="在画布上查看" onClick={() => store.set({ showNode: target })}>
                      {shown}
                    </Chip>
                  ) : (
                    <Chip key={j}>已删除</Chip>
                  )
                })}
              </span>
              <span className="quiet">{entryCost(e)}</span>
            </li>
          ))}
        </ul>
      )}
      <p className={`receipt-line receipt-summary${receipt.outcome === 'done' ? '' : ' bad'}`}>
        <Status tone={TONE[receipt.outcome]}>{line.outcome}</Status>
        {line.cost && <Chip tone="warn">{line.cost}</Chip>}
        {counts.map(([label, count]) => (
          <Chip key={label}>
            {label}
            <CountBadge count={count} />
          </Chip>
        ))}
      </p>
      {/* A failure names where it is fixed, such as 「设置 › Agent」 for a key refused, which leads there. */}
      {receipt.message && (
        <p className="quiet">
          <SettingsText store={store} text={receipt.message} />
        </p>
      )}
      {receipt.reply && <p className="receipt-reply">{receipt.reply}</p>}
      {failing.map((p) => (
        <p key={p.id} className="receipt-line bad">
          「{p.name}」需要修复：{p.repair.errors.at(-1)} <RepairLink store={store} plugin={p} />
        </p>
      ))}
      <footer className="receipt-foot">
        {receipt.wrote && (
          <button className="link" disabled={undone} onClick={onUndo}>
            {undone ? '已撤销这一轮' : '撤销这一轮'}
          </button>
        )}
        {receipt.outcome === 'capped' && (
          <button className="link" onClick={() => store.set({ place: { ...placeAt('agent'), setting: 'turnCap' } })}>
            调整上限
          </button>
        )}
        {receipt.outcome === 'error' && receipt.failure !== 'key' && onRetry && (
          <button className="link" onClick={onRetry}>
            重试
          </button>
        )}
        {(lines.length > 0 || receipt.detail) && (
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
