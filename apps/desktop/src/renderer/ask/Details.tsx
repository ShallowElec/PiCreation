/** What a question shows besides its message (`AskDetail`), each kind as the card draws it. */
import type { ComponentType } from 'react'
import type { Cost } from '@picreation/plugin-api'
import { thumbUrl } from '@picreation/kernel/shared/api'
import type { AskDetail } from '@picreation/kernel/shared/ask'
import { money } from '@picreation/kernel/shared/image'
import * as icon from '../icons'
import { Stat } from '../ui/labels'
import { safeLink } from './asks'

const EFFECT: Record<'read' | 'edit' | 'run' | 'destructive', { label: string; icon: ComponentType }> = {
  read: { label: '仅查看', icon: icon.Eye },
  edit: { label: '修改画布', icon: icon.Pencil },
  run: { label: '生成', icon: icon.Generate },
  destructive: { label: '删除或覆盖', icon: icon.Trash },
}

const costs = (cost: readonly Cost[], unpriced = false): string =>
  [...cost.map(money), ...(unpriced ? ['价格未知'] : [])].join(' + ') || '免费'

/** What a question shows besides its message, all as plain text: whoever asks writes it, and it is never markup. */
export function Details({ details }: { details: readonly AskDetail[] }) {
  return details.map((detail, i) => <Detail key={i} detail={detail} />)
}

function Detail({ detail }: { detail: AskDetail }) {
  switch (detail.type) {
    case 'text':
      return <p className="ask-text">{detail.text}</p>
    case 'fact':
      return (
        <p className="ask-text">
          <Stat label={detail.label}>{detail.value}</Stat>
        </p>
      )
    case 'link': {
      const href = safeLink(detail.url)
      return href ? (
        <a className="link" href={href} target="_blank" rel="noreferrer">
          {detail.label}
        </a>
      ) : (
        <p className="ask-text">
          {detail.label}：{detail.url}
        </p>
      )
    }
    case 'steps':
      return (
        <ol className="ask-steps">
          {detail.steps.map((step, i) => {
            // One this page does not know yet, from a newer asker, shows as the strongest rather than as nothing.
            const effect = (EFFECT as Partial<typeof EFFECT>)[step.effect] ?? EFFECT.destructive
            return (
              <li key={i}>
                <span className="ask-effect" aria-label={effect.label} data-tip={effect.label}>
                  <effect.icon />
                </span>
                <span>{step.text}</span>
                {step.cost && <span className="quiet">{costs(step.cost)}</span>}
              </li>
            )
          })}
        </ol>
      )
    case 'costs':
      return (
        <table className="ask-costs">
          <tbody>
            {detail.rows.map((row, i) => (
              <tr key={i}>
                <th scope="row">{row.label}</th>
                <td>{costs(row.cost, row.unpriced)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row">合计</th>
              <td>
                {costs(
                  detail.total,
                  detail.rows.some((row) => row.unpriced),
                )}
              </td>
            </tr>
          </tfoot>
        </table>
      )
    case 'image':
      return <img className="ask-image" src={thumbUrl(detail.asset)} alt="" />
    case 'diff':
      return (
        <div className="ask-diff">
          <div>
            <h4>之前</h4>
            <p className="ask-text">{detail.before}</p>
          </div>
          <div>
            <h4>之后</h4>
            <p className="ask-text">{detail.after}</p>
          </div>
        </div>
      )
  }
}
