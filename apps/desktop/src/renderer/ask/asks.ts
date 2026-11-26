/**
 * What the page makes of the kernel's questions (`asks`), apart from drawing them: which this tab shows and in what
 * order, what a key press answers, and the values typed into a question's fields as its answer.
 */
import type { AskField, AskValues, PendingAsk } from '@picreation/kernel/shared/ask'
import { validateAnswer } from '@picreation/kernel/shared/ask'

const NONE: ReadonlySet<string> = new Set()

/**
 * The questions tab `client` shows, oldest first: those put to it or to any page, less those it has `answered` already,
 * which the kernel takes off the list a moment after the answer arrives.
 */
export function visibleAsks(asks: readonly PendingAsk[], client: string, answered: ReadonlySet<string> = NONE): PendingAsk[] {
  return asks.filter((a) => (a.client === undefined || a.client === client) && !answered.has(a.id)).sort((a, b) => a.at - b.at)
}

export type Answer = 'accept' | 'decline'

/** The answer that is safe to give without reading: no to anything that cannot be taken back, yes to the rest. */
export const safeChoice = (ask: PendingAsk): Answer => (ask.danger ? 'decline' : 'accept')

/** Where a key was pressed while the card is open. */
export interface KeyAt {
  /** In a field outside the card, which keeps its keys. */
  elsewhere: boolean
  /** On one of the card's buttons, by the answer it gives. */
  choice: Answer | null
  /** On a choice in one of the question's fields. */
  radio: boolean
}

/**
 * What a key pressed while the card is open does: give an answer, stay with whatever has the focus ('native'), or
 * nothing at all (null). Enter gives the safe answer, and a button moved to with Tab answers as itself, except that only
 * a click says yes to what cannot be taken back. A held key repeats into the next question as it opens, unread.
 */
export function keyAnswer(
  ask: PendingAsk,
  key: Pick<KeyboardEvent, 'key' | 'repeat' | 'isComposing'>,
  at: KeyAt,
): Answer | 'native' | null {
  if (at.elsewhere || (key.key === 'Enter' && key.isComposing)) return 'native'
  if (key.key !== 'Escape' && key.key !== 'Enter') return 'native'
  if (key.repeat) return null
  if (key.key === 'Escape') return 'decline'
  if (at.radio || (at.choice && !(ask.danger && at.choice === 'accept'))) return 'native'
  return safeChoice(ask)
}

/** The question's two buttons, the safe one first. */
export function buttons(ask: PendingAsk): { choice: Answer; label: string }[] {
  const accept = { choice: 'accept' as const, label: ask.accept }
  const decline = { choice: 'decline' as const, label: ask.decline ?? '取消' }
  return ask.danger ? [decline, accept] : [accept, decline]
}

/** What the fields hold while the user fills them in: numbers as typed, so a half-typed one is not lost. */
export type Drafts = Record<string, string | boolean>

/** The fields as the card first shows them: each at its default, or empty. */
export function initialDrafts(fields: Record<string, AskField>): Drafts {
  return Object.fromEntries(
    Object.entries(fields).map(([key, field]): [string, string | boolean] => {
      if (field.type === 'boolean') return [key, field.default ?? false]
      if (field.type === 'number') return [key, field.default === undefined ? '' : String(field.default)]
      if (field.type === 'secret') return [key, '']
      return [key, field.default ?? '']
    }),
  )
}

/**
 * The answer's values from what the fields hold, or what is wrong in words for the user, checked as the kernel will
 * check them. A field left empty is left out, so it takes its default; one with no default (any secret, a text without
 * one) is then not filled in, rather than answered with nothing.
 */
export function valuesOf(fields: Record<string, AskField>, drafts: Drafts): { ok: true; values: AskValues } | { ok: false; error: string } {
  const given: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(fields)) {
    const draft = drafts[key]
    if (draft === undefined) continue
    if (typeof draft === 'boolean') given[key] = draft
    else if (field.type === 'number') {
      if (draft.trim() !== '') given[key] = Number(draft)
    } else if (draft !== '' || ('default' in field && field.default !== undefined)) given[key] = draft
  }
  return validateAnswer(fields, given)
}

/** How long to count down in words before a question ends unanswered. */
const COUNTDOWN_MS = 30_000

/** The whole seconds a question has left once it is near its end; null before then. */
export function secondsLeft(ask: PendingAsk, now: number): number | null {
  const left = ask.expiresAt - now
  return left > COUNTDOWN_MS ? null : Math.max(0, Math.ceil(left / 1000))
}

/**
 * The address a link detail may open, or null to show it as words only. Anyone who can ask may write the link, and a
 * `javascript:` one would run in the page; the window opens only https addresses anyway.
 */
export const safeLink = (url: string): string | null => (URL.parse(url)?.protocol === 'https:' ? url : null)
