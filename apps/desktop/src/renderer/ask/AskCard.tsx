/**
 * The page's one place for the kernel's questions (`Ask`), and on a server for devices asking to join the person's
 * account (`joinAsk`): a card that unfolds out of the star in the corner, the
 * oldest question for this tab first, and folds back into it once answered here or anywhere else. While it is open
 * the canvas's keys rest; Enter says yes to an ordinary question, only a click says yes to something that cannot be
 * taken back, and Escape says no. A question about a picture first brings it into view and makes it flash, so it is
 * answered knowing which.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { AskField, AskReply, PendingAsk } from '@picreation/kernel/shared/ask'
import { readImage } from '@picreation/kernel/shared/image'
import { KernelError } from '@picreation/kernel/shared/rpc'
import { failed } from '../actions'
import { client } from '../bridge'
import { Choice } from '../canvas/controls'
import { nodeRect } from '../canvas/geometry'
import type { Navigation } from '../canvas/navigation'
import { isTyping } from '../keys'
import { holdModal } from '../modal'
import { duration } from '../motion'
import { useStore, type Store } from '../store'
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

/** `onShown` hears whether the card is on screen, which it is not while a question waits if drawing it failed. */
export function AskCard({ store, navigation, onShown }: { store: Store; navigation: Navigation; onShown(shown: boolean): void }) {
  const asks = useStore(store, (s) => s.asks)
  const joins = useStore(store, (s) => s.joins)
  const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set())
  const shown = visibleAsks(pageAsks(asks, joins), client, answered)
  const ask = shown[0]
  // The question last shown stays while the card folds away, after it left the list.
  const [held, setHeld] = useState<PendingAsk | null>(null)
  if (ask && ask.id !== held?.id) setHeld(ask)
  const gone = useCallback(() => setHeld(null), [])
  const current = ask ?? held
  const showing = current !== null
  const subject = ask?.origin.node
  useEffect(() => {
    const node = subject ? store.state.doc.nodes[subject] : undefined
    const p = readImage(node)
    if (subject && node && p) navigation.goTo(nodeRect(node, p), { pulse: subject })
  }, [subject, store, navigation])
  useEffect(() => {
    if (!showing) return
    onShown(true)
    return () => onShown(false)
  }, [showing, onShown])
  if (!current) return null
  return (
    <Card
      key={current.id}
      ask={current}
      waiting={shown.length}
      closing={!ask}
      onAnswered={(id) => setAnswered((a) => new Set(a).add(id))}
      onGone={gone}
    />
  )
}

function Card({
  ask,
  waiting,
  closing,
  onAnswered,
  onGone,
}: {
  ask: PendingAsk
  /** The questions waiting for this tab, this one included. */
  waiting: number
  closing: boolean
  onAnswered(id: string): void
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

  // It grows out of the star, from nearly no size at the corner to its place, and goes back the same way.
  useLayoutEffect(() => {
    const el = card.current
    if (!el) return
    const box = el.getBoundingClientRect()
    const star = { x: 46, y: innerHeight - 42 }
    const folded = { transform: `translate(${star.x - box.x - box.width / 2}px, ${star.y - box.y - box.height / 2}px) scale(0.05)` }
    unfolding.current = el.animate([folded, { transform: 'none' }], {
      ...UNFOLD,
      duration: duration('unfold', UNFOLD.duration),
      fill: 'both',
    })
    // The safe answer has the focus, so a key pressed without reading gives it; a question to fill in starts at its first
    // field. Someone typing elsewhere keeps their field, or the rest of what they type, and its Enter, would answer.
    const before = document.activeElement
    if (isTyping(before)) return
    const first = ask.danger ? '[data-choice="decline"]' : 'input, [role="radio"], [data-choice="accept"]'
    el.querySelector<HTMLElement>(first)?.focus({ preventScroll: true })
    return () => {
      if (before instanceof HTMLElement && before.isConnected) before.focus({ preventScroll: true })
    }
  }, [ask.danger])

  useLayoutEffect(() => {
    if (!closing) return
    const animation = unfolding.current
    if (!animation) return onGone()
    animation.onfinish = onGone
    animation.reverse()
  }, [closing, onGone])

  // The canvas's keys rest while a question waits; its card is drawn over every other, so Escape is its own.
  useEffect(() => holdModal('ask', true), [])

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
      () => onAnswered(ask.id),
      (e: unknown) => {
        setSending(false)
        if (e instanceof KernelError && e.code === 'invalid') setError(e.message)
        // It ended meanwhile, answered in another window or out of time; the list drops it in a moment anyway.
        else if (e instanceof KernelError && e.code === 'not-found') onAnswered(ask.id)
        else failed(e)
      },
    )
  }

  useEffect(() => {
    if (closing) return
    const key = (e: KeyboardEvent) => {
      const target = e.target instanceof HTMLElement ? e.target : null
      const choice = target?.closest('[data-choice]')?.getAttribute('data-choice')
      const result = keyAnswer(ask, e, {
        elsewhere: isTyping(target) && !card.current?.contains(target),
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
  return (
    <div ref={card} className="flyout ask" role="alertdialog" aria-label={ask.title} inert={closing}>
      <header className="ask-head">
        <span className="quiet">{ask.origin.label}</span>
        {waiting > 1 && (
          <span data-tip={`${waiting} 个询问等待回答`}>
            <CountBadge count={waiting} />
          </span>
        )}
      </header>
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
              onClick={() => answer(b.choice)}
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
          <input
            type={field.type === 'secret' ? 'password' : 'text'}
            inputMode={field.type === 'number' ? 'decimal' : undefined}
            value={typeof value === 'string' ? value : ''}
            aria-label={field.title}
            autoComplete="off"
            spellCheck={false}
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
