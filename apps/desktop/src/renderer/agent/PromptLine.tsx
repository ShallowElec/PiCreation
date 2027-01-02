/**
 * Where a person writes to 小派, under the conversation (Talk.tsx). It shares its draft with the studio. Enter sends or
 * steers, Shift+Enter adds a line, ↑ and ↓ recall earlier prompts, and Escape closes the conversation.
 */
import { directMemory } from '@picreation/kernel/shared/learning'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import * as act from '../actions'
import { api } from '../bridge'
import { isEnter } from '../keys'
import * as icon from '../icons'
import { stayed } from '../modal'
import { duration } from '../motion'
import { jump, placeAt } from '../places/places'
import { holds, useStore, type Store } from '../store'
import { ChangeLink, CutActivity, useProposal } from './CutControls'
import { editingStep, pageTurn } from './follow'
import { pointedBy, pointKey, pointsOf, seesPictures, type Point } from './pointing'
import { Points } from './Points'
import { refersToClip, restoreFor, usePromptScope } from './promptScope'
import { walk } from './receiptText'
import { hasTalk, Talk } from './Talk'
import { asksPerson, ownQuestions } from './conversation'
import { Materials, TaskActions } from './TaskActions'
import { useCutDesk } from './useCutDesk'
import { useLearning } from './useLearning'
import './presence.css'

const NONE: Point[] = []
const GROW = { duration: 300, easing: 'cubic-bezier(.22,.8,.24,1)' }

export function PromptLine({
  store,
  open,
  close,
  field,
  quiet,
  covered = false,
}: {
  store: Store
  open: boolean
  close(byKey?: boolean): void
  /** The field, which / puts the keys back in while the line is open. */
  field: RefObject<HTMLTextAreaElement | null>
  /** It opens by itself, and leaves the keys where they are. */
  quiet?: RefObject<boolean>
  /** An export or a place has the page the cut would be shown on. */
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
  /** What is written goes to the question that waits, as what to do instead. */
  const answers = useStore(store, (s) => ownQuestions(s).length > 0)
  const [foot, setFoot] = useState<HTMLElement | null>(null)
  const reply = useRef<((byKey: boolean) => boolean) | null>(null)
  const spoken = useStore(store, (s) => !!s.talk?.turns.length)
  const begun = useStore(store, hasTalk)
  const asks = useStore(store, asksPerson)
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
  const memory = shown && directMemory(text) !== undefined
  const proposedMemory = shown && proposal && directMemory(proposal.text) !== undefined
  const visible = useStore(store, (s) => s.agentLine && !s.exportDialog && s.online)
  const learning = useLearning(store, open && visible)
  const mayRemember = canAsk && principal.kind !== 'agent' && (!learning.owner || !learning.disabled)
  const here = usePromptScope(store, open && workspace === 'edit')
  const correction = open && !memory && !resumed && !answers ? restoreFor(text, here, desk) : undefined
  const clarify = correction && 'message' in correction ? correction : undefined
  const inspect = pending ?? clarify?.visit ?? recent
  const blocked = clarify ? (loading ? '正在读取剪辑改动…' : (error ?? clarify.message)) : undefined
  // An answer goes on from its question, and points at what that did.
  const points = useStore(store, () => (open && !signedOut && !memory && !answers && !resumed ? pointsOf(store, here) : NONE))
  const sees = useStore(store, seesPictures)
  /** What the person put in or left out of the next question, by what it points at. */
  const [choices, setChoices] = useState<ReadonlyMap<string, boolean>>(new Map())
  // A film page goes along with 小派's own edits, whose place is not one the person points at.
  const follows = !!running && !manual && workspace !== 'canvas'
  // A passage is only ever selected by the person.
  const goes = (point: Point) => choices.get(pointKey(point)) ?? (!follows || point.part === 'passage')
  const isOut = (point: Point) => choices.get(pointKey(point)) === false

  const passageGoes = points.some((point) => point.part === 'passage' && goes(point))
  useEffect(() => {
    store.set({ passageGoes })
    return () => store.set({ passageGoes: false })
  }, [store, passageGoes])

  const sending = useStore(store, (s) => s.agentSending !== null)
  const dismissDraft = () => store.set({ agentDrafts: store.state.agentDrafts.slice(1) })
  /** Only the explicit draft button can send a proposal. */
  const send = async (suggestion?: typeof proposal, byKey = false) => {
    const words = (suggestion?.text ?? text).trim()
    const note = suggestion ? proposedMemory : memory
    if (!words || !canAsk || (note ? !mayRemember : signedOut) || (!suggestion && resumed)) return
    if (!suggestion && !note && reply.current?.(byKey)) return
    if (!suggestion && !note && blocked) return act.tell({ message: blocked })
    const restore = correction && 'desk' in correction ? correction : undefined
    // A mark is of the cut as it is now; the moment alone holds while 小派 goes on cutting.
    const isMarked = points.some((point) => point.sends.cut && point.part !== 'time' && goes(point))
    const from = suggestion ? undefined : { location: isMarked && !restore ? here : undefined, restore }
    const sent = await act.askAgent(store, words, from, note || answers || suggestion ? undefined : pointedBy(store, points, goes, isOut))
    if (!sent) return
    if (suggestion) {
      if (store.state.agentDrafts[0] === suggestion) dismissDraft()
      return
    }
    if (sent !== 'remembered') setChoices(new Map())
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
      if (!e.repeat) void send(undefined, true)
    }
  }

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
  const editing = running && (editingStep(running.step) || running.desk || running.pause || running.stopping || onFilm)
  const activity = running
    ? !work?.stopped &&
      editing && (
        <CutActivity
          key={running.turn}
          store={store}
          turn={running}
          manual={manual}
          recent={work?.waiting ? undefined : recent}
          changes={changes}
        />
      )
    : !reviewing &&
      changes && (
        <>
          {changes}
          {recent && <span className="agent-reason">{recent.reason}</span>}
        </>
      )
  const mayStart = canAsk && principal.kind !== 'agent' && !!documentId && agent && !running && !covered
  const version = JSON.stringify([documentId, principal.id, principal.account, store.cuts, agent?.receipts[0]?.turn])
  const materials = mayStart && open && onFilm && !signedOut && <Materials key={version} store={store} onStarted={() => setAt(-1)} />
  const tasks = mayStart && (
    <TaskActions key={version} store={store} folded={!shown} film={open && onFilm && !signedOut} onStarted={() => setAt(-1)} />
  )
  if (!shown) return tasks || null
  return (
    <Line closing={!open} onGone={gone} onEscape={() => close(true)} field={field} quiet={quiet}>
      <Talk
        store={store}
        learning={learning}
        job={materials || undefined}
        answering={{
          foot,
          reply,
          // An explicit note never rides along with a model's approval or refusal.
          words: signedOut || resumed || memory ? '' : text,
          sent: (word) => {
            if (store.state.agentDraft.trim() === word) store.set({ agentDraft: '' })
            setAt(-1)
          },
        }}
      />
      <div ref={setFoot} className="talk-foot" />
      <div className="talk-input">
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
              disabled={(proposedMemory ? !mayRemember : signedOut) || sending || !proposal.text.trim()}
              onClick={() => void send(proposal)}
            >
              {proposedMemory ? '保存草稿为个人记忆' : '发送草稿'}
            </button>
          </div>
        )}
        {activity}
        <div className="talk-with">
          {!correction && (
            <Points
              points={points}
              goes={goes}
              sees={sees}
              disabled={sending}
              onToggle={(point) => {
                const on = !goes(point)
                setChoices(new Map(choices).set(pointKey(point), on))
                // What the person points at while 小派 works stays put, rather than going along with its edits.
                if (running && on && workspace !== 'canvas') store.set({ agentManual: running.turn, agentSeek: null })
                field.current?.focus({ preventScroll: true })
              }}
            />
          )}
          {!signedOut && !memory && !running && !answers && workspace === 'edit' && !covered && (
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
          {tasks}
          {begun && materials}
        </div>
        {signedOut && (
          <div className="agent-note">
            {mayLogin ? '对话前请先登录模型提供商' : '请项目所有者先登录一个模型提供商'}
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
            {!memory && <small>不用登录也能说「记住，…」保存个人记忆。</small>}
          </div>
        )}
        {(memory || proposedMemory) && (
          <div className="agent-note">
            「记住，…」只保存为个人记忆。仅在你允许使用个人记忆的项目中，相关内容会随提问发给所选模型平台。
            {learning.owner && learning.reading && <small role="status">正在读取记忆与技能…</small>}
          </div>
        )}
        <textarea
          ref={field}
          rows={1}
          className="agent-field"
          value={text}
          readOnly={resumed}
          placeholder={
            signedOut
              ? '记住，我不要紫色调'
              : asks
                ? '或者直接说你想怎么做…'
                : running
                  ? '补充一句，小派会接着做…'
                  : workspace === 'edit'
                    ? '让小派剪辑当前版本…'
                    : spoken
                      ? '接着说…'
                      : '告诉小派你想做什么…'
          }
          aria-label="对小派说"
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            setAt(-1)
            const agentDraft = e.target.value
            const pin = running && !manual && here && refersToClip.test(agentDraft.trimStart())
            store.set({ agentDraft, ...(pin && { agentManual: running.turn, agentSeek: null }) })
          }}
          onKeyDown={keys}
        />
        <span className="agent-ends">
          {running && !work?.stopped && !editing && (
            <button className="pill" onClick={() => void api.stopAgent(running.turn).catch(act.failed)}>
              <icon.Stop />
              停止
            </button>
          )}
          {(!running || !!text.trim()) && (
            <button
              type="button"
              className={(answers || signedOut) && !memory ? 'btn small' : 'btn small primary'}
              disabled={
                !text.trim() || !canAsk || resumed || sending || (memory ? !mayRemember : signedOut || running?.stopping || !!blocked)
              }
              onClick={() => void send()}
            >
              {correction && <icon.Undo />}
              {memory || signedOut ? '保存个人记忆' : answers ? '先不做，发送' : '发送'}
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
      </div>
    </Line>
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
  quiet,
  children,
}: {
  closing: boolean
  onGone(): void
  onEscape(): void
  field: RefObject<HTMLTextAreaElement | null>
  quiet: RefObject<boolean> | undefined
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
    if (quiet?.current) return
    const first = el.querySelector<HTMLElement>('.agent-proposal textarea') ?? field.current ?? el.querySelector<HTMLElement>('button')
    first?.focus({ preventScroll: true })
  }, [field, quiet])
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
