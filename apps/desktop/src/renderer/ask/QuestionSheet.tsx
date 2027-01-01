/**
 * What an agent waits for the person to decide: what it wants, why it says it does, each thing it would do with a tick to
 * take it out, what that costs, and one button that says what is agreed to. 小派 asks in its conversation (`TalkQuestions`),
 * an external agent in the sheet at the right, which its pill opens (agent/AtWork.tsx). Neither takes the focus, and
 * closed, the question goes on waiting.
 */
import { builtinAgent } from '@picreation/kernel/shared/agent'
import { money, readImage, shownResult, placeOf } from '@picreation/kernel/shared/image'
import { stillOf } from '@picreation/kernel/shared/media'
import { thumbUrl } from '@picreation/kernel/shared/api'
import type { AgentQuestion, QuestionLine, QuestionOver, QuestionReply } from '@picreation/kernel/shared/question'
import { spaced } from '@picreation/kernel/shared/reason'
import { KernelError } from '@picreation/kernel/shared/rpc'
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import { worded } from '../actions/commands'
import { Changed } from '../activity/Changed'
import { targetOf, useNames } from '../activity/Lines'
import type { Names } from '../activity/words'
import { agentHue, marksOf } from '../agent/marks'
import { Who } from '../agent/Receipt'
import { api } from '../bridge'
import { BudgetLeft, unitOf } from '../canvas/CardControls'
import { placeName } from '../canvas/ModelPicker'
import { PageSheet } from '../chrome/PageSheet'
import * as icon from '../icons'
import { modelTitle } from '../labels'
import { drafterOf, useStore, type State, type Store } from '../store'
import { toast } from '../toast'
import { Chip, Stat } from '../ui/labels'
import {
  agreeing,
  begun,
  changeOf,
  fatesOf,
  goneOn,
  overText,
  priceOfAll,
  refusing,
  sinceNo,
  ticked,
  unticked,
  waitingFor,
  wants,
  wentWith,
  type Reading,
} from './agreeing'
import { keepReading } from './readings'
import './questionSheet.css'

/** How many lines are worth a button that ticks them all. */
const MANY = 6
/** The longest answer in words that a question takes. */
const WORD = 500
/** How many of a line's cards are named before the rest are counted. */
const NAMED = 3

type Where = 'sheet' | 'talk'

/** The question that is open in the sheet. The page of all projects has no conversation, so 小派 asks here too there. */
export function QuestionSheet({ store }: { store: Store }) {
  const home = useStore(store, (s) => s.home)
  const all = useStore(store, (s) => s.questions)
  const own = useStore(store, (s) => builtinAgent(s.principal.account))
  const questions = useMemo(() => (home ? all : all.filter(({ actor }) => actor !== own)), [home, all, own])
  const id = useStore(store, (s) => s.question)
  const show = useCallback((question: string | null) => store.set({ question }), [store])
  return <Questions key={String(home)} store={store} where="sheet" questions={questions} id={id} show={show} />
}

/**
 * Where the conversation answers a question: its buttons stay in `foot`, and the `words` its line shows go along with
 * what they answer, or by `reply` with a no to all, which answers false with no question to say it to. `sent` hears
 * that the kernel has them.
 */
export interface Answering {
  foot: HTMLElement | null
  words: string
  sent(word: string): void
  reply: RefObject<((byKey: boolean) => boolean) | null>
}

/** What 小派 asks, the oldest first unless another was looked for, in the conversation. */
export function TalkQuestions({ store, answering }: { store: Store; answering: Answering }) {
  const all = useStore(store, (s) => s.questions)
  const own = useStore(store, (s) => builtinAgent(s.principal.account))
  const account = useStore(store, drafterOf)
  const questions = useMemo(() => all.filter((q) => q.actor === own && q.account === account), [all, own, account])
  const chosen = useStore(store, (s) => s.talkQuestion)
  const show = useCallback((talkQuestion: string | null) => store.set({ talkQuestion }), [store])
  return <Questions store={store} where="talk" questions={questions} id={chosen} show={show} answering={answering} />
}

const isAnswer = (over: QuestionOver | undefined) => !!over && ['yes', 'no', 'some'].includes(over.how)

/** Draws question `id` of `questions`, with what was ticked and written of it so far (readings.ts). */
function Questions({
  store,
  where,
  questions,
  id: asked,
  show,
  answering,
}: {
  store: Store
  where: Where
  questions: readonly AgentQuestion[]
  id: string | null
  show(id: string | null): void
  answering?: Answering
}) {
  const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set())
  const readings = useStore(store, (s) => s.readings)
  const [overs, setOvers] = useState<Readonly<Record<string, QuestionOver>>>({})
  const [sending, setSending] = useState(false)
  const [problem, setProblem] = useState<string>()
  /** The questions whose answer may have arrived though the page heard of none. */
  const [unheard, setUnheard] = useState<ReadonlySet<string>>(new Set())
  const waiting = useMemo(() => waitingFor(questions, answered), [questions, answered])
  // The one last shown stays, to say how it ended.
  const [held, setHeld] = useState<AgentQuestion>()
  const isLeft = !!held && !waiting.some((question) => question.id === held.id) && (sending || isAnswer(overs[held.id]))
  const inTalk = isLeft ? held : (waiting.find((question) => question.id === asked) ?? waiting[0])
  const id = where === 'sheet' ? asked : (inTalk?.id ?? null)
  const go = useCallback(
    (to: string | null) => {
      if (where === 'talk') setHeld(undefined)
      show(to)
    },
    [where, show],
  )
  const latest = useRef({ id, questions })
  latest.current = { id, questions }
  /** Whether `of` is still the one shown, which the sheet may be closed on before it is drawn again. */
  const isAt = useCallback((of: string) => (where === 'sheet' ? store.state.question : latest.current.id) === of, [store, where])
  const index = waiting.findIndex((question) => question.id === id)
  const here = waiting[index]
  if (here && here !== held) setHeld(here)
  const kept = here && readings[here.id]
  const reading = useMemo(() => {
    if (!here || !kept) return here && begun(here.lines)
    // Another window answered the whole batch we opened with. The remaining lines can now be refused,
    // but keep their ticks (or lack of them), rather than treating their arrival as a yes.
    if (!here.lines.some((line) => kept.opened.includes(line.id))) return { ...kept, opened: here.lines.map((line) => line.id), word: '' }
    return kept
  }, [here, kept])
  useLayoutEffect(() => {
    if (here && reading !== kept) keepReading(store, here.id, reading)
  }, [store, here, reading, kept])
  const [last, setLast] = useState(id)
  if (last !== id) {
    setLast(id)
    setProblem(undefined)
  }
  useEffect(() => api.on('questionOver', (over) => setOvers((all) => ({ ...all, [over.id]: over }))), [])

  /** Goes on to what still waits of question `from`, else to the next, once `lines` of it were answered. */
  const goOn = useCallback(
    (from: string, lines: readonly string[]) => {
      const done = new Set([...answered, ...lines])
      setAnswered(done)
      const rest = waitingFor(latest.current.questions, done)
      const next = rest.find((question) => question.id === from) ?? rest[0]
      const reading = store.state.readings[from]
      keepReading(store, from, next?.id === from && reading ? goneOn(next.lines, reading) : undefined)
      if (isAt(from)) go(next?.id ?? null)
    },
    [store, answered, go, isAt],
  )
  const question = here ?? (held?.id === id ? held : undefined)
  const over = id === null ? undefined : overs[id]
  // It left the list after an answer that came to nobody's ear here: that was this one.
  const arrived = id !== null && !here && !sending && unheard.has(id) && (!over || isAnswer(over))
  useEffect(() => {
    if (arrived) goOn(id, [])
    else if (!here && !sending && over && isAnswer(over)) {
      go(null)
      toast(overText(over.agent, over))
    } else if (id !== null && !question) go(null)
  }, [arrived, id, question, goOn, go, here, sending, over])

  const answer = (reply: QuestionReply) => {
    // Why not stands over the buttons as long as they are too many.
    if (sending || id === null || tooLong(reply.word)) return
    setSending(true)
    setProblem(undefined)
    api.answerQuestion(id, reply).then(
      () => {
        setSending(false)
        if (reply.word) answering?.sent(reply.word)
        goOn(id, [...Object.keys(reply.yes), ...reply.no])
      },
      (error: unknown) => {
        setSending(false)
        if (!(error instanceof KernelError)) setUnheard((all) => new Set([...all, id]))
        if (!isAt(id)) return
        const { message } = worded(error, 'question')
        if (!(error instanceof KernelError)) setProblem('没有收到回应，你的选择还在，请再试一次')
        else setProblem(error.code === 'unavailable' ? `${message}，你的选择还在` : message)
      },
    )
  }
  // The words for it are written in the conversation's own line, where they stay until they are sent.
  const words = answering?.words
  useImperativeHandle(answering?.reply, () => (byKey) => {
    if (!here || !reading || words === undefined) return false
    if (byKey && here.lines.some(({ irreversible }) => irreversible)) setProblem('回车不会回答，请点按钮')
    else answer(refusing(here.lines, { ...reading, word: words }))
    return true
  })
  if (id === null || !question || arrived) return null
  const shown = reading ?? readings[id] ?? begun(question.lines)
  // Several agents can ask in the same millisecond. Follow the displayed order, not a strictly later timestamp.
  const next = waiting[index + 1] ?? waiting[0]
  return (
    <Sheet
      key={`${id} ${reading?.opened.join()}`}
      store={store}
      question={question}
      over={here || sending ? undefined : overText(question.agent, over)}
      others={waiting.length - (here ? 1 : 0)}
      where={where}
      foot={answering?.foot}
      toNext={() => go(next?.id ?? null)}
      close={() => go(null)}
      reading={words === undefined ? shown : { ...shown, word: words }}
      setReading={(reading) => keepReading(store, id, words === undefined ? reading : { ...reading, word: '' })}
      sending={sending}
      problem={problem}
      answer={answer}
    />
  )
}

/** Why no answer can take `word` along, or undefined. */
const tooLong = (word = ''): string | undefined =>
  word.length > WORD ? `和回答一起发送的文字最多 ${WORD} 字，请缩短 ${word.length - WORD} 个字` : undefined

/** What the main button says is agreed to: 「允许删除 2 张」, or of several kinds 「同意 4 项，最多 US$0.16」. */
function agreeText(lines: readonly QuestionLine[], doc: State['doc'], price: ReturnType<typeof priceOfAll>): string {
  const { amounts, unknown, timeBilled } = price
  const titles = [...new Set(lines.map(({ title }) => title))]
  const ids = lines.flatMap(({ objects }) => objects.map((object) => object.id ?? ''))
  const deletes = lines.every(({ effect }) => effect === 'destructive')
  if (!lines.length) return '同意'
  const count = Math.max(ids.length, lines.length)
  const what =
    titles.length === 1
      ? `允许${titles[0]}${count > 1 || (deletes && ids.length) ? ` ${count} ${deletes ? unitOf(doc, ids) : '项'}` : ''}`
      : `同意 ${lines.length} 项`
  const cost = amounts.map(money).join(' + ')
  const clock = timeBilled ? '，机器按时计费' : ''
  if (unknown) return `${what}，${cost ? `已知 ${cost}，另有未知费用` : '价格未知'}${clock}`
  return cost ? `${what}，${timeBilled ? '已知' : '最多'} ${cost}${clock}` : what + clock
}

function Sheet({
  store,
  question,
  over,
  others,
  where,
  foot,
  toNext,
  close,
  reading,
  setReading,
  sending,
  problem,
  answer,
}: {
  store: Store
  question: AgentQuestion
  /** How it ended, when nobody needs to answer it any more. */
  over: string | undefined
  others: number
  where: Where
  foot: HTMLElement | null | undefined
  toNext(): void
  close(): void
  reading: Reading
  setReading(reading: Reading): void
  sending: boolean
  problem: string | undefined
  answer(reply: QuestionReply): void
}) {
  const doc = useStore(store, (s) => s.doc)
  const at = useStore(
    store,
    (s) => s.agents.find(({ waiting }) => waiting === question.id) ?? s.agents.find(({ actor }) => actor === question.actor),
  )
  // The one it had stays once the agent is gone; one gone before has the first.
  const [colour, setColour] = useState(at?.colour ?? 0)
  if (at && at.colour !== colour) setColour(at.colour)
  const hue = agentHue({ colour })
  const names = useNames(store)
  // Enter was pressed on an answer, which only a press gives.
  const [pressOnly, setPressOnly] = useState(false)
  const { agent, lines } = question
  const opened = lines.filter(({ id }) => reading.opened.includes(id))
  const later = lines.filter(({ id }) => !reading.opened.includes(id))
  const fates = fatesOf(lines, reading)
  const agreed = lines.filter(({ id }) => fates[id] === 'yes')
  const reply = agreeing(lines, reading, fates)
  const price = priceOfAll(agreed)
  const { amounts, unknown, timeBilled, caps } = price
  const isAll = agreed.length === lines.length
  const says = question.summary ?? question.task
  // What a yes as it stands would have done to each card, on the card.
  const cards = new Map<string, Set<string>>()
  if (over === undefined)
    for (const { title, objects } of agreed)
      for (const { id } of objects) if (id !== undefined) cards.set(id, new Set([...(cards.get(id) ?? []), title]))
  const marked = JSON.stringify([...cards].map(([id, titles]) => [id, `待确认：${[...titles].join('、')}`]))
  useEffect(() => {
    const marks = marksOf(store)
    marks.ask(agent, hue, new Map(JSON.parse(marked) as [string, string][]), store.state.doc)
    return () => marks.ask(agent, hue, new Map(), store.state.doc)
  }, [store, agent, hue, marked])
  // Nothing holds an outside agent to the limits in the words, so they go with a no alone. 小派 is held to them.
  const lost = where === 'sheet' && !!reply.word && !reply.no.length
  const named = `${/^\w/.test(agent) ? ' ' : ''}${spaced(agent)}`
  const only = `写给${named}的话只随拒绝发送：勾掉不要的，或点「拒绝」`
  const long = tooLong(reply.word)
  const why = long ?? (lost ? only : agreed.length ? undefined : '还没有勾选')
  // The keys would answer what the last answer brought up, unread.
  const still = (e: KeyboardEvent) => {
    if (e.key !== 'Enter') return
    e.preventDefault()
    setPressOnly(true)
  }
  const rows = (of: readonly QuestionLine[]) => (
    <ul className="question-lines">
      {of.map((line) => (
        <Row
          key={line.id}
          store={store}
          line={line}
          names={names}
          agent={agent}
          ticked={fates[line.id] === 'yes'}
          changed={changeOf(line, reading)}
          withIt={fates[line.id] === 'no' ? wentWith(line, lines, reading) : []}
          toggle={
            over === undefined && !sending
              ? () => setReading(fates[line.id] === 'yes' ? unticked(reading, [line]) : ticked(reading, [line], lines))
              : undefined
          }
        />
      ))}
    </ul>
  )
  const more = others > 0 && (
    <button type="button" className="btn small" data-tip="看下一个" onClick={toNext}>
      还有 {others} 个
    </button>
  )
  const trouble = (long ?? problem ?? (pressOnly || undefined)) && (
    <p className="question-problem" role="alert">
      {long ?? problem ?? '回车不会回答，请点按钮，或按空格'}
    </p>
  )
  return (
    <Frame
      where={where}
      answers={foot}
      trouble={trouble}
      label={`${spaced(agent)}的询问`}
      name={
        <span className="page-sheet-name">
          <Who name={agent} hue={hue} />
          {more}
        </span>
      }
      more={more}
      close={close}
      foot={
        over === undefined && (
          <button
            type="button"
            className="btn"
            disabled={sending}
            onKeyDown={still}
            // The second press of a double click would answer what the first brought up.
            onClick={({ detail }) => detail > 1 || answer(refusing(lines, reading))}
          >
            拒绝
          </button>
        )
      }
      action={
        over === undefined ? (
          <button
            type="button"
            className="btn primary"
            disabled={sending}
            aria-disabled={why !== undefined}
            data-tip={why ?? (where === 'talk' && reply.word ? '你写的话一起告诉小派' : undefined)}
            onKeyDown={still}
            onClick={({ detail }) => detail > 1 || why !== undefined || answer(reply)}
          >
            {agreeText(agreed, doc, price)}
          </button>
        ) : (
          <button type="button" className="btn" onClick={others ? toNext : close}>
            {others ? '下一个' : '关闭'}
          </button>
        )
      }
    >
      <h3>{wants(agent, lines)}</h3>
      {over !== undefined && <p role="status">{over}</p>}
      {where === 'sheet' && trouble}
      {says !== undefined && (
        <section className="question-says">
          <h4>{spaced(agent)}的说明</h4>
          <p>{says}</p>
        </section>
      )}
      <fieldset disabled={over !== undefined || sending}>
        {lines.length >= MANY && (
          <div className="question-all">
            <button
              type="button"
              className="btn small"
              onClick={() => setReading(isAll ? unticked(reading, lines) : ticked(reading, lines, lines))}
            >
              {isAll ? '全不选' : '全选'}
            </button>
          </div>
        )}
        {rows(opened)}
        {later.length > 0 && (
          <>
            <h4>又多了 {later.length} 项</h4>
            {rows(later)}
          </>
        )}
      </fieldset>
      {(amounts.length > 0 || unknown || caps.length > 0) && (
        <div className="question-sum">
          {(amounts.length > 0 || unknown) && (
            <Stat label={unknown || timeBilled ? '已知费用' : '最多花'} mono>
              {amounts.length ? amounts.map(money).join(' + ') : '价格未知'}
            </Stat>
          )}
          {caps.length > 0 && (
            <Stat label="任务上限" mono>
              {caps.map(money).join(' + ')}
            </Stat>
          )}
          <BudgetLeft store={store} />
        </div>
      )}
      {over === undefined && where === 'sheet' && (
        <input
          className="question-word"
          disabled={sending}
          maxLength={WORD}
          aria-label={`告诉${named}怎么改`}
          placeholder={`告诉${named}怎么改`}
          value={reading.word}
          onChange={(e) => setReading({ ...reading, word: e.currentTarget.value })}
        />
      )}
    </Frame>
  )
}

/**
 * In the conversation a question is part of it: no head and no way to close it but an answer, whose buttons stay in view
 * above the line (`answers`) however long the question is.
 */
function Frame({
  where,
  more,
  answers,
  trouble,
  children,
  ...sheet
}: { where: Where; more: ReactNode; answers: HTMLElement | null | undefined; trouble: ReactNode } & ComponentProps<typeof PageSheet>) {
  if (where === 'sheet') return <PageSheet {...sheet}>{children}</PageSheet>
  return (
    <section className="talk-question" aria-label={sheet.label}>
      {children}
      {answers &&
        createPortal(
          <div className="talk-answer" role="group" aria-label={`回答${sheet.label}`}>
            {trouble}
            {sheet.foot}
            {more}
            {sheet.action}
          </div>,
          answers,
        )}
    </section>
  )
}

const EFFECT_ICON: Record<QuestionLine['effect'], () => ReactNode> = {
  read: icon.Eye,
  edit: icon.Pencil,
  destructive: icon.Trash,
  run: icon.Generate,
}

function Row({
  store,
  line,
  names,
  agent,
  ticked,
  changed,
  withIt,
  toggle,
}: {
  store: Store
  line: QuestionLine
  names: Names
  agent: string
  ticked: boolean
  /** What of it is other than it was read. */
  changed: string | undefined
  /** The lines that go because this one does. */
  withIt: readonly QuestionLine[]
  toggle: (() => void) | undefined
}) {
  const { title, effect, objects, changes = [], gives, facts, irreversible, platforms, why, refused } = line
  const nodes = useStore(store, (s) => s.doc.nodes)
  const [open, setOpen] = useState(false)
  const since = useMemo(() => sinceNo(line), [line])
  const name = `${title}${objects.map((object) => `「${object.name}」`).join('')}`
  const params = objects.flatMap(({ id }) => (id === undefined ? [] : (readImage(nodes[id]) ?? [])))
  const picture = params.map(shownResult).find((result) => result !== undefined)
  const still = picture && stillOf(picture)
  // What it adds has no card yet.
  const Icon = effect === 'edit' && !objects.length ? icon.Plus : EFFECT_ICON[effect]
  // What a run uses is what its cards have.
  const recipes = effect === 'run' ? params.flatMap(({ recipe }) => recipe ?? []) : []
  const models = [...new Set(recipes.map((recipe) => modelTitle(names.backend, names.models.models, recipe)))]
  const places = [
    ...new Set(
      recipes.flatMap(({ model }) => {
        const at = placeOf(names.backend, model)
        return at === undefined ? [] : [placeName(names.backend, at).name]
      }),
    ),
  ]
  const shown = open ? objects : objects.slice(0, NAMED)
  const changing = objects.filter(({ id }) => changes.some(({ node }) => node === id))
  const more =
    why !== undefined ||
    gives.length > 0 ||
    models.length > 0 ||
    !!platforms?.length ||
    objects.length > NAMED ||
    changes.length > 0 ||
    since.length > 0
  const disclosure = { open, toggle: () => setOpen(!open) }
  return (
    <li className={`question-line${ticked ? '' : ' off'}${changed ? ' moved' : ''}`}>
      <button
        type="button"
        className="question-tick"
        role="checkbox"
        aria-checked={ticked}
        aria-label={name}
        disabled={!toggle}
        onClick={toggle}
      >
        <span>{ticked && <icon.Check />}</span>
      </button>
      {still === undefined ? (
        <span className="question-picture" aria-hidden="true">
          <Icon />
        </span>
      ) : (
        <img className="question-picture" src={thumbUrl(still)} alt="" loading="lazy" />
      )}
      <div className="question-what">
        <span className="question-head">
          <strong>{title}</strong>
          {shown.map((object, i) => (
            <Named key={object.id ?? i} store={store} object={object} />
          ))}
          {objects.length > shown.length && <span>等 {objects.length} 项</span>}
        </span>
        {objects.length > 1 && changes.some(({ node }) => node !== undefined) ? (
          <>
            {changing.slice(0, open ? undefined : 1).map((object, i) => (
              <div key={object.id ?? i} className="question-of">
                <span>{object.name}</span>
                <Changed changes={changes.filter(({ node }) => node === object.id)} names={names} disclosure={disclosure} />
              </div>
            ))}
            {!open && changing.length > 1 && <span className="question-gives">共 {changing.length} 项改动</span>}
          </>
        ) : (
          <Changed changes={changes} names={names} disclosure={disclosure} />
        )}
        {!open && gives.length > 0 && !changes.length && (
          <span className="question-gives">{gives.map((given) => `${given.title}：${given.value}`).join('；')}</span>
        )}
        {!open && models.length > 0 && <span className="question-gives">{[...places, ...models].join('，')}</span>}
        {open && (
          <div className="question-stats">
            {models.length > 0 && <Stat label="模型">{models.join('、')}</Stat>}
            {places.length > 0 && <Stat label="运行于">{places.join('、')}</Stat>}
            {!!platforms?.length && !places.length && <Stat label="发送到">{platforms.join('、')}</Stat>}
            {gives.map((given, i) => (
              <Stat key={i} label={given.title}>
                {given.value}
              </Stat>
            ))}
            {why !== undefined && <Stat label={`${spaced(agent)}的说明`}>{why}</Stat>}
          </div>
        )}
        {refused && (
          <div className="question-refused">
            <Chip tone="warn">你之前拒绝过</Chip>
            {refused.word !== undefined && <span>你说：{refused.word}</span>}
            {since.length ? <Changed changes={since} names={names} disclosure={disclosure} /> : <span>和那次一样</span>}
          </div>
        )}
        {facts.map((fact) => (
          <span key={fact} className="question-fact">
            {fact}
          </span>
        ))}
        {changed !== undefined && <span className="question-moved">{changed}</span>}
        {withIt.length > 0 && (
          <span className="question-moved">
            也不做：
            {withIt.map((other) => `${other.title}${other.objects.map((object) => ` ${object.name}`).join('、')}`).join('，')}
          </span>
        )}
      </div>
      <span className="question-side">
        <span className="question-price">
          <Price line={line} />
          {line.timeBilled && <span className="question-clock">按时计费</span>}
          {irreversible && <Chip tone="warn">不能撤销</Chip>}
        </span>
        {more && (
          <button
            type="button"
            className="question-more"
            aria-expanded={open}
            aria-label={`${open ? '收起' : '展开'}${name}`}
            onClick={disclosure.toggle}
          >
            <icon.ChevronDown />
          </button>
        )}
      </span>
    </li>
  )
}

function Price({ line: { cost = [], unpriced, timeBilled } }: { line: QuestionLine }) {
  if (cost.length) return <span className="ui-mono">{`${cost.map(money).join(' + ')}${unpriced ? ' 起' : ''}`}</span>
  if (unpriced) return <span>价格未知</span>
  return timeBilled ? null : <span className="question-free">免费</span>
}

/** A card by its name, with the way to it while it is there. */
function Named({ store, object: { id, name } }: { store: Store; object: QuestionLine['objects'][number] }) {
  const nodes = useStore(store, (s) => s.doc.nodes)
  const to = id === undefined ? undefined : targetOf({ kind: 'edit', targets: [{ id, name }] }, nodes)
  if (typeof to !== 'function') return <span>{name}</span>
  return (
    <button type="button" className="link" onClick={() => to(store)}>
      {name}
    </button>
  )
}
