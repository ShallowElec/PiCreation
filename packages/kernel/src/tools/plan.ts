/**
 * A plan: the calls an agent means to make, checked as if it made them, put to the person as one question whose lines
 * they can each say no to. Each yes lets that one call through, for the arguments, the cards and the price it was read
 * with. A line may name a card an earlier line makes as `$1`, by that line's place, which it stands for once that call
 * is made (`Questions.went`).
 */
import { OWNER } from '../auth'
import type { AgentMode } from '../shared/agentMode'
import { money, sumCosts } from '../shared/image'
import { KernelError } from '../shared/rpc'
import { askerOf, cardState, modesThat, PLACE, runsOf, taskOf, without, type Question, type Questions } from '../questions'
import type { Need } from '../spend'
import { aboutOf, actsOf, judge, locationTerms, type Act, type Quoted } from './acts'
import { callDigest, toldOf } from './asked'
import { PAST_BUDGET } from './consent'
import type { Handles } from './handles'
import { cardsAsked, readFacts } from './questions'
import type { Audience, JsonSchema, PlanLine, ToolContext, ToolDef, ToolResult } from './registry'

interface Parts {
  ctx: ToolContext
  questions: Questions
  mode: AgentMode
  /** What the agent read from outside, which the person is told of. */
  outside: readonly string[]
  audience: Audience
  asks: Pick<Question, 'agent' | 'task'>
  check(tool: string, args: unknown, handles: Pick<Handles, 'id'>): { def: ToolDef; args: unknown }
  marked(def: ToolDef): JsonSchema
  quote(request: Quoted): Promise<Need | null>
  /** Takes out of texts what nobody is to read. */
  cut(text: string): string
  /** The agent may spend without asking, up to an allowance. */
  allowed: boolean
}

type Line = Omit<Question['lines'][number], 'id'>
/** A line as it was read: what it asks, and whether the mode asks about it at all. */
interface Read {
  line: Line
  asked: boolean
  admin: boolean
}

export async function proposed(summary: string, lines: readonly PlanLine[], parts: Parts): Promise<ToolResult> {
  const { ctx, questions, asks, audience, outside } = parts
  const read: Read[] = []
  // Plan prose goes to other devices on the account and can repeat a private entry verbatim.
  const privatePlan = lines.some((line) => line.tool === 'learn')
  for (const [i, line] of lines.entries()) {
    try {
      const one = await readLine(line, i + 1, parts)
      if (one) {
        if (privatePlan) delete one.line.why
        read.push(one)
      }
    } catch (error) {
      if (error instanceof KernelError) throw new KernelError(error.code, `Line ${i + 1}: ${error.message}`)
      throw error
    }
  }
  if (!read.some(({ asked }) => asked)) return { text: 'Nothing in this plan needs the person to say yes: go ahead with it.' }
  const nodes = read.flatMap(({ line }) => Object.keys(line.cards)).filter((id) => !PLACE.test(id))
  const { no, known, refused } = await questions.propose(
    {
      who: askerOf(ctx),
      ...taskOf(ctx),
      ...asks,
      account: ctx.account ?? OWNER,
      ...(read.some(({ admin }) => admin) ? { scope: 'admin' as const } : {}),
      ...(nodes[0] === undefined ? {} : { node: nodes[0] }),
      plan: { summary: privatePlan ? '计划包含保存私人记忆或技能' : summary, made: {} },
    },
    // What the agent read is of the whole plan, so it is told once.
    read.map(({ line }, i) => (i ? line : { ...line, facts: [...line.facts, ...readFacts(outside)] })),
  )
  const total = sumCosts(read.flatMap(({ line }) => line.cost ?? []))
  const about = total.length ? `, about ${total.map(money).join(' + ')}` : ''
  if (refused)
    return {
      text: `The person said no to all of this plan (q${no}): find another way that serves what they asked for, or ask them about it.`,
      isError: true,
    }
  if (known && !questions.waiting(askerOf(ctx)).some((q) => q.no === no))
    return { text: `The person answered this plan already (q${no}): make the calls they said yes to, each as the plan has it.` }
  return {
    text: [
      `Not done yet: the plan waits for the person to say yes (q${no}${about}).`,
      'Make none of its calls before they answer. They may say yes to some lines and no to others.',
      audience === 'mcp'
        ? `Call check_question q${no} for what they decide.`
        : 'Say what waits and end your turn: you will be told what they decide.',
      'After a yes, make each call they agreed to as the plan has it, one after another, with the handle of what line 1 made in place of $1.',
    ].join('\n'),
  }
}

async function readLine({ tool, args: given, why, estimate }: PlanLine, nth: number, parts: Parts): Promise<Read | null> {
  const { ctx, mode, check, marked, quote, allowed, cut } = parts
  if (tool === 'propose_plan') throw new KernelError('invalid', 'a plan has no plan in it.')
  if (tool === 'do_actions') throw new KernelError('invalid', 'Call do_actions directly. It puts its own lines to the person together.')
  const needs = new Set<number>()
  const { def, args } = check(tool, given, {
    id: (kind, value, at) => {
      const to = PLACE.exec(value)?.[1]
      if (to === undefined) return ctx.handles.id(kind, value, at)
      if (Number(to) >= nth) throw new KernelError('invalid', `${at}: ${value} names no line before this one.`)
      needs.add(Number(to))
      return value
    },
  })
  const targets = def.targets?.(args, ctx) ?? []
  const later = targets.some((id) => PLACE.test(id))
  const doing = await actsIn(def, args, ctx, later)
  const acts = doing.map((act) => judge(act, mode))
  // It is only looked at, which nobody needs to agree to.
  if (def.effect === 'read' && acts.every(({ verdict }) => verdict === 'do')) return null
  const spends = doing.flatMap((act) => act.spends ?? [])
  const { document } = ctx.session.bus
  const runs = spends.flatMap((spend) => (spend !== true && !spend.later && !spend.nodes.some((id) => PLACE.test(id)) ? [spend] : []))
  const quotes = (await Promise.all(runs.map(quote))).filter((need) => need !== null)
  const loose = resultsAside(def, doing)
  const cards = Object.fromEntries(
    Object.entries(cardsAsked(document, targets, spends.length > 0)).map(([id, { name, ...card }]) =>
      PLACE.test(id)
        ? [id, { name: `第 ${id.slice(1)} 步新建的卡片`, was: '' }]
        : [id, { ...card, name, was: cardState(document, id, loose) }],
    ),
  )
  // Pricing may have waited for a backend to finish starting. Compare the destination it found.
  const started = spends.map((spend) =>
    spend === true
      ? runsOf(document, tool, targets, callDigest(def, marked(def), args, doing, without(targets)))
      : runsOf(document, spend.kind, spend.nodes, undefined, { session: ctx.session, account: ctx.account, cards }),
  )
  /** Part of what it costs is known only once it is made. */
  const unknown = runs.length < spends.length
  const guessed = unknown && estimate !== undefined
  const cost = sumCosts([...quotes.flatMap(({ price }) => price.cost), ...(guessed ? [estimate] : [])]).filter((c) => c.amount > 0)
  const unpriced = quotes.flatMap(({ price }) => price.unpriced)
  const hourly = quotes.flatMap(({ price }) => price.hourly ?? [])
  const rates = quotes.some(({ price }) => price.rates) ? quotes.flatMap(({ price }) => price.rates ?? price.hourly ?? []) : undefined
  const past = quotes.some((need) => need.past)
  const facts = [
    ...acts.flatMap((act) => act.facts),
    ...quotes.flatMap((need) => need.facts),
    ...(guessed
      ? [`Agent 估计花费 ${money(estimate)}`, '现在还不知道会发送到哪个平台，如果要发送，运行前会再问一次']
      : unknown
        ? ['现在还不知道花费，运行前会再问一次']
        : []),
  ]
  const platforms = [...new Set(quotes.flatMap((need) => need.platforms))]
  const refused = started.some((runs) => parts.questions.refusedRun({ who: askerOf(ctx), ...taskOf(ctx) }, runs))
  const asked = refused || acts.some(({ verdict }) => verdict !== 'do') || quotes.some((need) => need.always) || (unknown && !allowed)
  const asksIn = (other: AgentMode) => doing.some((act) => judge(act, other).verdict !== 'do') || spends.length > 0
  return {
    asked: mode !== 'bypass' && (mode === 'review' || asked),
    admin: def.admin === true,
    line: {
      title: def.title,
      nth,
      ...(why === undefined ? {} : { why }),
      effect: def.effect,
      ...(needs.size ? { needs: [...needs] } : {}),
      ...(await toldOf(def, marked(def), args, ctx, cut)),
      facts: [...new Set(facts)],
      ...(acts.some((act) => act.timeBilled) && { timeBilled: true }),
      irreversible: acts.some((act) => act.irreversible) || cost.length > 0 || unpriced.length > 0,
      ...(cost.length ? { cost } : {}),
      // Named by no call of 活动: none waits on it, as the plan's own is answered by all of them.
      call: '',
      digest: callDigest(def, marked(def), args, doing),
      ...(started.length ? { runs: Object.assign({}, ...started) as Record<string, string> } : {}),
      about: aboutOf(def, args, targets),
      cards,
      planned: loose ? 'loose' : 'asIs',
      terms: [
        ...new Set([
          ...acts.flatMap((act) => [...act.risks, ...act.facts]),
          ...locationTerms(doing),
          ...platforms,
          ...(past ? [PAST_BUDGET] : []),
        ]),
      ],
      // In this mode the whole of a plan is one, with what of it needs no yes.
      modes: modesThat((other) => other === mode || (other !== 'bypass' && asksIn(other))),
      ...(unknown && !guessed ? {} : { price: { cost, unpriced, hourly, ...(rates && { rates }) } }),
      platforms,
      again: 'make that call as the plan has it',
    },
  }
}

/** Whether what runs made of its cards since a yes to a call of `def` does not matter to that: to a deletion it does. */
export const resultsAside = ({ effect, name }: Pick<ToolDef, 'effect' | 'name'>, acts: readonly Act[]): boolean =>
  effect !== 'destructive' &&
  name !== 'edit_studio' &&
  name !== 'edit_layers' &&
  !acts.some(({ does, readsResults }) => readsResults || does === 'shot.delete' || does === 'shot.replace' || does === 'exportFilm')

/** What a call does; all its tool can where that is not to be told before the card is there it is to do it to. */
async function actsIn(def: ToolDef, args: unknown, ctx: ToolContext, later: boolean): Promise<readonly Act[]> {
  try {
    return (await def.acts?.(args, ctx)) ?? actsOf(def)
  } catch (error) {
    if (later && error instanceof KernelError) return actsOf(def)
    throw error
  }
}
