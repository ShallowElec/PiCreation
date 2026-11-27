/**
 * A built-in agent that needs no provider or network, for the app's end-to-end tests (`--fake-agent`): each prompt
 * adds one picture it describes, through the same tools, ledger and undo as a real turn, and each model answer costs
 * US$0.01, so the receipt has something to show.
 */
import type { AgentModels } from '@picreation/agent'
import { fauxAgentModels, fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from '@picreation/agent/testing'

const COST = 0.01
/** The faux provider answers from a list that runs out; this is more answers than any test asks for. */
const ANSWERS = 1000

/** Adds a picture for the person's newest words, and once the tool has answered, says it is done. */
const answer: FauxResponseStep = (context) => {
  const last = context.messages.at(-1)
  if (last?.role !== 'user') return fauxAssistantMessage('加好了。')
  // A turn's message puts the canvas note before the person's words.
  const prompt = typeof last.content === 'string' ? last.content : (last.content.findLast((c) => c.type === 'text')?.text ?? '')
  return fauxAssistantMessage(fauxToolCall('create_pictures', { pictures: [{ prompt }] }))
}

export const fakeAgentModels = (): AgentModels =>
  fauxAgentModels(
    Array.from({ length: ANSWERS }, () => answer),
    { cost: COST },
  )
