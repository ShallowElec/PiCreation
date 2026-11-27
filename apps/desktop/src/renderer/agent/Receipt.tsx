/**
 * A turn's receipt, above the prompt line: how the turn ended and what it did and spent, the model's last reply,
 * 撤销这一轮, and 明细, which unfolds the turn's actions upward as the ledger has them, each with what it was done to and
 * what it cost.
 */
import { useState } from 'react'
import type { Receipt, ReceiptEntry } from '@picreation/kernel/shared/agent'
import { readImage } from '@picreation/kernel/shared/image'
import * as icon from '../icons'
import { useStore, type Store } from '../store'
import { costsText, receiptLine } from './receipt'

/** What one action cost, in words; nothing for one that cost nothing. */
function entryCost({ cost, estimated, billing }: ReceiptEntry): string {
  if (billing === 'plan') return '套餐内'
  const paid = cost.filter((c) => c.amount > 0)
  return paid.length ? costsText(paid, estimated) : ''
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
      <p className={`receipt-line${receipt.outcome === 'done' ? '' : ' bad'}`}>{receiptLine(receipt)}</p>
      {receipt.message && <p className="quiet">{receipt.message}</p>}
      {receipt.reply && <p className="receipt-reply">{receipt.reply}</p>}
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
