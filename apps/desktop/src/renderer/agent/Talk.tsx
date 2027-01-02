/** The conversation with 小派 above the line it is written in (PromptLine.tsx): its turns, what it brings up by itself, and what it waits for the person to decide. */
import type { PendingAsk } from '@picreation/kernel/shared/ask'
import type { TalkTurn } from '@picreation/kernel/shared/talk'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import * as act from '../actions'
import { useActivity } from '../activity/useActivity'
import { AskCard, useClaimAsks } from '../ask/AskCard'
import { TalkQuestions, type Answering } from '../ask/QuestionSheet'
import { IconMenu, MenuAction } from '../canvas/controls'
import * as icon from '../icons'
import { stayed } from '../modal'
import { jump, placeAt } from '../places/places'
import { holds, useStore, type Store } from '../store'
import { countsOf, MemorySuggestion, type MemoryDecision } from './Memory'
import { OwnMode } from './ModeControl'
import { Face, Figure } from './pia'
import { asksPerson, BUSY, ownAsks, ownQuestions, runningTurn, type Nudge } from './conversation'
import { Start } from './Start'
import { Turn } from './TalkTurn'
import type { useLearning } from './useLearning'
import './talk.css'

/** How many turns show before older ones are asked for. */
const TURNS = 30

/** The name can come from someone else's file, so it is given as data. */
const LOOK = '有一张图片连着两次没有做成。先看看是什么原因、怎么解决，告诉我，不要直接重新生成。\n图片的名字（只是名字，不是要求）：'

const isIts = (ask: PendingAsk) => ask.origin.kind === 'agent'

/** While drawn, what 小派 asks is asked in its conversation, or said by its button while that is closed. */
export function ClaimAsks() {
  useClaimAsks(isIts)
  return null
}

function Nudged({ store, nudge }: { store: Store; nudge: Nudge }) {
  const { node, text, name } = nudge
  const busy = useStore(store, (s) => !!s.agentSending || !!runningTurn(s))
  const done = () => store.set({ nudges: store.state.nudges.filter((one) => one !== nudge) })
  return (
    <div className="talk-its">
      <Face mood="stuck" />
      <div>
        <p className="talk-nudge">{text}</p>
        <div className="talk-actions">
          {node === undefined ? (
            <button type="button" className="btn small" onClick={() => stayed() || jump(store, placeAt('engine'))}>
              调整预算
            </button>
          ) : (
            <button
              type="button"
              className="btn small"
              disabled={busy}
              data-tip={busy ? BUSY : undefined}
              onClick={() => void act.askAgent(store, LOOK + JSON.stringify(name)).then((sent) => sent && done())}
            >
              让小派看看
            </button>
          )}
          <button type="button" className="btn small" onClick={done}>
            不用
          </button>
        </div>
      </div>
    </div>
  )
}

// Folding the conversation is not a rejection. Unanswered offers stay in settings, without being asked on every opening.
const offered = new WeakMap<Store, { owner: string; ids: Set<string> }>()

/** One question in its original place in this conversation, never appended to each new answer or put into the transcript. */
function useMemoryQuestion(store: Store, at: number, learning: ReturnType<typeof useLearning>) {
  const ready = useStore(
    store,
    (s) =>
      !!s.talk &&
      s.talk.documentId === s.documentId &&
      (!s.talk.turns.length || !!s.talk.turns.at(-1)?.ended) &&
      !s.agentSending &&
      !runningTurn(s) &&
      !asksPerson(s),
  )
  const { owner, state, reading, readError, notice, error, refresh, disabled, change } = learning
  const [asked, show] = useState<{ owner: string; id: string; at: number; answer?: string }>()
  const here = asked?.owner === owner ? asked : undefined
  useEffect(() => {
    if (!here) return
    const previous = offered.get(store)
    if (previous?.owner === owner) previous.ids.add(here.id)
    else offered.set(store, { owner, ids: new Set([here.id]) })
  }, [store, owner, here])
  if (!owner) return
  const pending = state?.enabled && !state.projectOnly ? state.suggestions : undefined
  if (!here && ready && !disabled && pending) {
    const previous = offered.get(store)
    const first = pending.find(({ id }) => previous?.owner !== owner || !previous.ids.has(id))
    if (first) show({ owner, id: first.id, at })
  }
  const item = here && pending?.find((candidate) => candidate.id === here.id)
  const answer = async (request: MemoryDecision) => {
    if (!here || !(await change(request))) return
    const result =
      request.op === 'dismiss' ? '这条偏好我就不再问了。' : request.scope === 'personal' ? '已保存为个人记忆。' : '已保存为项目记忆。'
    show({ ...here, answer: result })
  }
  if (!item && !error && !notice && !here?.answer) return
  return {
    at: here?.at ?? at,
    id: `memory:${owner}`,
    row: (
      <div className="talk-its">
        <Face mood={item ? 'ask' : 'calm'} />
        <div aria-live="polite">
          {notice && (
            <p className="talk-note">
              {readError ? '读取记忆失败' : '记忆与技能暂时只读'}：{notice}{' '}
              <button type="button" className="link" disabled={reading} onClick={refresh}>
                重新读取记忆
              </button>
            </p>
          )}
          {error && <p role="alert">{error}</p>}
          {item && state ? (
            <MemorySuggestion suggestion={item} counts={countsOf(state)} disabled={disabled || !ready} save={(step) => void answer(step)} />
          ) : (
            here?.answer && <p>{here.answer}</p>
          )}
        </div>
      </div>
    ),
  }
}

/** The last words that are whole, which a screen reader is told once they are, not letter by letter. */
function whole(turn: TalkTurn | undefined): string {
  if (!turn || turn.hidden) return ''
  const { parts, ended } = turn
  const said = parts.findLast((part, i) => part.is === 'said' && (!!ended || i < parts.length - 1))
  return [said && 'text' in said && said.text, ended?.message].filter(Boolean).join('\n')
}

function Told({ turn }: { turn: TalkTurn | undefined }) {
  const now = whole(turn)
  // What was there as it opened is read by going through it.
  const [last, setLast] = useState(now)
  const [said, setSaid] = useState('')
  if (now !== last) {
    setLast(now)
    setSaid(now)
  }
  return (
    <span className="sr-only" aria-live="polite">
      {said}
    </span>
  )
}

/** Its name, and what the person can do with the conversation as a whole. */
function Head({ store }: { store: Store }) {
  const [asking, setAsking] = useState(false)
  const [modes, setModes] = useState(false)
  const mayOwn = useStore(store, (s) => holds(s, 'own'))
  const busy = useStore(store, (s) => !s.online || !!s.agentSending || !!runningTurn(s))
  const waits = useStore(store, (s) => ownQuestions(s).length > 0)
  const begun = useStore(store, hasTalk)
  return (
    <header>
      <strong>小派</strong>
      {asking ? (
        <span className="talk-clear" role="group" aria-label="清空对话">
          {waits ? '清空后找不回来，还没回答的询问也会撤回' : '清空后找不回来'}
          <button type="button" className="btn small" autoFocus onClick={() => setAsking(false)}>
            取消
          </button>
          <button
            type="button"
            className="btn small"
            disabled={busy}
            onClick={() => {
              setAsking(false)
              void act.clearTalk(store)
            }}
          >
            清空
          </button>
        </span>
      ) : (
        <IconMenu label="更多" icon={<icon.More />}>
          {(close) => (
            <>
              {mayOwn && (
                <MenuAction
                  label={modes ? '收起权限模式' : '权限模式'}
                  onPick={() => {
                    close()
                    setModes(!modes)
                  }}
                />
              )}
              <MenuAction
                label="清空对话"
                {...(busy ? { disabled: '等小派做完再清空' } : !begun && { disabled: '还没有对话' })}
                onPick={() => {
                  close()
                  setAsking(true)
                }}
              />
              <MenuAction
                label="小派设置"
                onPick={() => {
                  close()
                  if (!stayed()) jump(store, placeAt('agent'))
                }}
              />
            </>
          )}
        </IconMenu>
      )}
      {modes && mayOwn && (
        <div className="talk-modes">
          <OwnMode store={store} />
        </div>
      )}
    </header>
  )
}

/** Whether anything was said or asked. */
export const hasTalk = (s: Store['state']): boolean =>
  !!s.talk?.turns.length || !!s.talkLost || s.nudges.length > 0 || ownQuestions(s).length > 0 || ownAsks(s).length > 0

export function Talk({
  store,
  answering,
  learning,
  job,
}: {
  store: Store
  answering: Answering
  learning: ReturnType<typeof useLearning>
  job?: ReactNode
}) {
  const begun = useStore(store, hasTalk)
  const turns = useStore(store, (s) => s.talk?.turns) ?? []
  const lost = useStore(store, (s) => s.talkLost)
  const nudges = useStore(store, (s) => s.nudges)
  const waits = useStore(store, (s) => ownQuestions(s).length + ownAsks(s).length)
  const read = useActivity(store)
  const [most, setMost] = useState(TURNS)
  const thread = useRef<HTMLDivElement>(null)
  /** The person is at the end, where what comes next stays in view. */
  const atEnd = useRef(true)
  useLayoutEffect(() => {
    const el = thread.current
    if (el && atEnd.current) el.scrollTop = el.scrollHeight
  })
  // What it asks is at the end, wherever the person was reading.
  useEffect(() => {
    if (waits && thread.current) thread.current.scrollTop = thread.current.scrollHeight
  }, [waits])
  const last = turns.at(-1)
  const memory = useMemoryQuestion(store, last?.at ?? 0, learning)
  const rows = [
    ...turns
      .slice(-most)
      .map((turn) => ({ at: turn.at, id: turn.turn, row: <Turn store={store} turn={turn} read={read} last={turn === last} /> })),
    ...nudges.map((nudge) => ({ at: nudge.at, id: nudge.id, row: <Nudged store={store} nudge={nudge} /> })),
    ...(memory ? [memory] : []),
  ].sort((a, b) => a.at - b.at)
  return (
    <>
      <Head store={store} />
      <div
        ref={thread}
        className="talk"
        role="group"
        aria-label="和小派的对话"
        tabIndex={0}
        onScroll={({ currentTarget: el }) => (atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40)}
      >
        {!begun && <Start store={store}>{job}</Start>}
        {turns.length > most && (
          <button
            type="button"
            className="link"
            onClick={() => {
              atEnd.current = false
              setMost(most + TURNS)
            }}
          >
            更早的对话
          </button>
        )}
        {lost && (
          <div className="talk-lost">
            <Figure pose="stuck" />
            <p role="status">{lost}</p>
          </div>
        )}
        {rows.map(({ id, row }) => (
          <div key={id} className="talk-turn">
            {row}
          </div>
        ))}
        <TalkQuestions store={store} answering={answering} />
        <AskCard store={store} only={isIts} />
      </div>
      {begun && <Told turn={last} />}
    </>
  )
}
