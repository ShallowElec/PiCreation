/** For tests of tools: a person who answers whatever an agent's call asks, as pages have it. */
import { join } from 'node:path'
import { Questions } from '../questions'
import type { Session } from '../session'
import type { AgentQuestion } from '../shared/question'
import type { ToolResult } from '../tools/registry'

export const questionsIn = (dir: string): Promise<Questions> =>
  Questions.open(join(dir, 'questions.json'), (message) => {
    throw new Error(message)
  })

/** What `call` comes to once the person said `yes`, or no, to what it asks, which `asked` takes: an agent makes it again then. */
export async function decided(
  { questions }: Session,
  call: () => Promise<ToolResult>,
  yes: boolean,
  asked: AgentQuestion[] = [],
): Promise<ToolResult> {
  const result = await call()
  const waiting = questions?.pending() ?? []
  if (!questions || !waiting.length) return result
  asked.push(...waiting)
  for (const { id, account, lines } of waiting)
    await questions.answer(id, Object.fromEntries(lines.map((line) => [line.id, yes])), { account, admin: true })
  return call()
}
