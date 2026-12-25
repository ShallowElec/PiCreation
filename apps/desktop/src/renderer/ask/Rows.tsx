/** The lines of an agent's question, each with all the kernel says of it: what is done to what, and what it is given. */
import { money } from '@picreation/kernel/shared/image'
import type { QuestionLine } from '@picreation/kernel/shared/question'
import { Stat } from '../ui/labels'

/** What `agent` gives as its reason, told apart from what the app says. */
export const Says = ({ agent, children }: { agent: string; children: string }) => (
  <p className="ask-says">
    {agent} 说：<q>{children}</q>
  </p>
)

/** `more` is how many lines came since, which this answer is not for. */
export function Rows({ rows, agent, more }: { rows: readonly QuestionLine[]; agent: string; more: number }) {
  return (
    <>
      <ol className="ask-rows">
        {rows.map(({ id, nth, title, objects, gives, facts, irreversible, cost, why }) => (
          <li key={id}>
            <div className="ask-row-head">
              <strong>{nth === undefined ? title : `${nth}. ${title}`}</strong>
              {irreversible && <span className="ask-final">不能撤销</span>}
            </div>
            {objects.length > 0 && <p className="ask-text">{objects.map(({ name }) => `「${name}」`).join(' ')}</p>}
            {gives.map(({ title, value }, i) => (
              <Stat key={i} label={title}>
                {value}
              </Stat>
            ))}
            {cost && <Stat label="花费">{cost.map(money).join(' + ')}</Stat>}
            {facts.map((fact) => (
              <p key={fact} className="ask-text">
                {fact}
              </p>
            ))}
            {why !== undefined && <Says agent={agent}>{why}</Says>}
          </li>
        ))}
      </ol>
      {more > 0 && <p className="quiet">又多了 {more} 项，回答后再显示</p>}
    </>
  )
}
