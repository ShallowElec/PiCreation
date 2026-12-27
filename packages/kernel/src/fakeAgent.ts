/**
 * A built-in agent that needs no provider or network, for the app's end-to-end tests (`--fake-agent`): each prompt
 * adds one picture it describes, through the same tools, ledger and undo as a real turn, and each model answer costs
 * US$0.01, so the receipt has something to show. A prompt that holds `HOLD` is not answered until its turn is stopped,
 * so a test can see a turn run; one that begins with `CALLS` has the calls to make, one after another.
 */
import { readFileSync } from 'node:fs'
import type { AgentModels } from '@picreation/agent'
import { fauxAgentModels, fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from '@picreation/agent/testing'

const COST = 0.01
/** The faux provider answers from a list that runs out; this is more answers than any test asks for. */
const ANSWERS = 1000
const HOLD = '等到停止'
/** Before the calls a prompt has the agent make, as JSON: `调用 [["generate", { "items": ["p1"] }]]`. */
const CALLS = '调用 '

type Message = Parameters<Extract<FauxResponseStep, (...args: never[]) => unknown>>[0]['messages'][number]

/** The words of `message`; of a turn's, the person's, which the canvas note goes before. */
const wordsOf = ({ content }: Message): string =>
  typeof content === 'string' ? content : (content.findLast((c) => c.type === 'text')?.text ?? '')

/**
 * What comes next of the calls the person last asked for in `messages`; undefined once all are made. As an agent does,
 * it ends its turn at a call that waits for a yes, and makes that again after the answer, but for a plan.
 */
function nextCall(messages: readonly Message[]) {
  // Keep the replay out of the user's words. Tool arguments such as captions: "none" are not a request for subtitles.
  const replay = process.env['PICREATION_AGENT_REPLAY']
  const from = messages.findLastIndex((message) => message.role === 'user' && (replay || wordsOf(message).startsWith(CALLS)))
  if (from < 0) return undefined
  const script = replay ? readFileSync(replay, 'utf8') : wordsOf(messages[from]!).slice(CALLS.length)
  const calls = JSON.parse(script) as Parameters<typeof fauxToolCall>[]
  const waits = (message: Message) => wordsOf(message).startsWith('Not done yet')
  if (messages.at(-1)?.role === 'toolResult' && waits(messages.at(-1)!)) return fauxAssistantMessage('等你回答。')
  const made = messages.slice(from).filter((m) => m.role === 'toolResult' && (m.toolName === 'propose_plan' || !waits(m)))
  const next = calls[made.length]
  return next && fauxAssistantMessage(fauxToolCall(...next))
}

/** Adds a picture for the person's newest words, and once the tool has answered, says it is done. */
const answer: FauxResponseStep = (context, options) => {
  const tools = context.messages.some((m) => m.role === 'system' && m.toolsAdded?.length)
  const next = tools && nextCall(context.messages)
  if (next) return next
  const last = context.messages.at(-1)
  // A plan's answer is not proof a repeat was turned away: report the tool's own verdict.
  if (last?.role === 'toolResult' && last.isError)
    return fauxAssistantMessage(/^The person said no to q\d+ \(/.test(wordsOf(last)) ? '这次调用未获同意。' : '调用失败。')
  // Hold the final response too, so a test can observe the time between a tool and the model answering it.
  const request = context.messages.findLast((m) => m.role === 'user')
  const prompt = request ? wordsOf(request) : ''
  const signal = options?.signal
  if (prompt.includes(HOLD) && signal)
    return new Promise((resolve) => signal.addEventListener('abort', () => resolve(fauxAssistantMessage('停了。')), { once: true }))
  if (last?.role !== 'user') return fauxAssistantMessage('加好了。')
  // Layout requests have no tools; a vision answer requires the actual image part in the request.
  if (!tools) {
    const picture = typeof last.content !== 'string' && last.content.some((c) => c.type === 'image')
    return fauxAssistantMessage(
      JSON.stringify({
        prompt: picture ? '从图中提取的构图' : '灯塔海报',
        regions: [
          { label: 'object', caption: '白色灯塔', bbox: [0.2, 0.3, 0.7, 0.9] },
          { label: 'text', caption: '手写标题', text: '归航', bbox: [0.1, 0.05, 0.9, 0.25] },
        ],
      }),
    )
  }
  return fauxAssistantMessage(fauxToolCall('create_pictures', { pictures: [{ prompt }] }))
}

export const fakeAgentModels = (): AgentModels =>
  fauxAgentModels(
    Array.from({ length: ANSWERS }, () => answer),
    { cost: COST },
  )
