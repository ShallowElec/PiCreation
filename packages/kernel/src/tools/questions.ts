/** What agents are told of the questions their calls put to the person (`../questions.ts`), and the tool to wait on one. */
import { z } from 'zod'
import { askerOf, type News, type Question } from '../questions'
import type { ToolDef } from './registry'

/** Less than the minute many clients give a call. */
const WAIT_MS = 45_000

/** What the person decided, one a line; what to do now is said with each, as a small model may read only that. */
export const inNews = (news: readonly News[]): string =>
  news
    .map(({ no, title, yes }) =>
      yes
        ? `The person said yes to q${no} (${title}): make that same call again now, it will go through once.`
        : `The person said no to q${no} (${title}): do not do it, nor the same thing another way, unless they ask for it.`,
    )
    .join('\n')

/** What waits, a line each. */
export const inWaiting = (waiting: readonly (Pick<Question, 'no'> & { title: string })[]): string =>
  waiting.map(({ no, title }) => `Still waiting for the person: q${no} (${title}).`).join('\n')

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
