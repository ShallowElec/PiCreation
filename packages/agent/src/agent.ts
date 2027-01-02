import { Agent, type AgentEvent, type AgentMessage, type AgentTool, type ThinkingLevel } from '@earendil-works/pi-agent-core'
import { normalizeContext, type AssistantMessage, type ImageContent, type TextContent } from '@earendil-works/pi-ai'
import type { Cost, LoginProvider } from '@picreation/plugin-api'
import type { AgentModels } from './providers'

/** A tool as the model is told about it; `parameters` is a JSON Schema object. */
export interface ToolSpec {
  name: string
  label: string
  description: string
  parameters: object
}

export interface TurnContext {
  turn: string
  /** The page the turn was asked from, so a view command such as `show` reaches the person who asked. */
  client?: string
}

/**
 * The tools the agent may call. The agent holds no policy: what a call may do is decided behind `call`, by the
 * kernel's dispatcher and bus, never by the prompt.
 */
export interface ToolHost {
  tools(): ToolSpec[]
  call(
    name: string,
    args: unknown,
    turn: TurnContext,
    signal: AbortSignal,
  ): Promise<{ content: (TextContent | ImageContent)[]; isError?: boolean }>
}

/** What goes before the person's words. */
export interface Before {
  /** The canvas as the person sees it now, in compact form; nothing is added when empty. */
  viewNote: string
  /** The pictures they point at, each with what the note calls it; a model that cannot see gets only the names. */
  pictures?: readonly { name: string; data: string; mime: string }[]
}

export interface TurnOptions extends TurnContext, Before {
  /** A login provider's id. */
  provider: string
  /** A model id of that provider; the newest its rule finds when absent. */
  model?: string
  effort: ThinkingLevel
  /** Wait between operations, never replay a paid call. */
  checkpoint?(): Promise<void> | void
}

export type AgentRunEvent =
  | { type: 'started'; turn: string }
  | { type: 'retrying'; turn: string }
  | { type: 'tool_start'; turn: string; tool: string; label: string; args: unknown }
  | { type: 'tool_end'; turn: string; tool: string; label: string; summary: string; isError: boolean }
  /** The message being written, as far as it is. */
  | { type: 'saying'; turn: string; text: string }
  | { type: 'text'; turn: string; text: string }
  | { type: 'done'; turn: string; text: string }
  | { type: 'error'; turn: string; message: string }
  | { type: 'aborted'; turn: string }

/**
 * What refused a model request, as far as pi's error text tells: the provider refused the login's key or token (401,
 * 403), the account has no money left (402, or OpenAI's `insufficient_quota`), too many requests (429), or the request
 * never reached the provider.
 */
type TurnFailure = 'key' | 'quota' | 'busy' | 'unreachable'

/**
 * pi hands a failed request over as text only, written by its own format (`OpenAI API error (401): {…}`, `429: {…}`)
 * or the provider SDK's (`401 Incorrect API key…`), so the status is read back out of the first line. A request that
 * never got an answer names the system's code, which pi adds from the error's causes.
 */
const STATUS = /^(?:[^\n]*?\((\d{3})\):|(\d{3})\b)/
const OFFLINE =
  /\b(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT)\b|^Connection error/

function failureOf(message: string): TurnFailure | undefined {
  const found = STATUS.exec(message)
  const status = Number(found?.[1] ?? found?.[2])
  if (status === 401 || status === 403) return 'key'
  if (status === 402 || message.includes('insufficient_quota')) return 'quota'
  if (status === 429) return 'busy'
  if (!found && OFFLINE.test(message)) return 'unreachable'
  return undefined
}

export interface TurnSummary {
  turn: string
  /** The model's last reply. */
  text: string
  /** The tool calls in the order they ran. */
  tools: { name: string; label: string; isError: boolean }[]
  aborted: boolean
  /**
   * Why the model's request failed, as the provider said. A failed tool is not an error of the turn: the model sees it
   * and goes on.
   */
  error?: string
  /** What refused the request, when its error tells. */
  failure?: TurnFailure
}

export interface BuiltInAgentOptions {
  models: Pick<AgentModels, 'resolve' | 'billing' | 'stream'>
  host: ToolHost
  systemPrompt: string
  onEvent(event: AgentRunEvent): void
  /** Called per model response, so the caller can weigh it against the turn's cap and abort. */
  onUsage(usage: { cost: Cost; billing: NonNullable<LoginProvider['billing']> }): void
}

const SUMMARY_LENGTH = 120
const TRUNCATED = 'Stream ended without finish_reason'

const costOf = (message: AssistantMessage): Cost => ({ amount: message.usage.cost.total, currency: 'USD' })

const textOf = (content: readonly { type: string; text?: string }[]) =>
  content.flatMap((block) => (block.type === 'text' && block.text ? [block.text] : [])).join('\n')

/** The first line of a tool result, short enough for the status line. */
function summarize(result: { content?: readonly { type: string; text?: string }[] } | undefined): string {
  const [line = ''] = textOf(result?.content ?? [])
    .trim()
    .split('\n', 1)
  return line.length > SUMMARY_LENGTH ? `${line.slice(0, SUMMARY_LENGTH - 1)}…` : line
}

/**
 * One conversation of the built-in agent, for one project and one page: the kernel keeps one per pair and makes a new
 * one for 新对话. Each turn is a prompt that runs until the model stops calling tools.
 */
export class BuiltInAgent {
  readonly #o: BuiltInAgentOptions
  #agent: Agent | undefined
  #stop: AbortController | undefined

  constructor(o: BuiltInAgentOptions) {
    this.#o = o
  }

  /** A single response, without a conversation or a tool loop, even if the provider replies with a tool call. */
  static async once(
    models: Pick<AgentModels, 'stream'>,
    model: Awaited<ReturnType<AgentModels['resolve']>>,
    request: { systemPrompt: string; text: string; image?: ImageContent; effort: Exclude<ThinkingLevel, 'off'>; signal: AbortSignal },
  ) {
    const { systemPrompt, text, image, effort, signal } = request
    const context = normalizeContext({
      systemPrompt,
      messages: [{ role: 'user', content: image ? [{ type: 'text', text }, image] : text, timestamp: Date.now() }],
    })
    const stream = await models.stream(model, context, { signal, reasoning: effort, maxRetries: 0 })
    const reply = await stream.result()
    const { stopReason } = reply
    return {
      cost: costOf(reply),
      stopReason,
      failure: stopReason === 'error' ? failureOf(reply.errorMessage ?? '') : undefined,
      text: stopReason === 'stop' ? textOf(reply.content) : '',
    }
  }

  async prompt(text: string, ctx: TurnOptions): Promise<TurnSummary> {
    if (this.#stop) throw new Error('a turn is running; steer it instead')
    const stop = (this.#stop = new AbortController())
    const turn: TurnContext = { turn: ctx.turn, client: ctx.client }
    const summary: TurnSummary = { turn: ctx.turn, text: '', tools: [], aborted: false }
    try {
      const model = await this.#o.models.resolve(ctx.provider, ctx.model)
      const billing = await this.#o.models.billing(ctx.provider)
      await ctx.checkpoint?.()
      // Stopped while the model was being looked up: nothing has run, so nothing is sent.
      if (stop.signal.aborted) return this.#end(summary, { stopReason: 'aborted' })

      const specs = this.#o.host.tools()
      const labels = new Map(specs.map((spec) => [spec.name, spec.label]))
      const tools = specs.map((spec): AgentTool => ({
        ...spec,
        // The turn's own signal, so a tool that is stopped is stopped with its turn.
        execute: async (_id, args) => ({ ...(await this.#o.host.call(spec.name, args, turn, stop.signal)), details: undefined }),
      }))
      const agent = (this.#agent ??= new Agent({
        initialState: { systemPrompt: this.#o.systemPrompt, model, thinkingLevel: ctx.effort, tools },
        // Only the turn can retry: the ledger must see each response before another request leaves.
        streamFn: (model, context, options) => this.#o.models.stream(model, context, { ...options, maxRetries: 0 }),
        // A turn's writes are undone as one step in order, and later calls often depend on earlier ones.
        toolExecution: 'sequential',
        // pi-agent-core attributes requests to pi by default; they come from PiCreation.
        identity: { attribution: null },
      }))
      // A turn may change the model or effort, and plugins add and remove tools between turns; pi tells the model.
      agent.state.model = model
      agent.state.thinkingLevel = ctx.effort
      agent.state.tools = tools

      const seen: { last?: AssistantMessage } = {}
      // The other events are pi's bookkeeping.
      const unsubscribe = agent.subscribe((event: AgentEvent) => {
        if (event.type === 'turn_start') {
          stop.signal.throwIfAborted()
          return ctx.checkpoint?.()
        }
        if (event.type === 'message_update' && event.message.role === 'assistant') {
          const { type } = event.assistantMessageEvent
          if (type === 'text_delta') this.#o.onEvent({ type: 'saying', turn: ctx.turn, text: textOf(event.message.content) })
        } else if (event.type === 'message_end' && event.message.role === 'assistant') {
          seen.last = event.message
          this.#o.onUsage({ cost: costOf(event.message), billing })
          if (event.message.stopReason === 'error' || event.message.stopReason === 'aborted') {
            // pi has appended this reply, including any incomplete tool calls. Keep its cost but not its content.
            agent.state.messages.pop()
            return
          }
          const reply = textOf(event.message.content)
          if (!reply) return
          summary.text = reply
          this.#o.onEvent({ type: 'text', turn: ctx.turn, text: reply })
        } else if (event.type === 'tool_execution_start') {
          const label = labels.get(event.toolName) ?? event.toolName
          this.#o.onEvent({ type: 'tool_start', turn: ctx.turn, tool: event.toolName, label, args: event.args })
          return ctx.checkpoint?.()
        } else if (event.type === 'tool_execution_end') {
          const label = labels.get(event.toolName) ?? event.toolName
          const { isError } = event
          summary.tools.push({ name: event.toolName, label, isError })
          this.#o.onEvent({ type: 'tool_end', turn: ctx.turn, tool: event.toolName, label, summary: summarize(event.result), isError })
          return ctx.checkpoint?.()
        }
      })
      const onAbort = () => agent.abort()
      stop.signal.addEventListener('abort', onAbort)
      const first = agent.state.messages.length
      try {
        this.#o.onEvent({ type: 'started', turn: ctx.turn })
        if (!stop.signal.aborted) await agent.prompt(this.#message(text, ctx, model))
        if (!stop.signal.aborted && seen.last?.stopReason === 'error' && seen.last.errorMessage === TRUNCATED) {
          // Continue once from the last user message or tool result. pi picks up queued steers without replaying tools.
          this.#o.onEvent({ type: 'retrying', turn: ctx.turn })
          if (!stop.signal.aborted) await agent.continue()
        }
      } finally {
        stop.signal.removeEventListener('abort', onAbort)
        unsubscribe()
        // Consent ends with this turn, even on cancellation or error. Another model may get the next request.
        const { messages } = agent.state
        for (let i = first; i < messages.length; i++) {
          const message = messages[i]!
          if (message.role === 'toolResult' && message.content.some((part) => part.type === 'image'))
            messages[i] = { ...message, content: message.content.filter((part) => part.type === 'text') }
          else if (message.role === 'user' && typeof message.content !== 'string')
            messages[i] = {
              ...message,
              content: message.content.map((part) => (part.type === 'image' ? { type: 'text', text: 'No longer attached.' } : part)),
            }
        }
      }
      if (stop.signal.aborted) return this.#end(summary, { stopReason: 'aborted' })
      // pi ends every run with a response, a failed or stopped one included.
      if (!seen.last) throw new Error('pi ended a turn without a response')
      return this.#end(summary, seen.last)
    } finally {
      // A steer belongs to the turn it was sent into, also one that stopped or failed before reaching pi.
      this.#agent?.clearAllQueues()
      this.#stop = undefined
    }
  }

  /** Drop model history between turns without resetting the kernel's constraints on the work. */
  forgetHistory(): void {
    if (this.#stop) throw new Error('cannot forget a running turn')
    this.#agent = undefined
  }

  /** Adds a message to the running turn; the model reads it before its next request. */
  steer(text: string, before: Before = { viewNote: '' }): void {
    if (!this.#stop || !this.#agent) throw new Error('no turn is running')
    this.#agent.steer(this.#message(text, before, this.#agent.state.model))
  }

  /** Stops the running turn: the tool running is passed an aborted signal and the model is not asked again. */
  abort(): void {
    this.#stop?.abort()
  }

  /**
   * The canvas note rides in the person's message as a fenced block. A system message would not do: providers without
   * mid-conversation system messages fold every one into the system prompt, which then changes each turn (losing the
   * prompt cache) and keeps every old note; and the note holds untrusted text, such as prompts read from imported
   * pictures, that must not gain a system message's authority. The fence's own tags are escaped inside it.
   */
  #message(text: string, { viewNote, pictures = [] }: Before, model: { input: readonly string[] }): AgentMessage {
    const timestamp = Date.now()
    if (!viewNote && !pictures.length) return { role: 'user', content: text, timestamp }
    const canvas = `<canvas>\n${viewNote.replace(/<(\/?canvas)/gi, '&lt;$1')}\n</canvas>`
    const shown = model.input.includes('image')
      ? pictures.flatMap(({ name, data, mime }) => [
          { type: 'text' as const, text: `${name}, as it showed when they asked:` },
          { type: 'image' as const, data, mimeType: mime },
        ])
      : pictures.length
        ? [
            {
              type: 'text' as const,
              text: `You cannot see pictures, so these were not sent: ${pictures.map(({ name }) => name).join(' ')}.`,
            },
          ]
        : []
    return {
      role: 'user',
      content: [...(viewNote ? [{ type: 'text' as const, text: canvas }] : []), ...shown, { type: 'text', text }],
      timestamp,
    }
  }

  #end(summary: TurnSummary, last: Pick<AssistantMessage, 'stopReason' | 'errorMessage'>): TurnSummary {
    const { turn } = summary
    if (last.stopReason === 'aborted') {
      summary.aborted = true
      this.#o.onEvent({ type: 'aborted', turn })
    } else if (last.stopReason === 'error' || last.stopReason === 'length') {
      summary.error = last.stopReason === 'length' ? '模型回复达到长度上限，已截断。' : (last.errorMessage ?? 'the model request failed')
      const failure = failureOf(summary.error)
      if (failure) summary.failure = failure
      this.#o.onEvent({ type: 'error', turn, message: summary.error })
    } else {
      this.#o.onEvent({ type: 'done', turn, text: summary.text })
    }
    return summary
  }
}
