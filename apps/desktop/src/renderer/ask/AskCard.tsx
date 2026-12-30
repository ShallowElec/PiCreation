/**
 * The page's one place for the kernel's questions (`Ask`), and on a server for devices asking to join the person's
 * account (`joinAsk`): a card in the window's bottom-left corner,
 * which unfolds out of the corner where ☰ is, the oldest question for this tab first, and folds back once answered here or anywhere else. While it is open
 * the canvas's keys rest; Enter says yes to an ordinary question, only a click says yes to something that cannot be
 * taken back, and Escape says no. A question about a picture first brings it into view and makes it flash, so it is
 * answered knowing which. A page may claim questions about what it shows, as the Agent page a login's under its
 * provider's row, and ask them there instead (`only`).
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { AskField, AskReply, PendingAsk } from '@picreation/kernel/shared/ask'
import { readImage } from '@picreation/kernel/shared/image'
import { KernelError } from '@picreation/kernel/shared/rpc'
import { failed } from '../actions'
import { client } from '../bridge'
import { Choice } from '../canvas/controls'
import { nodeRect } from '../canvas/geometry'
import type { Navigation } from '../canvas/navigation'
import { isPressable, isTyping } from '../keys'
import { holdModal, ownsKeys } from '../modal'
import { duration } from '../motion'
import { useStore, type Store } from '../store'
import { SecretInput } from '../ui/inputs'
import { CountBadge } from '../ui/labels'
import { Meter } from '../ui/meters'
import { Details } from './Details'
import {
  buttons,
  COUNTDOWN,
  initialDrafts,
  keyAnswer,
  pageAsks,
  safeChoice,
  secondsLeft,
  sendAnswer,
  valuesOf,
  visibleAsks,
  type Answer,
  type Drafts,
} from './asks'

const UNFOLD = { duration: 300, easing: 'cubic-bezier(.22,.8,.24,1)' }

/** The questions the pages drawn now ask beside what they are about, which the corner leaves to them. */
const claims = new Set<(ask: PendingAsk) => boolean>()
const heard = new Set<() => void>()
let claimed = 0
const hear = (changed: () => void) => {
  heard.add(changed)
  return () => void heard.delete(changed)
}
const tell = () => {
  claimed++
  for (const changed of heard) changed()
}

/**
 * While the caller is drawn, the questions `claim` matches are its own to ask, with an `AskCard` of `only` beside what
 * they are about, and the corner leaves them out. Claimed in the layout phase, before a question that arrives with the
 * page is painted in the corner; `claim` is kept as first given.
 */
export function useClaimAsks(claim: (ask: PendingAsk) => boolean): void {
  useLayoutEffect(() => {
    claims.add(claim)
    tell()
    return () => {
      claims.delete(claim)
      tell()
    }
  }, [claim])
}

/**
 * In the corner by default, the questions no page claimed; with `only`, those it matches, asked where the caller draws
 * the card, as part of its page. `onShown` hears whether the card is on screen, which it is not while a question waits
 * if drawing it failed.
 */
export function AskCard({
  store,
  navigation,
  onShown,
  only,
}: {
  store: Store
  navigation?: Navigation
  onShown?: (shown: boolean) => void
  only?: (ask: PendingAsk) => boolean
}) {
  const asks = useStore(store, (s) => s.asks)
  const joins = useStore(store, (s) => s.joins)
  const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set())
  useSyncExternalStore(hear, () => claimed)
  const mine = only ?? ((a: PendingAsk) => ![...claims].some((claim) => claim(a)))
  const shown = visibleAsks(pageAsks({ asks, joins }), client, answered).filter(mine)
  const first = useStore(store, (s) => s.askFirst)
  const ask = shown.find((a) => a.id === first?.id) ?? shown[0]
  // The question last shown stays while the card folds away, after it left the list.
  const [held, setHeld] = useState<PendingAsk | null>(null)
  if (ask && ask.id !== held?.id) setHeld(ask)
  const gone = useCallback(() => setHeld(null), [])
  // One a page claimed meanwhile is asked there, so it does not fold away here.
  const current = ask ?? (held && mine(held) ? held : null)
  const showing = current !== null
  const subject = ask?.origin.node
  useEffect(() => {
    const node = subject ? store.state.doc.nodes[subject] : undefined
    const p = readImage(node)
    if (subject && node && p) navigation?.goTo(nodeRect(node, p), { pulse: subject })
  }, [subject, store, navigation, first])
  useEffect(() => {
    if (!showing || !onShown) return
    onShown(true)
    return () => onShown(false)
  }, [showing, onShown])
  if (!current) return null
  return (
    <Card
      key={current.id}
      ask={current}
      waiting={shown.length}
      inline={only !== undefined}
      closing={!ask}
      sought={first?.id === current.id ? first : null}
      onAnswered={() => setAnswered((a) => new Set([...a, current.id]))}
      onGone={gone}
    />
  )
}

const focusSafe = (card: HTMLElement | null, safe: Answer | null) => {
  const selector = safe === 'decline' ? '[data-choice="decline"]' : 'input, [role="radio"], [data-choice="accept"]'
  const target = safe === null ? card : card?.querySelector<HTMLElement>(selector)
  target?.focus({ preventScroll: true })
}

function Card({
  ask,
  waiting,
  inline,
  closing,
  sought,
  onAnswered,
  onGone,
}: {
  ask: PendingAsk
  /** The questions waiting for this tab, this one included. */
  waiting: number
  /** Asked in a page, which it neither unfolds into nor folds back. */
  inline: boolean
  closing: boolean
  /** The person asked to see it just now, so the keys come to it. */
  sought: object | null
  onAnswered(): void
  onGone(): void
}) {
  const card = useRef<HTMLDivElement>(null)
  const unfolding = useRef<Animation | null>(null)
  const fields = ask.fields ?? {}
  const [drafts, setDrafts] = useState(() => initialDrafts(fields))
  const [error, setError] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  // Enter was pressed where only a click answers.
  const [clickOnly, setClickOnly] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const safe = safeChoice(ask)

  // It grows out of the corner whose ☰ says that it waits, from nearly no size to its place, and goes back the same way.
  useLayoutEffect(() => {
    const el = card.current
    if (!el) return
    if (!inline) {
      const box = el.getBoundingClientRect()
      const from = { x: 32, y: 24 }
      const folded = { transform: `translate(${from.x - box.x - box.width / 2}px, ${from.y - box.y - box.height / 2}px) scale(0.05)` }
      unfolding.current = el.animate([folded, { transform: 'none' }], {
        ...UNFOLD,
        duration: duration('unfold', UNFOLD.duration),
        fill: 'both',
      })
    }
    // The safe answer has the focus, so a key pressed without reading gives it; a question to fill in starts at its first
    // field. Someone typing elsewhere keeps their field, or the rest of what they type, and its Enter, would answer.
    const before = document.activeElement
    if (isTyping(before)) return
    focusSafe(el, safe)
    return () => {
      if (before instanceof HTMLElement && before.isConnected) before.focus({ preventScroll: true })
    }
  }, [safe, inline])

  useEffect(() => {
    if (sought) focusSafe(card.current, safe)
  }, [sought, safe])

  useLayoutEffect(() => {
    if (!closing) return
    const animation = unfolding.current
    if (!animation) return onGone()
    animation.onfinish = onGone
    animation.reverse()
  }, [closing, onGone])

  // The canvas's keys rest while a question waits; its card is drawn over every other, so Escape is its own.
  useEffect(() => holdModal('ask', { above: true }), [])

  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(tick)
  }, [])

  const answer = (choice: Answer) => {
    if (sending || closing) return
    let reply: AskReply = { action: 'decline' }
    if (choice === 'accept') {
      const checked = valuesOf(fields, drafts)
      if (!checked.ok) return setError(checked.error)
      reply = { action: 'accept', values: checked.values }
    }
    setSending(true)
    sendAnswer(ask, reply).then(
      (sent) => (sent === false ? setSending(false) : onAnswered()),
      (e: unknown) => {
        setSending(false)
        if (e instanceof KernelError && e.code === 'invalid') setError(e.message)
        // It ended meanwhile, answered in another window or out of time; the list drops it in a moment anyway.
        else if (e instanceof KernelError && e.code === 'not-found') onAnswered()
        else failed(e)
      },
    )
  }

  useEffect(() => {
    if (closing) return
    const key = (e: KeyboardEvent) => {
      // A menu open in a field of the question takes its keys, Escape to close it and Enter to pick from it.
      if (!ownsKeys('ask')) return
      const target = e.target instanceof HTMLElement ? e.target : null
      const choice = target?.closest('[data-choice]')?.getAttribute('data-choice')
      const result = keyAnswer(ask, e, {
        elsewhere: !card.current?.contains(target) && (isTyping(target) || (inline && e.key === 'Enter' && isPressable(target))),
        link: !!target && !!card.current?.contains(target) && target.matches('a[href], button.ask-copy'),
        choice: choice === 'accept' || choice === 'decline' ? choice : null,
        radio: target?.getAttribute('role') === 'radio',
      })
      if (result === 'native') return
      // Kept from the button too, which would otherwise answer as itself.
      e.preventDefault()
      e.stopImmediatePropagation()
      if (result === 'click') setClickOnly(true)
      else if (result) answer(result)
    }
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  })

  const left = secondsLeft(ask, now)
  const caption = ask.origin.label === ask.title ? null : ask.origin.label
  return (
    <div
      ref={card}
      className={inline ? 'flyout ask inline' : 'flyout ask'}
      role="alertdialog"
      aria-label={ask.title}
      tabIndex={safe === null ? -1 : undefined}
      inert={closing}
    >
      {(caption || waiting > 1) && (
        <header className="ask-head">
          <span className="quiet">{caption}</span>
          {waiting > 1 && (
            <span data-tip={`${waiting} 个询问等待回答`}>
              <CountBadge count={waiting} />
            </span>
          )}
        </header>
      )}
      <h3>{ask.title}</h3>
      {ask.message && <p className="ask-text">{ask.message}</p>}
      <Details details={ask.details ?? []} />
      {Object.entries(fields).map(([key, field]) => (
        <FieldRow
          key={key}
          field={field}
          value={drafts[key]}
          onChange={(value) => {
            setError(null)
            setDrafts((d): Drafts => ({ ...d, [key]: value }))
          }}
        />
      ))}
      {error && <p className="bad">{error}</p>}
      {clickOnly && <p className="quiet">这项操作无法撤销，请点按钮确认</p>}
      <footer className="ask-foot">
        <span className="ask-countdown quiet">
          {left !== null && (
            <>
              还剩 {left} 秒
              <Meter value={left} max={COUNTDOWN} />
            </>
          )}
        </span>
        <span className="ask-buttons">
          {buttons(ask).map((b) => (
            <button
              key={b.choice}
              className={`pill${b.choice === safe ? ' primary' : ''}${ask.danger && b.choice === 'accept' ? ' danger' : ''}`}
              data-choice={b.choice}
              disabled={sending}
              // The second press of a double click would answer what the first brought up, unread.
              onClick={({ detail }) => detail > 1 || answer(b.choice)}
            >
              {b.label}
              {b.key && <kbd aria-hidden="true">{b.key}</kbd>}
            </button>
          ))}
        </span>
      </footer>
    </div>
  )
}

function FieldRow({
  field,
  value,
  onChange,
}: {
  field: AskField
  value: string | boolean | undefined
  onChange(value: string | boolean): void
}) {
  const control = () => {
    switch (field.type) {
      case 'boolean':
        return (
          <Choice
            value={value ? 'yes' : 'no'}
            options={[
              { value: 'yes', label: '是' },
              { value: 'no', label: '否' },
            ]}
            onChange={(v) => onChange(v === 'yes')}
          />
        )
      case 'choice':
        return (
          <Choice
            value={typeof value === 'string' ? value : ''}
            options={field.options.map((o) => ({ value: o.value, label: o.title }))}
            onChange={onChange}
          />
        )
      case 'text':
      case 'secret':
      case 'number':
        return (
          <SecretInput
            masked={field.type === 'secret'}
            inputMode={field.type === 'number' ? 'decimal' : undefined}
            value={typeof value === 'string' ? value : ''}
            aria-label={field.title}
            onChange={(e) => onChange(e.currentTarget.value)}
          />
        )
    }
  }
  // Not a label: a click on its words would pick the first of a row of choices.
  return (
    <div className="ask-field">
      <span>{field.title}</span>
      {field.description && <small>{field.description}</small>}
      {control()}
    </div>
  )
}
