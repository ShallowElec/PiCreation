/**
 * The built-in agent shares its draft with the studio. Its progress stays when the field folds, even as an edit turns
 * the page. Enter sends or steers, Shift+Enter adds a line, ↑ and ↓ recall earlier prompts, and Escape folds the line.
 * What the turn came to shows at the top right (Receipt.tsx).
 */
import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import type { AgentTurn } from '@picreation/kernel/shared/agent'
import * as act from '../actions'
import { api, client } from '../bridge'
import { isEnter } from '../keys'
import * as icon from '../icons'
import { duration } from '../motion'
import { jump, placeAt } from '../places/places'
import { useStore, type State, type Store } from '../store'
import { Stat } from '../ui/labels'
import { Progress } from './Progress'
import { spendText, walk } from './receiptText'
import { hasSheet } from './results'

const GROW = { duration: 300, easing: 'cubic-bezier(.22,.8,.24,1)' }

export function PromptLine({
  store,
  open,
  close,
  field,
}: {
  store: Store
  open: boolean
  close(): void
  /** The field, which / puts the keys back in while the line is open. */
  field: RefObject<HTMLTextAreaElement | null>
}) {
  const agent = useStore(store, (s) => s.agent)
  const prompts = useStore(store, (s) => s.agentPrompts)
  const proposals = useStore(store, (s) => s.agentDrafts)
  const [proposal] = proposals
  // The line stays while it folds back, after it was closed.
  const [shown, setShown] = useState(open)
  if (open && !shown) setShown(true)
  const gone = useCallback(() => setShown(false), [])
  const [at, setAt] = useState(-1)
  const draft = useStore(store, (s) => s.agentDraft)
  const running = agent?.running.findLast((t) => t.client === client)
  const work = useStore(store, (s) => running && s.agents.find((a) => a.id === running.turn))
  const onPage = useStore(store, hasSheet)
  const issue = useStore(store, issueOf)
  const signedOut = agent !== null && !agent.providers.some((p) => p.loggedIn !== null)
  const text = at >= 0 ? (prompts[at]?.text ?? '') : draft

  const sending = useStore(store, (s) => s.agentSending !== null)
  const dismissDraft = () => store.set({ agentDrafts: store.state.agentDrafts.slice(1) })
  /** Only the explicit draft button can send a proposal. */
  const send = async (suggestion?: typeof proposal) => {
    const words = (suggestion?.text ?? text).trim()
    if (!words || !(await act.askAgent(store, words, !suggestion))) return
    if (suggestion) {
      if (store.state.agentDrafts[0] === suggestion) dismissDraft()
      return
    }
    setAt(-1)
  }
  const keys = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // An input method's keys pick its candidates.
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || e.shiftKey) return
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      const { selectionStart, selectionEnd } = e.currentTarget
      const up = e.key === 'ArrowUp'
      if (selectionStart !== selectionEnd || (up ? text.slice(0, selectionStart) : text.slice(selectionEnd)).includes('\n')) return
      e.preventDefault()
      setAt(walk(at, up ? 1 : -1, prompts.length))
    } else if (isEnter(e)) {
      // The default line break would count as a new edit taking over from the agent.
      e.preventDefault()
      if (!e.repeat) void send()
    }
  }

  const status =
    running &&
    !work?.stopped &&
    (work?.waiting ? <span className="agent-status">等待你确认</span> : <Progress turn={running} surface={shown ? 'prompt' : 'glance'} />)
  const note = !running && !text && !proposal ? issue : undefined
  if (!shown)
    return onPage && (status || note) ? (
      <div className="agent-glance">
        <strong>Agent</strong>
        {status || <span className="agent-status agent-issue">{note}</span>}
      </div>
    ) : null
  return (
    <Line closing={!open} onGone={gone} onEscape={close}>
      {proposal && (
        <div className="agent-proposal">
          <label>
            <bdi>{proposal.name}</bdi> 拟稿
            <textarea
              autoFocus
              aria-label={`${proposal.name} 拟稿`}
              value={proposal.text}
              rows={3}
              onChange={(e) => store.set({ agentDrafts: [{ ...proposal, text: e.target.value }, ...proposals.slice(1)] })}
            />
          </label>
          {proposals.length > 1 && <span>还有 {proposals.length - 1} 份</span>}
          <button type="button" className="link quiet-link" disabled={sending} onClick={dismissDraft}>
            不用
          </button>
          <button
            type="button"
            className="btn small"
            disabled={signedOut || sending || !proposal.text.trim()}
            onClick={() => void send(proposal)}
          >
            发送草稿
          </button>
        </div>
      )}
      {status && running && <Running turn={running} status={status} />}
      {note && <span className="agent-status agent-issue">{note}</span>}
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
        <textarea
          ref={field}
          rows={1}
          className="agent-field"
          value={text}
          placeholder={running ? '补充一句，小派会接着做…' : '告诉小派你想做什么…'}
          aria-label="让 Agent 做"
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            setAt(-1)
            store.set({ agentDraft: e.target.value })
          }}
          onKeyDown={keys}
        />
      )}
      {running && !work?.stopped && (
        <button className="pill" onClick={() => void api.stopAgent(running.turn).catch(act.failed)}>
          <icon.Stop />
          停止
        </button>
      )}
      {!signedOut && (
        <icon.IconButton label="发送" disabled={!text.trim() || sending} onClick={() => void send()}>
          <icon.Send />
        </icon.IconButton>
      )}
    </Line>
  )
}

/** A receipt need not open over the edit it followed. Keep its explanation here until the person has seen it. */
function issueOf(state: State): string | undefined {
  const turn = state.agentPrompts[0]?.turn
  if (!turn || state.question || state.result) return
  const result = state.results.findLast(({ end }) => end.turn === turn)
  if (!result || result.gone || result.seen || result.background) return
  const { end } = result
  if (end.outcome === 'failed') return end.reason
  const film = state.agent?.creation
  if (film?.turn === turn && (film.state === 'blocked' || film.state === 'partial' || film.state === 'interrupted'))
    return [film.reason, film.next && `下一步：${film.next}`].filter(Boolean).join(' · ')
}

/** Never make the current action compete with the steering field or stop button for space. */
function Running({ turn, status }: { turn: AgentTurn; status: ReactNode }) {
  const { label, tip, text } = spendText(turn)
  return (
    <div className="agent-progress">
      {status}
      <span className="agent-spend" data-tip={tip}>
        <Stat label={label} mono>
          {text}
        </Stat>
      </span>
    </div>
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
    const ms = duration('unfold', GROW.duration)
    // A zero-length animation has no distance to reverse and may never signal the fold.
    if (ms)
      growing.current = el.animate(
        [
          { clipPath: 'inset(0 100% 0 0 round 12px)', transform: 'translateX(-12px)' },
          { clipPath: 'inset(0 0 0 0 round 12px)', transform: 'none' },
        ],
        { ...GROW, duration: ms, fill: 'both' },
      )
    el.querySelector<HTMLElement>('textarea, button')?.focus({ preventScroll: true })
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
        if (e.key !== 'Escape' || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
        // Only the line folds: on the canvas, Escape would also let go of the selection.
        e.stopPropagation()
        onEscape()
      }}
    >
      {children}
    </div>
  )
}
