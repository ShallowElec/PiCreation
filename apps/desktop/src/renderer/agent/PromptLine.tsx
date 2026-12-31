/**
 * The built-in agent shares its draft with the studio. Its progress stays when the field folds, even as an edit turns
 * the page. Enter sends or steers, Shift+Enter adds a line, ↑ and ↓ recall earlier prompts, and Escape folds the line.
 * What the turn came to shows at the top right (Receipt.tsx).
 */
import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import type { AgentTurn } from '@picreation/kernel/shared/agent'
import * as act from '../actions'
import { api, client } from '../bridge'
import { timecode } from '../film/assemble'
import { isEnter } from '../keys'
import * as icon from '../icons'
import { stayed } from '../modal'
import { duration } from '../motion'
import { jump, placeAt } from '../places/places'
import { holds, useStore, type State, type Store } from '../store'
import { Stat } from '../ui/labels'
import { ChangeLink, CutActivity, useProposal } from './CutControls'
import { CutReceipt } from './CutReceipt'
import { editingStep, pageTurn } from './follow'
import { Progress } from './Progress'
import { refersToClip, restoreFor, usePromptScope } from './promptScope'
import { cutOutcome, spendText, walk } from './receiptText'
import { hasSheet, openResult, receiptOf, resultReason } from './results'
import { TaskActions } from './TaskActions'
import { useCutDesk } from './useCutDesk'
import './presence.css'

const GROW = { duration: 300, easing: 'cubic-bezier(.22,.8,.24,1)' }

export function PromptLine({
  store,
  open,
  close,
  field,
  covered = false,
}: {
  store: Store
  open: boolean
  close(byKey?: boolean): void
  /** The field, which / puts the keys back in while the line is open. */
  field: RefObject<HTMLTextAreaElement | null>
  /** A question, export or another panel has the space above the line. */
  covered?: boolean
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
  if (at >= prompts.length) setAt(-1)
  const draft = useStore(store, (s) => s.agentDraft)
  const running = pageTurn(store.state)
  const workspace = useStore(store, (s) => s.workspace)
  const onFilm = workspace !== 'canvas'
  const review = useStore(store, (s) => s.agentReview)
  const manual = useStore(store, (s) => s.agentManual === running?.turn)
  const { desk, refreshing, loading, error } = useCutDesk(store)
  const pending = desk?.visits.findLast((v) => v.state === 'pending')
  const recent = pending ?? desk?.visits.at(-1)
  // A cut to review opens once the person has answered the question or left the panel open now.
  const cornerOpen = useStore(store, (s) => s.cornerOpen)
  useProposal(store, desk, pending, manual, covered || cornerOpen)
  const reviewing = useStore(
    store,
    (s) => s.workspace === 'edit' && !!s.agentVisit && s.agentVisit.turn === (desk ?? refreshing)?.turn && s.panels.edit?.right !== false,
  )
  const work = useStore(store, (s) => running && s.agents.find((a) => a.id === running.turn))
  const onPage = useStore(store, hasSheet)
  const issue = useStore(store, issueOf)
  const signedOut = agent !== null && !agent.providers.some((p) => p.loggedIn !== null)
  const mayLogin = useStore(store, (s) => holds(s, 'own'))
  const canAsk = useStore(store, (s) => s.online && !s.paused && !s.closed && !s.signedOut && holds(s, 'edit'))
  const documentId = useStore(store, (s) => s.documentId)
  const principal = useStore(store, (s) => s.principal)
  const revisit = useStore(store, (s) => s.openAgent)
  useLayoutEffect(() => {
    if (revisit) setAt(-1)
  }, [revisit])
  const resumed = at >= 0 && prompts[at]?.resumed
  const text = at >= 0 ? (prompts[at]?.text ?? '') : draft
  const here = usePromptScope(store, open && workspace === 'edit')
  const scope = here?.box || here?.range || here?.selectedIds.length ? here : undefined
  const correction = open && !resumed ? restoreFor(text, here, desk) : undefined
  const clarify = correction && 'message' in correction ? correction : undefined
  const inspect = pending ?? clarify?.visit ?? recent
  const blocked = clarify ? (loading ? '正在读取剪辑改动…' : (error ?? clarify.message)) : undefined
  const [choice, setChoice] = useState<{ scope: NonNullable<typeof scope>; include: boolean }>()
  if (choice && choice.scope !== scope) setChoice(undefined)
  const include = scope && at < 0 && (choice?.include ?? !running)
  const label = scope?.box ? (scope.range ? '画面选框和选段' : '画面选框') : scope?.range ? '选段' : '所选片段'

  const sending = useStore(store, (s) => s.agentSending !== null)
  const dismissDraft = () => store.set({ agentDrafts: store.state.agentDrafts.slice(1) })
  /** Only the explicit draft button can send a proposal. */
  const send = async (suggestion?: typeof proposal) => {
    const words = (suggestion?.text ?? text).trim()
    if (!words || !canAsk || signedOut || (!suggestion && resumed)) return
    if (!suggestion && blocked) return act.tell({ message: blocked })
    const restore = correction && 'desk' in correction ? correction : undefined
    const location = !suggestion && include && !restore ? scope : undefined
    if (!(await act.askAgent(store, words, suggestion ? undefined : { location, restore }))) return
    if (suggestion) {
      if (store.state.agentDrafts[0] === suggestion) dismissDraft()
      return
    }
    if (location) setChoice({ scope: location, include: false })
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
  const changes = error ? (
    <button className="link agent-desk-error" type="button" data-tip={error} onClick={() => store.set({ agentDesk: null })}>
      改动加载失败 · 重试
    </button>
  ) : loading ? (
    <span className="quiet" role="status">
      {running?.desk?.pending ? '待确认 · 正在加载…' : '正在读取剪辑改动…'}
    </span>
  ) : desk && inspect ? (
    <ChangeLink store={store} desk={desk} visit={inspect} />
  ) : null
  const turn = prompts[open && at >= 0 ? at : 0]?.turn
  const inSheet = useStore(store, (s) => !!s.result || !!s.question)
  const receipt = !running && !inSheet && !covered && !reviewing && agent?.receipts.find((r) => r.client === client && r.turn === turn)
  // Private answers have no copy in 活动. Link back to the matching sheet while this page still holds the reply.
  const reply = useStore(store, (s) => {
    if (!open || !onPage || !receipt || receipt.outcome !== 'done' || receipt.exportId || !receipt.reply) return
    const previous = s.results.findLast(({ end }) => end.turn === turn && receiptOf(s, end) === receipt)
    if (previous && !previous.end.said && (previous.gone || at >= 0)) return previous.end.id
  })
  const [dismissed, setDismissed] = useState<string>()
  const result = receipt && ((open && at >= 0) || dismissed !== turn) && (cutOutcome(receipt.outcome) || (open && receipt.exportId)) && (
    <CutReceipt
      store={store}
      receipt={receipt}
      key={receipt.turn}
      onDismiss={() => {
        setDismissed(receipt.turn)
        setAt(-1)
      }}
    />
  )
  const editing = running && (editingStep(running.step) || running.desk || running.pause || running.stopping || (shown && onFilm))
  const activity = running
    ? status &&
      editing && (
        <CutActivity
          key={running.turn}
          store={store}
          turn={running}
          manual={manual}
          recent={work?.waiting ? undefined : recent}
          compact={!shown && !onFilm}
          changes={changes}
          status={status}
        />
      )
    : !reviewing &&
      changes && (
        <>
          {changes}
          {shown && !result && recent && <span className="agent-reason">{recent.reason}</span>}
        </>
      )
  const tasks = canAsk && principal.kind !== 'agent' && !!documentId && agent && !running && !covered && (
    <TaskActions
      key={JSON.stringify([documentId, principal.id, principal.account, store.cuts, agent.receipts[0]?.turn])}
      store={store}
      folded={!shown && !activity && !result}
      film={open && onFilm && !signedOut}
      onStarted={() => setAt(-1)}
    />
  )
  const note = !running && !text && !proposal && !result ? issue : undefined
  if (!shown) {
    if (!onPage) return null
    if (activity || result)
      return (
        <div className="agent-line folded">
          {result}
          {activity}
          {tasks}
        </div>
      )
    return (
      <>
        {(status || note) && (
          <div className="agent-glance">
            <strong>Agent</strong>
            {status || <span className="agent-status agent-issue">{note}</span>}
            {status && (
              <icon.IconButton label="展开小派" small onClick={() => store.set({ openAgent: true })}>
                <icon.ChevronDown />
              </icon.IconButton>
            )}
          </div>
        )}
        {tasks}
      </>
    )
  }
  return (
    <Line closing={!open} onGone={gone} onEscape={() => close(true)} field={field}>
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
      {status && running && !editing && <Running turn={running} status={status} />}
      {result}
      {reply && (
        <button type="button" className="agent-changes-link" data-pending="false" onClick={() => openResult(store, reply)}>
          {at >= 0 ? '查看回复' : '查看上轮回复'}
        </button>
      )}
      {note && <span className="agent-status agent-issue">{note}</span>}
      {signedOut ? (
        <p className="agent-note">
          {mayLogin ? '先登录一个模型提供商' : '请项目所有者先登录一个模型提供商'}
          {mayLogin && (
            <button
              className="link"
              onClick={() => {
                if (stayed()) return
                close()
                jump(store, placeAt('agent'))
              }}
            >
              去设置
            </button>
          )}
        </p>
      ) : (
        <textarea
          ref={field}
          rows={1}
          className="agent-field"
          value={text}
          readOnly={resumed}
          placeholder={
            include
              ? `让小派调整${label}…`
              : running
                ? '补充一句，小派会接着做…'
                : workspace === 'edit'
                  ? '让小派剪辑当前版本…'
                  : '告诉小派你想做什么…'
          }
          aria-label="让 Agent 做"
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            setAt(-1)
            const agentDraft = e.target.value
            const pin = running && !manual && here && (include || refersToClip.test(agentDraft.trimStart()))
            store.set({ agentDraft, ...(pin && { agentManual: running.turn, agentSeek: null }) })
          }}
          onKeyDown={keys}
        />
      )}
      {tasks}
      {!signedOut && !running && (
        <button
          type="button"
          className="agent-review"
          disabled={sending}
          aria-pressed={review}
          data-tip={review ? '新一轮的每步剪辑先等你确认，再应用' : '默认直接修改，可逐项恢复。开启后，每步剪辑先等你确认'}
          onClick={() => {
            store.set({ agentReview: !review })
            field.current?.focus({ preventScroll: true })
          }}
        >
          <span aria-hidden="true">{review && <icon.Check />}</span>
          剪辑先审后改
        </button>
      )}
      {!signedOut && scope && at < 0 && !correction && (
        <button
          type="button"
          className="agent-cut-scope"
          aria-label={`引用${label}`}
          aria-pressed={include}
          data-tip={`${include ? '点击取消引用' : '点击引用'} · 只附带位置，不发送画面`}
          disabled={sending}
          onClick={() => {
            setChoice({ scope, include: !include })
            if (running && !include) store.set({ agentManual: running.turn, agentSeek: null })
            field.current?.focus({ preventScroll: true })
          }}
        >
          {include ? <icon.Frame /> : <icon.Plus />}
          {!scope.box && !scope.range && <span>已选 {scope.selectedIds.length} 项</span>}
          {scope.frame !== undefined && <span>画面选框 {timecode(scope.frame, scope.cut.fps)}</span>}
          {scope.range && (
            <span>
              选段 {timecode(scope.range.start, scope.cut.fps)} – {timecode(scope.range.end, scope.cut.fps)}
            </span>
          )}
        </button>
      )}
      <span className="agent-ends">
        {running && !work?.stopped && !editing && (
          <button className="pill" onClick={() => void api.stopAgent(running.turn).catch(act.failed)}>
            <icon.Stop />
            停止
          </button>
        )}
        {!signedOut && (
          <button
            type="button"
            className="btn small primary"
            disabled={!text.trim() || !canAsk || resumed || sending || running?.stopping || !!blocked}
            onClick={() => void send()}
          >
            {correction && <icon.Undo />}
            发送
          </button>
        )}
      </span>
      {resumed && (
        <span className="agent-correction" role="status">
          这是续作记录，不能直接重发。{' '}
          <button
            type="button"
            className="link"
            onClick={() => {
              setAt(-1)
              field.current?.focus({ preventScroll: true })
            }}
          >
            返回草稿
          </button>
        </span>
      )}
      {!signedOut && correction && (
        <span className="agent-correction" role="status">
          {'message' in correction
            ? blocked
            : `仅恢复${correction.target} · ${correction.group.label}。${running ? '其他地方继续' : '不发起新一轮'}`}
        </span>
      )}
      {activity}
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
  if (end.outcome === 'failed') return resultReason(state, end)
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
 * The line itself, which unrolls from under its button when it opens and goes back into it when it closes, then calls `onGone`;
 * opened again on the way, it grows back out from where it is.
 */
function Line({
  closing,
  onGone,
  onEscape,
  field,
  children,
}: {
  closing: boolean
  onGone(): void
  onEscape(): void
  field: RefObject<HTMLTextAreaElement | null>
  children: ReactNode
}) {
  const line = useRef<HTMLDivElement>(null)
  const growing = useRef<Animation | null>(null)
  useLayoutEffect(() => {
    const el = line.current
    if (!el) return
    const ms = duration('unfold', GROW.duration)
    if (ms)
      growing.current = el.animate(
        [
          { clipPath: 'inset(0 0 100% 0 round 10px)', transform: 'translateY(-8px)' },
          { clipPath: 'inset(0 0 0 0 round 10px)', transform: 'none' },
        ],
        { ...GROW, duration: ms, fill: 'both' },
      )
    // The person goes on after the words left unsent, which the caret would stand before.
    field.current?.setSelectionRange(field.current.textLength, field.current.textLength)
    const first = el.querySelector<HTMLElement>('.agent-proposal textarea') ?? field.current ?? el.querySelector<HTMLElement>('button')
    first?.focus({ preventScroll: true })
  }, [field])
  useLayoutEffect(() => {
    const animation = growing.current
    // Before the first frame (or with motion off) there is nothing to play backwards.
    if (!animation || (closing && !animation.currentTime)) {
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
