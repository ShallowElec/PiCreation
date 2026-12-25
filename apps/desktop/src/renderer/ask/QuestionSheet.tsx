/**
 * What an agent waits for the person to decide, in the sheet at the right: what it wants, why it says it does, each
 * thing it would do with a tick to take it out, what that costs, and one button that says what is agreed to. The pill of
 * the agent opens it (agent/AtWork.tsx); it takes no focus as it does, and closed, the question goes on waiting.
 */
import { money, readImage, shownResult, stillOf, placeOf } from '@picreation/kernel/shared/image'
import { thumbUrl } from '@picreation/kernel/shared/api'
import type { AgentQuestion, QuestionLine, QuestionOver, QuestionReply } from '@picreation/kernel/shared/question'
import { spaced } from '@picreation/kernel/shared/reason'
import { KernelError } from '@picreation/kernel/shared/rpc'
import { useCallback, useEffect, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react'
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
import { useStore, type State, type Store } from '../store'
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
import './questionSheet.css'

/** How many lines are worth a button that ticks them all. */
const MANY = 6
/** How many of a line's cards are named before the rest are counted. */
const NAMED = 3

/** Draws the question that is open, and keeps what was ticked and written of each while it waits. */
export function QuestionSheet({ store }: { store: Store }) {
  const questions = useStore(store, (s) => s.questions)
  const id = useStore(store, (s) => s.question)
  const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set())
  const [readings, setReadings] = useState<Readonly<Record<string, Reading>>>({})
  const [overs, setOvers] = useState<Readonly<Record<string, QuestionOver>>>({})
  const [sending, setSending] = useState(false)
  const [problem, setProblem] = useState<string>()
  /** The questions whose answer may have arrived though the page heard of none. */
  const [unheard, setUnheard] = useState<ReadonlySet<string>>(new Set())
  const waiting = useMemo(() => waitingFor(questions, answered), [questions, answered])
  const here = waiting.find((question) => question.id === id)
  // The one last shown stays, to say how it ended.
  const [held, setHeld] = useState(here)
  if (here && here !== held) setHeld(here)
  if (here && !readings[here.id]) setReadings({ ...readings, [here.id]: begun(here.lines) })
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
      const rest = waitingFor(store.state.questions, done)
      const next = rest.find((question) => question.id === from) ?? rest[0]
      setReadings(({ [from]: reading, ...others }) =>
        next?.id === from && reading ? { ...others, [from]: goneOn(next.lines, reading) } : others,
      )
      store.set({ question: next?.id ?? null })
    },
    [answered, store],
  )
  const question = here ?? (held?.id === id ? held : undefined)
  const over = id === null ? undefined : overs[id]
  const isAnswer = !over || ['yes', 'no', 'some'].includes(over.how)
  // It left the list after an answer that came to nobody's ear here: that was this one.
  const arrived = id !== null && !here && !sending && unheard.has(id) && isAnswer
  useEffect(() => {
    if (arrived) goOn(id, [])
    else if (id !== null && !question) store.set({ question: null })
  }, [arrived, id, question, goOn, store])

  if (id === null || !question || arrived) return null
  const answer = (reply: QuestionReply) => {
    if (sending) return
    setSending(true)
    setProblem(undefined)
    api.answerQuestion(id, reply).then(
      () => {
        setSending(false)
        goOn(id, [...Object.keys(reply.yes), ...reply.no])
      },
      (error: unknown) => {
        setSending(false)
        const { message } = worded(error, 'question')
        if (!(error instanceof KernelError)) setUnheard((all) => new Set([...all, id]))
        if (!(error instanceof KernelError)) setProblem('没有收到回应，你的选择还在，请再试一次')
        else setProblem(error.code === 'unavailable' ? `${message}，你的选择还在` : message)
      },
    )
  }
  const others = waiting.filter((other) => other.id !== id)
  return (
    <Sheet
      key={`${id} ${readings[id]?.opened.join()}`}
      store={store}
      question={question}
      over={here || sending ? undefined : overText(question.agent, over)}
      others={others.length}
      toNext={() => store.set({ question: (others.find(({ at }) => at > question.at) ?? others[0])?.id ?? null })}
      reading={readings[id] ?? begun(question.lines)}
      setReading={(reading) => setReadings((all) => ({ ...all, [id]: reading }))}
      sending={sending}
      problem={problem}
      answer={answer}
    />
  )
}

/** What the main button says is agreed to: 「允许删除 2 张」, or of several kinds 「同意 4 项，最多 US$0.16」. */
function agreeText(lines: readonly QuestionLine[], doc: State['doc']): string {
  const { most, unknown } = priceOfAll(lines)
  const titles = [...new Set(lines.map(({ title }) => title))]
  const ids = lines.flatMap(({ objects }) => objects.map((object) => object.id ?? ''))
  const deletes = lines.every(({ effect }) => effect === 'destructive')
  if (!lines.length) return '同意'
  const count = Math.max(ids.length, lines.length)
  const what =
    titles.length === 1
      ? `允许${titles[0]}${count > 1 || (deletes && ids.length) ? ` ${count} ${deletes ? unitOf(doc, ids) : '项'}` : ''}`
      : `同意 ${lines.length} 项`
  const cost = most.map(money).join(' + ')
  return `${what}${!cost ? '' : unknown ? `，${cost} 起` : `，最多 ${cost}`}`
}

function Sheet({
  store,
  question,
  over,
  others,
  toNext,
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
  toNext(): void
  reading: Reading
  setReading(reading: Reading): void
  sending: boolean
  problem: string | undefined
  answer(reply: QuestionReply): void
}) {
  const doc = useStore(store, (s) => s.doc)
  const at = useStore(
    store,
    (s) => s.agents.find(({ waiting }) => waiting === question.id) ?? s.agents.find(({ name }) => name === question.agent),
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
  const reply = agreeing(lines, reading)
  const { most, unknown } = priceOfAll(agreed)
  const isAll = agreed.length === lines.length
  const says = question.summary ?? question.task
  // What a yes as it stands would have done to each card, on the card.
  const cards = new Map<string, Set<string>>()
  if (over === undefined)
    for (const { title, objects } of agreed)
      for (const { id } of objects) if (id !== undefined) cards.set(id, new Set([...(cards.get(id) ?? []), title]))
  const marked = JSON.stringify([...cards].map(([id, titles]) => [id, [...titles].join('、')]))
  useEffect(() => {
    const marks = marksOf(store)
    marks.ask(agent, hue, new Map(JSON.parse(marked) as [string, string][]), store.state.doc)
    return () => marks.ask(agent, hue, new Map(), store.state.doc)
  }, [store, agent, hue, marked])
  // Said with a no alone, it would be lost with a yes to all.
  const lost = reading.word.trim() !== '' && !reply.no.length
  const why = lost ? `写给 ${spaced(agent)}的话只随拒绝发送：勾掉不要的，或点「拒绝」` : agreed.length ? undefined : '还没有勾选'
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
  return (
    <PageSheet
      label="Agent 的询问"
      name={
        <span className="page-sheet-name">
          <Who name={agent} hue={hue} />
          {others > 0 && (
            <button type="button" className="btn small" data-tip="看下一个" onClick={toNext}>
              还有 {others} 个
            </button>
          )}
        </span>
      }
      close={() => store.set({ question: null })}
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
            data-tip={why}
            onKeyDown={still}
            onClick={({ detail }) => detail > 1 || why !== undefined || answer(reply)}
          >
            {agreeText(agreed, doc)}
          </button>
        ) : (
          <button type="button" className="btn" onClick={others ? toNext : () => store.set({ question: null })}>
            {others ? '下一个' : '关闭'}
          </button>
        )
      }
    >
      <h3>{wants(agent, lines)}</h3>
      {over !== undefined && <p role="status">{over}</p>}
      {(problem ?? (pressOnly || undefined)) && (
        <p className="question-problem" role="alert">
          {problem ?? '回车不会回答，请点按钮，或按空格'}
        </p>
      )}
      {says !== undefined && (
        <section className="question-says">
          <h4>{spaced(agent)}的说明</h4>
          <p>{says}</p>
        </section>
      )}
      <fieldset disabled={over !== undefined}>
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
      {(most.length > 0 || unknown) && (
        <div className="question-sum">
          <Stat label={unknown ? '至少花' : '最多花'} mono>
            {most.length ? most.map(money).join(' + ') : '价格未知'}
          </Stat>
          <BudgetLeft store={store} />
        </div>
      )}
      {over === undefined && (
        <input
          className="question-word"
          maxLength={500}
          aria-label={`告诉 ${spaced(agent)}怎么改`}
          placeholder={`告诉 ${spaced(agent)}怎么改`}
          value={reading.word}
          onChange={(e) => setReading({ ...reading, word: e.currentTarget.value })}
        />
      )}
    </PageSheet>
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
  const more = why !== undefined || gives.length > 0 || models.length > 0 || !!platforms?.length || objects.length > NAMED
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
                <Changed changes={changes.filter(({ node }) => node === object.id)} names={names} />
              </div>
            ))}
            {!open && changing.length > 1 && <span className="question-gives">共 {changing.length} 项改动</span>}
          </>
        ) : (
          <Changed changes={changes} names={names} />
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
            {since.length ? <Changed changes={since} names={names} /> : <span>和那次一样</span>}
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
        <Price line={line} />
        {/* That money does not come back is what its price says. */}
        {irreversible && effect !== 'run' && <Chip tone="warn">不能撤销</Chip>}
        {(more || objects.length > 1) && (
          <button
            type="button"
            className="question-more"
            aria-expanded={open}
            aria-label={`${open ? '收起' : '展开'}${name}`}
            onClick={() => setOpen(!open)}
          >
            <icon.ChevronDown />
          </button>
        )}
      </span>
    </li>
  )
}

function Price({ line: { cost = [], unpriced, effect } }: { line: QuestionLine }) {
  if (cost.length) return <span className="ui-mono">{`${cost.map(money).join(' + ')}${unpriced ? ' 起' : ''}`}</span>
  if (unpriced) return <span>价格未知</span>
  return effect === 'run' ? <span className="question-free">免费</span> : null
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
