/** What agents are told of the questions their calls put to the person (`../questions.ts`), and the tool to wait on one. */
import type { ProjectDocument } from '@picreation/core'
import { z } from 'zod'
import { askerOf, cardState, type News, type Question, type Ruling } from '../questions'
import { nameIn } from '../plain'
import { filmName, filmPlace } from '../shared/film'
import { cardTitle, readImage } from '../shared/image'
import { shotLabel } from '../shared/storyboard'
import type { Audience, ToolDef, ToolResult } from './registry'

/** Less than the minute many clients give a call. */
const WAIT_MS = 45_000

/** What an agent does after a yes. */
const AGAIN = 'make that same call again'

/** What the person decided, one a line; what to do now is said with each, as a small model may read only that. */
export const inNews = (news: readonly News[]): string =>
  news
    .map(({ no, nth, title, yes, word, again = AGAIN, held, cut }) =>
      yes && held
        ? `The person said yes to q${no} (${title}). ${cut ? 'PiCreation closed while the call that asked went on, which may not have finished: look at the project before you make it again.' : 'The call that asked needed nothing more and went on by itself: do not make it again.'}${word === undefined ? '' : ` What they said with it: ${JSON.stringify(word)}`}`
        : yes
          ? `The person said yes to q${no}${nth === undefined ? '' : ` line ${nth}`} (${title}): ${again} now, it will go through once.${word === undefined ? '' : ` What they said with it, which holds for that call too: ${JSON.stringify(word)}`}`
          : `The person said no to q${no}${nth === undefined ? '' : ` line ${nth}`} (${title}): find another way that serves what they asked for, or ask them about it. That very call gets the same no in this task; a changed one is put to them again.${word === undefined ? '' : ` What they said: ${JSON.stringify(word)}`}`,
    )
    .join('\n')

/** What waits, a line each. */
export const inWaiting = (waiting: readonly (Pick<Question, 'no'> & { title: string })[]): string =>
  waiting.map(({ no, title }) => `Still waiting for the person: q${no} (${title}).`).join('\n')

/**
 * What a call hears that did nothing: what waits, what to do now and what not, first and by itself, as small models read.
 * `again` is what it does after a yes.
 */
export function ruledOut(ruling: Extract<Ruling, { is: 'no' | 'wait' }>, title: string, audience: Audience, again = AGAIN): ToolResult {
  const q = `q${ruling.no}`
  if (ruling.is === 'no') return { text: inNews([{ no: ruling.no, title, yes: false, word: ruling.word }]), isError: true }
  return {
    text: [
      `Not done yet: it waits for the person to say yes (${q}: ${title}).`,
      `Go on with what does not need it; making this call again before they answer changes nothing.`,
      audience === 'mcp'
        ? `When nothing else is left to do, call check_question ${q}. After a yes, ${again}.`
        : `When nothing else is left to do, say what waits and end your turn: you will be told what they decide. After a yes, ${again}.`,
      ...(ruling.covers ? [`It takes the place of ${ruling.covers.map((no) => `q${no}`).join(', ')}.`] : []),
      ...(ruling.changed
        ? [
            `Their earlier yes was not for this: ${ruling.changed.length ? `${ruling.changed.join('、')} changed since` : 'what it would do or cost changed since'}.`,
          ]
        : []),
    ].join('\n'),
  }
}

/** What the person is told of the words from `outside` that the agent read before it asks. */
export const readFacts = (outside: readonly string[]): string[] =>
  outside.length ? [`读过外部内容：${outside.map(nameIn).join('、')}`] : []

/** What the person knows card `id` by. */
export function cardName(document: ProjectDocument, id: string): string {
  if (filmPlace(id)) return nameIn(filmName(document.nodes, id))
  const node = document.nodes[id]
  const picture = node && readImage(node)
  const name = picture ? cardTitle(document, picture) : node?.params.name
  const title = (typeof name === 'string' && nameIn(name)) || '未命名图片'
  const label = picture?.shotId && shotLabel(document.nodes, picture.shotId)
  if (!label) return title
  const current = nameIn(label)
  return title === current ? title : `${current}（卡片：${title}）`
}

/** The cards `ids` as a question about them keeps them, or one about `runs` of them (`Line.cards`). */
export const cardsAsked = (document: ProjectDocument, ids: readonly string[], runs = false): Question['lines'][number]['cards'] =>
  Object.fromEntries(
    ids.map((id) => {
      const recipe = runs && document.nodes[id] ? readImage(document.nodes[id])?.recipe : undefined
      return [
        id,
        {
          name: cardName(document, id),
          was: cardState(document, id),
          ...(recipe ? { recipe } : {}),
        },
      ]
    }),
  )

export const checkQuestion: ToolDef<{ question: string }> = {
  name: 'check_question',
  title: '等待决定',
  description:
    'Waits up to 45 seconds for the person to answer a question a call of yours put to them, such as q3, and says what they decided. Do first whatever does not need the answer; call it again if they have not answered yet.',
  effect: 'read',
  input: z.object({
    question: z
      .string()
      .regex(/^q\d+$/)
      .describe('The question, as the call that waits named it, such as q3.'),
  }),
  source: 'builtin',
  does: [],
  // An answer goes to the built-in agent by itself.
  audience: ['mcp'],
  async run({ question }, ctx) {
    const { questions } = ctx.session
    const who = askerOf(ctx)
    const no = Number(question.slice(1))
    const stands = questions ? await questions.settled(who, no, WAIT_MS, ctx.signal) : 'gone'
    if (stands === 'waiting')
      return { text: `${question} still waits for the person. Go on with what does not need it, or call check_question ${question} again.` }
    if (stands === 'gone')
      return { text: `${question} is over: there is no such question of yours any more. If you still want it done, make the call again.` }
    // Told with this, those answered meanwhile beside it.
    const others = (await questions!.news(who)).filter((news) => news.no !== no)
    return { text: inNews([...stands, ...others]) }
  },
}
