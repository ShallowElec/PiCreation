/** What changed, a field to a line: of a long text only the part that differs, the whole of it at a press. */
import type { ActivityChange } from '@picreation/kernel/shared/activity'
import { useState } from 'react'
import { changeText, fieldName, valueText, type Names } from './words'

/** The longest value shown whole beside what it was. */
const SHORT = 24
/** How many characters on either side of what differs are shown, and how many of what went. */
const AROUND = 8
const GONE = 24

/** `was` and `is` as what they begin and end with alike, `head` and `tail`, and what is between. */
function apart(was: string, is: string): { head: string; old: string; now: string; tail: string } {
  // By characters, so that none is cut in two.
  const [a, b] = [[...was], [...is]]
  const least = Math.min(a.length, b.length)
  let head = 0
  while (head < least && a[head] === b[head]) head++
  let tail = 0
  while (tail < least - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  const text = (of: string[]) => of.join('')
  return {
    head: `${head > AROUND ? '…' : ''}${text(a.slice(Math.max(0, head - AROUND), head))}`,
    old: text(a.slice(head, a.length - tail)),
    now: text(b.slice(head, b.length - tail)),
    tail: `${text(a.slice(a.length - tail).slice(0, AROUND))}${tail > AROUND ? '…' : ''}`,
  }
}

const clipped = (text: string) => ([...text].length > GONE ? `${[...text].slice(0, GONE).join('')}…` : text)

function Change({ change, names }: { change: ActivityChange; names: Names }) {
  const [open, setOpen] = useState(false)
  const [was, is] = [valueText(change.field, change.before, names), valueText(change.field, change.after, names)]
  if (change.field === 'card' || change.secret || (was === undefined && is === undefined)) return <li>{changeText(change, names)}</li>
  const name = <span className="change-name">{fieldName(change, names)}</span>
  if ([was, is].every((value = '') => value.length <= SHORT))
    return (
      <li>
        {name}
        <span className="change-text">{change.before ? `${was ?? '无'} → ${is ?? '无'}` : is}</span>
      </li>
    )
  const { head, old, now, tail } = apart(was ?? '', is ?? '')
  return (
    <li>
      {name}
      <button type="button" className="change-text" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? (
          <>
            {was !== undefined && <del>{was}</del>}
            <ins>{is ?? '无'}</ins>
          </>
        ) : (
          <>
            {head}
            {old && <del>{clipped(old)}</del>}
            {now && <ins>{now}</ins>}
            {tail}
          </>
        )}
      </button>
    </li>
  )
}

export const Changed = ({ changes, names }: { changes: readonly ActivityChange[]; names: Names }) =>
  changes.length > 0 && (
    <ul className="changes">
      {changes.map((change, i) => (
        <Change key={i} change={change} names={names} />
      ))}
    </ul>
  )
