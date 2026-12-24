/**
 * The built-in agent on the canvas, with no panel of its own: one line that grows out of the ✦ along the bottom edge,
 * where the row would unfold. Enter or its send button sends its words to the agent (`agentPrompt`), once until the
 * kernel has taken them. While this page's turn runs, the line says what the turn does and what it spent against its
 * cap beside 停止, and Enter steers the turn. ↑ and ↓ bring back earlier prompts with their receipts, and Escape folds
 * the line back into the star. The newest turn's receipt sits above the line (Receipt.tsx); one that stopped or failed
 * stays there with the line folded, until dismissed. With no provider logged in, the line says so and leads to the
 * Agent settings.
 */
import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import type { AgentTurn } from '@picreation/kernel/shared/agent'
import * as act from '../actions'
import { api, client } from '../bridge'
import type { Rect } from '../canvas/camera'
import { bounds } from '../canvas/geometry'
import { isEnter } from '../keys'
import * as icon from '../icons'
import { duration } from '../motion'
import { jump, placeAt } from '../places/places'
import { useStore, type Store } from '../store'
import { Stat } from '../ui/labels'
import { ReceiptCard } from './Receipt'
import { shownReceipt, spendText, walk } from './receiptText'

const GROW = { duration: 300, easing: 'cubic-bezier(.22,.8,.24,1)' }

/** The screen box of the line and the receipt above it, which stands outside the line's own box. */
function docked(): Rect | null {
  const parts = [...document.querySelectorAll('.agent-dock, .agent-dock .flyout.receipt')].map((el) => el.getBoundingClientRect())
  return bounds(parts.map((r) => ({ x: r.left, y: r.top, w: r.width, h: r.height })))
}

export function PromptLine({
  store,
  open,
  close,
  field,
  covered,
}: {
  store: Store
  open: boolean
  close(): void
  /** The field, which / puts the keys back in while the line is open. */
  field: RefObject<HTMLInputElement | null>
  /** Something else holds the place above the row, such as a question or a panel, so the receipt waits. */
  covered: boolean
}) {
  const agent = useStore(store, (s) => s.agent)
  const prompts = useStore(store, (s) => s.agentPrompts)
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set())
  const [undone, setUndone] = useState<ReadonlySet<string>>(new Set())
  // The line stays while it folds back, after it was closed.
  const [shown, setShown] = useState(open)
  if (open && !shown) setShown(true)
  const gone = useCallback(() => setShown(false), [])
  const [at, setAt] = useState(-1)
  const [draft, setDraft] = useState('')
  const running = agent?.running.find((t) => t.client === client)
  const receipt = agent && shownReceipt({ receipts: agent.receipts, prompts, at, open, running: running !== undefined, dismissed })
  const signedOut = agent !== null && !agent.providers.some((p) => p.loggedIn !== null)
  const text = at >= 0 ? (prompts[at]?.text ?? '') : draft

  // What the document held as this page sent its prompt, and the turn that took it. Once the turn's receipt is in and
  // the document holds what the receipt counts as made, the canvas brings that into sight above the receipt, which is
  // laid out by then. A turn may end before this page ever hears it run, so the receipt is what is waited for.
  const before = useRef<{ nodes: ReadonlySet<string>; turn?: string } | null>(null)
  const doc = useStore(store, (s) => s.doc)
  useLayoutEffect(() => {
    const was = before.current
    const ended = was?.turn !== undefined && !running && agent?.receipts.find((r) => r.turn === was.turn)
    if (!was || !ended) return
    const made = Object.keys(doc.nodes).filter((id) => !was.nodes.has(id))
    if (made.length < ended.counts.created) return
    before.current = null
    if (made.length) store.set({ bringIntoSight: { ids: made, clear: docked() } })
  }, [agent, running, doc, prompts, store])

  // Words on their way to the kernel: Enter again before it answers would send them twice.
  const [sending, setSending] = useState(false)
  /**
   * Sends `words`; `typed` ones were the field's, which then empties but for what is typed meanwhile, where a receipt's
   * 重试 leaves a draft alone.
   */
  const send = async (words: string, typed: boolean) => {
    if (!words || sending) return
    setSending(true)
    try {
      // The agent reads the project as the kernel has it.
      if (!(await act.allSaved('发送'))) return
      const sent = { nodes: new Set(Object.keys(store.state.doc.nodes)) }
      before.current = sent
      const { turn } = await api.agentPrompt(words)
      if (before.current === sent) before.current = { ...sent, turn }
      store.set({ agentPrompts: [{ turn, text: words }, ...store.state.agentPrompts] })
      if (typed) setDraft((now) => (now.trim() === words ? '' : now))
      setAt(-1)
    } catch (error) {
      act.failed(error)
    } finally {
      setSending(false)
    }
  }
  const retry = receipt && prompts.find((p) => p.turn === receipt.turn)?.text
  const keys = (e: KeyboardEvent<HTMLInputElement>) => {
    // An input method's keys pick its candidates.
    if (e.nativeEvent.isComposing) return
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault()
      setAt(walk(at, e.key === 'ArrowUp' ? 1 : -1, prompts.length))
    } else if (isEnter(e)) void send(text.trim(), true)
  }

  return (
    <>
      {receipt && !covered && (
        <ReceiptCard
          key={receipt.turn}
          store={store}
          receipt={receipt}
          undone={undone.has(receipt.turn)}
          onUndo={() => void act.undoTurn(store, receipt.turn).then((done) => done && setUndone((u) => new Set(u).add(receipt.turn)))}
          onRetry={retry ? () => void send(retry, false) : undefined}
          onDismiss={() => {
            setAt(-1)
            setDismissed((d) => new Set(d).add(receipt.turn))
          }}
        />
      )}
      {shown && (
        <Line closing={!open} onGone={gone} onEscape={close}>
          {signedOut ? (
            <p className="agent-note">
              先登录一个模型提供商
              <button
                className="link"
                onClick={() => {
                  close()
                  jump(store, placeAt('agent'))
                }}
              >
                去设置
              </button>
            </p>
          ) : (
            <input
              ref={field}
              className="agent-field"
              value={text}
              placeholder={running ? '补充一句，Agent 会接着做…' : '一句话告诉 Agent 要做什么…'}
              aria-label="让 Agent 做"
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => {
                setAt(-1)
                setDraft(e.target.value)
              }}
              onKeyDown={keys}
            />
          )}
          {running && <Running turn={running} />}
          {!signedOut && (
            <icon.IconButton label="发送" disabled={!text.trim() || sending} onClick={() => void send(text.trim(), true)}>
              <icon.Send />
            </icon.IconButton>
          )}
        </Line>
      )}
    </>
  )
}

/** What the running turn does and what it spent, beside 停止. */
function Running({ turn }: { turn: AgentTurn }) {
  const { label, tip, text } = spendText(turn)
  return (
    <>
      <span className="agent-status" data-tip={turn.status} aria-description={turn.status}>
        {turn.status}
      </span>
      <span className="agent-spend" data-tip={tip}>
        <Stat label={label} mono>
          {text}
        </Stat>
      </span>
      <button className="pill" onClick={() => void api.stopAgent(turn.turn).catch(act.failed)}>
        <icon.Stop />
        停止
      </button>
    </>
  )
}

/**
 * The line itself, which grows out of the star when it opens and goes back into it when it closes, then calls `onGone`;
 * opened again on the way, it grows back out from where it is.
 */
function Line({ closing, onGone, onEscape, children }: { closing: boolean; onGone(): void; onEscape(): void; children: ReactNode }) {
  const line = useRef<HTMLDivElement>(null)
  const growing = useRef<Animation | null>(null)
  useLayoutEffect(() => {
    const el = line.current
    if (!el) return
    growing.current = el.animate(
      [
        { clipPath: 'inset(0 100% 0 0 round 12px)', transform: 'translateX(-12px)' },
        { clipPath: 'inset(0 0 0 0 round 12px)', transform: 'none' },
      ],
      { ...GROW, duration: duration('unfold', GROW.duration), fill: 'both' },
    )
    el.querySelector<HTMLElement>('input, button')?.focus({ preventScroll: true })
  }, [])
  useLayoutEffect(() => {
    const animation = growing.current
    if (!animation) {
      if (closing) onGone()
      return
    }
    if (closing !== animation.playbackRate < 0) animation.reverse()
    animation.onfinish = closing ? onGone : null
  }, [closing, onGone])
  return (
    <div
      ref={line}
      className="agent-line"
      inert={closing}
      onKeyDown={(e) => {
        // Escape while an input method composes takes back what it composes.
        if (e.key !== 'Escape' || e.nativeEvent.isComposing) return
        // Only the line folds: on the canvas, Escape would also let go of the selection.
        e.stopPropagation()
        onEscape()
      }}
    >
      {children}
    </div>
  )
}
