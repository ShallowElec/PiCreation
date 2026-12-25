/** For tests of tools: a person who answers whatever an agent's call asks, as pages have it. */
import { join } from 'node:path'
import { callUnderWay } from '../activity'
import { Questions } from '../questions'
import type { Session } from '../session'
import type { AgentQuestion, QuestionReply } from '../shared/question'
import type { ToolResult } from '../tools/registry'

export const questionsIn = (dir: string): Promise<Questions> =>
  Questions.open(join(dir, 'questions.json'), (message) => {
    throw new Error(message)
  })

/** What a page that shows `lines` says to them: yes or no to all, or to each by `yes`, where undefined leaves one waiting. */
export function replying(
  lines: AgentQuestion['lines'],
  yes: boolean | ((line: AgentQuestion['lines'][number]) => boolean | undefined),
): QuestionReply {
  const says = typeof yes === 'boolean' ? () => yes : yes
  return {
    yes: Object.fromEntries(lines.filter((line) => says(line) === true).map(({ id, as }) => [id, as])),
    no: lines.filter((line) => says(line) === false).map(({ id }) => id),
  }
}

/**
 * What `call` comes to once the person said `yes`, or no, to what it asks, which `asked` takes: one that is held goes on
 * by itself then, and an agent makes any other again.
 */
export async function decided(
  { questions }: Session,
  call: () => Promise<ToolResult>,
  yes: boolean,
  asked: AgentQuestion[] = [],
): Promise<ToolResult> {
  if (!questions) return call()
  const answer = async (which: (question: AgentQuestion) => boolean) => {
    const waiting = questions.pending().filter(which)
    asked.push(...waiting)
    for (const { id, account, lines } of waiting) await questions.answer(id, replying(lines, yes), { account, admin: true })
    return waiting.length > 0
  }
  // The call that asks says that it is held only once it knows its question.
  const off = questions.listen(() => {
    const record = callUnderWay.getStore()
    setImmediate(() => void answer(({ id }) => record?.asking.has(id) === true))
  })
  const result = await call().finally(off)
  return (await answer(() => true)) ? call() : result
}
