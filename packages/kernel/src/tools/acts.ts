/**
 * What a tool call does, as actions of the catalogue, and what each risks here and now: the catalogue says all an action
 * can risk, and the kernel knows what of that this call does not, such as code where what it needs is installed. The
 * dispatcher holds each to the agent's mode by that, so nothing else says what an agent is asked about.
 */
import type { Effect, Risk, Undo } from '@picreation/core'
import { actions } from './actionIndex'
import type { AgentMode } from '../shared/agentMode'
import { gate, risksOf, type CatalogueEntry } from '../shared/catalogue'
import { sizeText } from '../shared/size'
import { nameIn, plain } from '../plain'
import { digestOf } from '../questions'
import type { SpendRequest } from '../spend'

/** What an action no person has does, as a plugin's tool. */
interface Own {
  title: string
  undo: Undo
  risks: readonly Risk[]
}

/** What the kernel found of an action here and now: which risks of it are not there or are more, and what to tell of it. */
interface Known {
  not?: readonly Risk[]
  /** What it risks here that the action does not elsewhere. */
  also?: readonly Risk[]
  facts?: readonly string[]
  timeBilled?: true
}

/** The runs a call starts, which can be priced before; `later`, only once the call has changed what they are of. */
export type Quoted = Pick<SpendRequest, 'kind' | 'nodes'> & { later?: true }

export interface Act {
  /** The action, by its id in the catalogue. */
  does: string | Own
  /** A specific target for a catalogue action whose own title is generic. */
  title?: string
  /** What it is given, of settings only those that change; left out, it may risk all the action can. */
  args?: unknown
  known?: readonly Known[]
  /** A new result on the same source card changes what this operation copies, even if its recipe has not changed. */
  readsResults?: boolean
  /** Its price is weighed as it is about to be spent (`ToolContext.spend`), so what it costs and sends out is asked then: `true` for what only the call itself can price. */
  spends?: true | Quoted
}

/** An act as the gate has it, with what to tell the person of it. */
export interface Judged {
  title: string
  risks: readonly Risk[]
  verdict: ReturnType<typeof gate>
  facts: readonly string[]
  timeBilled?: true
  /** It cannot be taken back by undo or the trash. */
  irreversible: boolean
  /** It can be taken back and risks nothing, so 全部审核 may ask about it with others in one question. */
  ordinary: boolean
}

const entry = (id: string): CatalogueEntry => {
  const found = actions().get(id)
  if (!found) throw new Error(`a tool does ${id}, which is no action`)
  return found
}

/** The formats that hold data alone; any other may hold code, as a pickle does whatever its name ends in. */
const DATA = /\.(?:safetensors|gguf|json|txt|md|png|jpe?g|webp)$/i

/** What downloading `files` risks: nothing by their code where all are known to have none. */
export const formats = (files: readonly string[]): Known => ({ not: files.every((name) => DATA.test(name)) ? ['code'] : [] })

/** What `missing`, the component an action installs first, has the person know; nothing when all it needs is there. */
export const installs = (missing: { name: string; bytes?: number } | null): Known =>
  missing
    ? { not: [], facts: [`会先下载安装 ${nameIn(missing.name)}${missing.bytes === undefined ? '' : `（${sizeText(missing.bytes)}）`}`] }
    : { not: ['code'] }

/** Keep the action readable even when the two full names do not fit the question title. */
export function locationTitle(model: string, backend: string): string {
  const title = `将 ${model} 的运行位置设为 ${backend}`
  return title.length <= 40 ? title : `为 ${plain(model, 28)} 选择运行位置`
}

/** A card can infer a different model on retry even when the agent repeated the same arguments. */
export const locationTerms = (acts: readonly Act[]): string[] =>
  acts.flatMap(({ does, args }) => (does === 'runOn' && args !== undefined ? [digestOf(does, args)] : []))

/** What sending a model to run elsewhere costs by itself: only a machine billed by the time does, named in `billed`. */
export const billing = (billed: string | undefined): Known =>
  billed === undefined ? { not: ['money'] } : { timeBilled: true, facts: [`「${nameIn(billed)}」按时计费`] }

/** What deleting `theirs`, pictures others made in a shared project, takes from them: undo is by person, so not theirs. */
export const takesFrom = (theirs: readonly { name: string; by: string }[]): Known =>
  theirs.length
    ? { also: ['purge'], facts: theirs.map(({ name, by }) => `「${nameIn(name)}」是 ${nameIn(by)} 做的，删除后对方不能撤销`) }
    : {}

/**
 * What a tool that names no action does, by its effect: a deletion counts as one for good, as nothing says what it takes.
 * One that runs may change cards too, which no price tells of, so it is asked about before it begins as well as at what
 * it spends.
 */
function byEffect(title: string, effect: Effect): Act[] {
  const does: Own = {
    title,
    undo: { read: 'look', edit: 'step', destructive: 'none', run: 'none' }[effect] as Undo,
    risks: effect === 'destructive' ? ['purge'] : [],
  }
  return effect === 'run' ? [{ does }, { does, spends: true }] : [{ does }]
}

/** The acts of a tool that says none: each of the actions it is for, whatever its arguments. */
export const actsOf = ({ title, effect, does = [] }: { title: string; effect: Effect; does?: readonly string[] }): Act[] =>
  does.length ? does.map((id) => ({ does: id })) : byEffect(title, effect)

/** What a call of `def` is about (`Line.about`): what its tool says, else its cards. */
export const aboutOf = <A>(
  { name, about }: { name: string; about?: ((args: A) => string) | undefined },
  args: A,
  targets: readonly string[],
) => (about ? [about(args)] : targets).map((what) => `${name}\n${what}`)

/** What `mode` has become of `act` (`gate`). */
export function judge({ does, title, args, known = [], spends }: Act, mode: AgentMode): Judged {
  const action = typeof does === 'string' ? entry(does) : does
  const not = new Set([...known.flatMap((k) => k.not ?? []), ...(spends ? (['money', 'send'] as const) : [])])
  const all = typeof does === 'string' && args !== undefined ? risksOf(entry(does), args) : action.risks
  const risks = [...new Set([...all.filter((risk) => !not.has(risk)), ...known.flatMap((k) => k.also ?? [])])]
  return {
    title: title ?? action.title,
    risks,
    verdict: gate(mode, { undo: action.undo, risks, own: false }),
    facts: known.flatMap((k) => k.facts ?? []),
    ...(known.some((k) => k.timeBilled) && { timeBilled: true }),
    irreversible: risks.includes('purge'),
    ordinary: !risks.length && action.undo !== 'none',
  }
}
