/** What changed, a field to a line: of a long text only the part that differs, the whole of it at a press. */
import type { ActivityChange } from '@picreation/kernel/shared/activity'
import { Fragment, useMemo, useState } from 'react'
import { changeText, fieldName, valueText, type Names } from './words'

/** The longest value shown whole beside what it was. */
const SHORT = 24
/** How many characters on either side of what differs are shown, and how many of what went, or came where there is more. */
const AROUND = 8
const GONE = 24

/** The fewest characters two texts share between two changes that tell those apart. */
const SHARED = 4

/** A stretch of two texts: what both have, or what one had and the other has in its place. */
type Piece = { both: string } | { both?: undefined; old: string; now: string }

/** The longest run that `a` and `b` share, and where it starts in either. */
function shared(a: readonly string[], b: readonly string[]): { inA: number; inB: number; length: number } {
  const longest = { inA: 0, inB: 0, length: 0 }
  let before = new Uint16Array(b.length + 1)
  for (let i = 0; i < a.length; i++) {
    const runs = new Uint16Array(b.length + 1)
    for (let j = 0; j < b.length; j++) {
      if (a[i] !== b[j]) continue
      const length = (runs[j + 1] = before[j]! + 1)
      if (length > longest.length) Object.assign(longest, { inA: i + 1 - length, inB: j + 1 - length, length })
    }
    before = runs
  }
  return longest
}

/** `a` and `b`, by characters so that none is cut in two, as what they share and what differs between. */
function pieces(a: readonly string[], b: readonly string[]): Piece[] {
  const least = Math.min(a.length, b.length)
  let head = 0
  while (head < least && a[head] === b[head]) head++
  let tail = 0
  while (tail < least - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  const both = (of: readonly string[]): Piece[] => (of.length ? [{ both: of.join('') }] : [])
  const [old, now] = [a.slice(head, a.length - tail), b.slice(head, b.length - tail)]
  const { inA, inB, length } = shared(old, now)
  const between: Piece[] =
    length >= SHARED
      ? [
          ...pieces(old.slice(0, inA), now.slice(0, inB)),
          ...both(old.slice(inA, inA + length)),
          ...pieces(old.slice(inA + length), now.slice(inB + length)),
        ]
      : old.length || now.length
        ? [{ old: old.join(''), now: now.join('') }]
        : []
  return [...both(a.slice(0, head)), ...between, ...both(a.slice(a.length - tail))]
}

/** How `was` became `is`. Where the record has only the beginning of them, it ends at another place in each, which is no change. */
function apart(was: string, is: string, cut: boolean): Piece[] {
  const all = pieces([...was], [...is])
  const [before, last, end] = all.slice(-3)
  if (!cut || all.length < 4 || before?.both === undefined || last?.both !== undefined || end?.both !== '…') return all
  return last?.old && last.now ? all : [...all.slice(0, -3), { both: `${before.both}…` }]
}

/** What both texts have, as much of it as places the change before it and the one after. */
function around(text: string, first: boolean, last: boolean): string {
  const all = [...text]
  const [before, after] = [first ? 0 : AROUND, last ? 0 : AROUND]
  return all.length <= before + after ? text : `${all.slice(0, before).join('')}…${after ? all.slice(-after).join('') : ''}`
}

const clipped = (text: string) => ([...text].length > GONE ? `${[...text].slice(0, GONE).join('')}…` : text)

function Change({ change, names }: { change: ActivityChange; names: Names }) {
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
  const cut = [change.before, change.after].some((value) => value && 'text' in value && value.length !== undefined)
  return (
    <li>
      {name}
      <Long was={was} is={is} cut={cut} />
    </li>
  )
}

/** A long value: what differs from what it `was`, and at a press both whole. `cut` where the record has only a part of them. */
function Long({ was, is, cut }: { was: string | undefined; is: string | undefined; cut: boolean }) {
  const [open, setOpen] = useState(false)
  const parts = useMemo(() => apart(was ?? '', is ?? '', cut), [was, is, cut])
  const several = parts.filter(({ both }) => both === undefined).length > 1
  const whole = (side: 'old' | 'now') =>
    parts.map((part, i) => (part.both === undefined ? part[side] && <mark key={i}>{part[side]}</mark> : part.both))
  return (
    <button type="button" className="change-text" aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? (
        <>
          {was !== undefined && <del>{is === undefined ? was : whole('old')}</del>}
          <ins>{is === undefined ? '无' : was === undefined ? is : whole('now')}</ins>
        </>
      ) : (
        <>
          {parts.map((part, i) =>
            part.both === undefined ? (
              <Fragment key={i}>
                {part.old && <del>{clipped(part.old)}</del>}
                {part.now && <ins>{several ? clipped(part.now) : part.now}</ins>}
              </Fragment>
            ) : (
              around(part.both, i === 0, i === parts.length - 1)
            ),
          )}
        </>
      )}
    </button>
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
