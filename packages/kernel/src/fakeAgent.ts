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
  if (
    prompt.startsWith('演示读取剧本') &&
    last?.role === 'toolResult' &&
    last.toolName === 'read_story' &&
    last.content[0]?.type === 'text'
  ) {
    const { episodeId, source, scriptLength } = JSON.parse(last.content[0].text) as {
      episodeId: string
      source?: string
      scriptLength?: number
    }
    if (scriptLength === 0) return fauxAssistantMessage('[waiting] 请补充剧本原文。')
    if (source !== undefined) return fauxAssistantMessage(`剧本原文：${source}`)
    return fauxAssistantMessage(fauxToolCall('read_story', { episodeId }), { stopReason: 'toolUse' })
  }
  if (last?.role === 'toolResult' && last.toolName === 'audit_cut') {
    const pictures = last.content.filter((c) => c.type === 'image')
    return fauxAssistantMessage(pictures.length ? `收到 ${pictures.length} 张验片画面。` : '[unverified] 没有收到验片画面。')
  }
  if (
    prompt.startsWith('演示局部剪辑') &&
    last?.role === 'toolResult' &&
    last.toolName === 'read_cut' &&
    last.content[0]?.type === 'text'
  ) {
    const { documentId, episodeId, cutId, rev, clips } = JSON.parse(last.content[0].text) as {
      documentId: string
      episodeId: string
      cutId: string
      rev: number
      clips?: { id: string }[]
    }
    if (!clips?.length) return fauxAssistantMessage('请先放入画面。')
    const operations = clips.slice(0, 2).map(({ id }, i) => ({ type: 'transform', clip: id, values: { scale: i === 0 ? 1.2 : 1.4 } }))
    return fauxAssistantMessage(
      fauxToolCall('edit_timeline', { documentId, episodeId, cutId, rev, operations, reason: '从远景逐步推近，突出灯塔' }),
      { stopReason: 'toolUse' },
    )
  }
  if (last?.role === 'toolResult' && last.toolName === 'edit_timeline')
    return fauxAssistantMessage(last.isError ? '剪辑未应用。' : '剪辑步骤已结束。')
  if (last?.role !== 'user') return fauxAssistantMessage('加好了。')
  // Layout requests have no tools; a vision answer requires the actual image part in the request.
  if (!tools) {
    const picture = typeof last.content !== 'string' && last.content.some((c) => c.type === 'image')
    if (picture && prompt.startsWith('画面检索\n'))
      return fauxAssistantMessage(JSON.stringify({ matches: [{ panel: 1, reason: '看见蓝色的海' }] }))
    if (prompt.startsWith('预告选镜\n')) return fauxAssistantMessage(JSON.stringify({ picks: [1], avoid: [], reason: '开场建立悬念' }))
    if (prompt.startsWith('提示词翻译\n')) {
      const texts = JSON.parse(prompt.slice('提示词翻译\n'.length)) as string[]
      return fauxAssistantMessage(JSON.stringify(texts.map((_, i) => `a lighthouse by the sea, number ${i + 1}`)))
    }
    if (prompt.startsWith('字幕翻译\n')) {
      const input = JSON.parse(prompt.slice('字幕翻译\n'.length)) as { lines: { cue: number }[] }
      return fauxAssistantMessage(JSON.stringify({ lines: input.lines.map(({ cue }) => ({ cue, text: `Line ${cue}` })) }))
    }
    if (picture && prompt.startsWith('画面连续性检查'))
      return fauxAssistantMessage(JSON.stringify({ findings: [{ panel: 2, code: 'wardrobe', text: '两个镜头中的外套颜色不同' }] }))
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
  if (prompt.startsWith('演示读取剧本')) return fauxAssistantMessage(fauxToolCall('read_story', {}), { stopReason: 'toolUse' })
  if (prompt.startsWith('仅验看这条导出记录。') && prompt.includes('audit_cut')) {
    const target = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1)) as NonNullable<Parameters<typeof fauxToolCall>[1]>
    return fauxAssistantMessage(fauxToolCall('audit_cut', target), { stopReason: 'toolUse' })
  }
  if (prompt.startsWith('演示局部剪辑')) return fauxAssistantMessage(fauxToolCall('read_cut', {}), { stopReason: 'toolUse' })
  return fauxAssistantMessage(fauxToolCall('create_pictures', { pictures: [{ prompt }] }))
}

export const fakeAgentModels = (): AgentModels =>
  fauxAgentModels(
    Array.from({ length: ANSWERS }, () => answer),
    { cost: COST },
  )
