/**
 * Questions put to the person in an external agent's own MCP client, when its token allows it (`limits.elicit`) and no
 * page of the app is open to ask. The 2026-07-28 protocol asks by answering a call with `input_required` and takes the
 * answer with the same call sent again, so a call that asks keeps running here between the two requests, waiting on its
 * question, and the call sent again finds it by the `requestState` it was given. A 2025-11-25 client is never asked
 * this way: the kernel serves that protocol a request at a time, which cannot carry a request from the server.
 */
import type { Cost } from '@picreation/plugin-api'
import { randomUUID } from 'node:crypto'
import {
  inputRequired,
  inputResponse,
  type CallToolResult,
  type ClientCapabilities,
  type ElicitRequestFormParams,
  type InputRequiredResult,
  type InputResponseView,
  type PrimitiveSchemaDefinition,
} from '@modelcontextprotocol/server'
import type { AskVia } from '../ask'
import type { Principal } from '../shared/auth'
import { validateAnswer, type AskAnswer, type AskDetail, type AskField, type PendingAsk } from '../shared/ask'
import { money, sumCosts } from '../shared/image'

/**
 * How long a call that ended is kept for its client: one that answers its question as it times out, or after a page
 * answered it, still gets the result, rather than being told to call again and running it twice. A call is kept while
 * it runs, which its questions' timeouts bound.
 */
const GRACE_MS = 60_000

/** The longest wait a timer takes: one set for longer fires at once. */
const LONGEST_TIMER_MS = 2 ** 31 - 1

/** Whether a client that declared `capabilities` takes a form; a bare `elicitation: {}` predates the choice of modes. */
export function takesForms(capabilities: ClientCapabilities | undefined): boolean {
  const elicitation = capabilities?.elicitation
  return elicitation !== undefined && (elicitation.form !== undefined || elicitation.url === undefined)
}

const list = (costs: Cost[], unpriced = false) => [...sumCosts(costs).map(money), ...(unpriced ? ['价格未知'] : [])].join(' + ')

/** `detail` as lines of the form's message, which is plain text. */
function lines(detail: AskDetail): string[] {
  switch (detail.type) {
    case 'text':
      return [detail.text]
    case 'fact':
      return [`${detail.label}：${detail.value}`]
    case 'link':
      return [`${detail.label}：${detail.url}`]
    case 'steps':
      return detail.steps.map((step) => `· ${step.text}${step.cost?.length ? `（${list(step.cost)}）` : ''}`)
    case 'costs':
      return [
        ...detail.rows.map((row) => `${row.label}：${list(row.cost, row.unpriced)}`),
        `合计：${list(
          detail.total,
          detail.rows.some((row) => row.unpriced),
        )}`,
      ]
    case 'image':
      // A project picture is a file on this machine, which the client has no way to show.
      return ['（附有一张图，打开 PiCreation 可以看到）']
    case 'diff':
      return [`原来：${detail.before}`, `改为：${detail.after}`]
  }
}

function property(field: Exclude<AskField, { type: 'secret' }>): PrimitiveSchemaDefinition {
  const { title, description } = field
  switch (field.type) {
    case 'text':
      return { type: 'string', title, description, default: field.default }
    case 'number':
      return {
        type: field.integer ? 'integer' : 'number',
        title,
        description,
        minimum: field.min,
        maximum: field.max,
        default: field.default,
      }
    case 'boolean':
      return { type: 'boolean', title, description, default: field.default }
    case 'choice':
      return {
        type: 'string',
        title,
        description,
        oneOf: field.options.map((option) => ({ const: option.value, title: option.title })),
        default: field.default,
      }
  }
}

/**
 * The form that puts `ask` to the person, its details in the message and a property per field, a field with no default
 * required. Null for a question with a secret field: the protocol forbids asking for one in a form, and a page has the
 * field for it.
 */
export function formOf(ask: PendingAsk): ElicitRequestFormParams | null {
  const properties: Record<string, PrimitiveSchemaDefinition> = {}
  const required: string[] = []
  for (const [key, field] of Object.entries(ask.fields ?? {})) {
    if (field.type === 'secret') return null
    properties[key] = property(field)
    if (field.default === undefined) required.push(key)
  }
  const message = [ask.title, ask.message, ...(ask.details ?? []).flatMap(lines), `接受即「${ask.accept}」。`]
  return {
    mode: 'form',
    message: message.filter((line) => line !== undefined && line !== '').join('\n'),
    requestedSchema: { type: 'object', properties, ...(required.length ? { required } : {}) },
  }
}

/** The answer the person's `response` to a form gives a question of `fields`. */
export function answerOf(response: Extract<InputResponseView, { kind: 'elicit' }>, fields: Record<string, AskField>): AskAnswer {
  if (response.action !== 'accept') return { action: response.action }
  const checked = validateAnswer(fields, response.content ?? {})
  // A client checks a form against its schema, so values that fail ours come from no form the person filled in.
  return checked.ok ? { action: 'accept', values: checked.values } : { action: 'cancel' }
}

/** What a call is started with: how to stop it, where its progress goes, and how it may ask the person. */
interface HeldCaller {
  signal: AbortSignal
  progress(message: string): void
  via?: AskVia
}

/** One request that carries a call, first or sent again: its end, and how to send its client progress. */
interface Exchange {
  signal: AbortSignal
  report(message: string): void
}

interface Question {
  id: string
  form: ElicitRequestFormParams
  fields: Record<string, AskField>
  answer(answer: AskAnswer): void
}

/** A call under way that may stop to ask the person through its client. */
class HeldCall {
  readonly id = randomUUID()
  readonly abort = new AbortController()
  readonly principal: string
  readonly tool: string
  readonly result: Promise<CallToolResult>
  /** The question it waits on that its client has not answered yet. */
  question: Question | undefined
  /** Where its progress goes: the request waiting on it, if one is. */
  report: ((message: string) => void) | undefined
  /** Tells the request waiting on it that it asked. */
  wake: (() => void) | undefined
  forget: ReturnType<typeof setTimeout> | undefined
  /** Ends it when its token expires. */
  expiry: ReturnType<typeof setTimeout> | undefined

  constructor(principal: string, tool: string, first: Exchange, start: (call: HeldCall) => Promise<CallToolResult>) {
    this.principal = principal
    this.tool = tool
    // Set before it starts, so what it reports at once reaches the request that started it.
    this.report = first.report
    this.result = start(this)
  }
}

/** The calls of external agents that may ask, kept between the requests that carry a question and its answer. */
export class HeldCalls {
  readonly #calls = new Map<string, HeldCall>()

  /**
   * Starts a call of `tool` by `principal` with `run`, which may ask the person through the client when `elicit`, and
   * waits on it for the request `first`; see `#drive`. It is ended when the principal's token expires.
   */
  start(
    principal: Pick<Principal, 'id' | 'expiresAt'>,
    tool: string,
    elicit: boolean,
    first: Exchange,
    run: (caller: HeldCaller) => Promise<CallToolResult>,
  ): Promise<CallToolResult | InputRequiredResult> {
    const via =
      (call: HeldCall): AskVia =>
      (ask, over) => {
        const form = formOf(ask)
        if (!form) return null
        return new Promise((answer) => {
          call.question = { id: ask.id, form, fields: ask.fields ?? {}, answer }
          over.addEventListener('abort', () => {
            if (call.question?.id === ask.id) call.question = undefined
          })
          call.wake?.()
        })
      }
    const call = new HeldCall(principal.id, tool, first, (call) =>
      run({ signal: call.abort.signal, progress: (message) => call.report?.(message), ...(elicit ? { via: via(call) } : {}) }),
    )
    const ended = () => {
      clearTimeout(call.expiry)
      if (!this.#calls.has(call.id)) return
      call.forget = setTimeout(() => this.#calls.delete(call.id), GRACE_MS)
      // A call kept for a client that never comes back must not hold the kernel open when it stops.
      call.forget.unref()
    }
    call.result.then(ended, ended)
    this.#calls.set(call.id, call)
    this.#expire(call, principal.expiresAt)
    return this.#drive(call, first)
  }

  /**
   * Ends every call of `principal`, as its token was revoked. Ending the open requests of a revoked token reaches no
   * call that waits on its client's answer, and that call's question would stay for a page to answer in its name.
   */
  end(principal: string): void {
    for (const call of [...this.#calls.values()]) if (call.principal === principal) this.#end(call)
  }

  /** Ends `call` and its question, which ends as `cancel`, and forgets it: no client of its token may come back for it. */
  #end(call: HeldCall): void {
    this.#calls.delete(call.id)
    clearTimeout(call.forget)
    clearTimeout(call.expiry)
    call.abort.abort()
    const question = call.question
    call.question = undefined
    question?.answer({ action: 'cancel' })
  }

  /** Ends `call` once `at`, its token's expiry, has passed; never for a token that does not expire. */
  #expire(call: HeldCall, at: number | null): void {
    if (at === null) return
    const wait = at - Date.now()
    if (wait <= 0) return this.#end(call)
    call.expiry = setTimeout(() => this.#expire(call, at), Math.min(wait, LONGEST_TIMER_MS))
    call.expiry.unref()
  }

  /**
   * Gives the call that `principal` sent again with `state` the answer `responses` hold to its question, and waits on
   * it for the request `again`; see `#drive`. Null when no call of `tool` by that principal is held with that state, as
   * for state that is made up or kept past its call.
   */
  resume(
    principal: string,
    tool: string,
    state: string,
    responses: Record<string, unknown> | undefined,
    again: Exchange,
  ): Promise<CallToolResult | InputRequiredResult> | null {
    const call = this.#calls.get(state)
    if (!call || call.principal !== principal || call.tool !== tool) return null
    const question = call.question
    const response = question && inputResponse(responses, question.id)
    if (question && response?.kind === 'elicit') {
      call.question = undefined
      question.answer(answerOf(response, question.fields))
    }
    return this.#drive(call, again)
  }

  /**
   * Waits on `call` for one request: its result once it ends, or the input it requires once it asks, which the client
   * answers by sending the call again.
   */
  async #drive(call: HeldCall, { signal, report }: Exchange): Promise<CallToolResult | InputRequiredResult> {
    // A client that leaves a request before it is answered gives up on the call; a request answered with the call's
    // question has ended without that.
    const stop = () => call.abort.abort()
    signal.addEventListener('abort', stop)
    if (signal.aborted) stop()
    call.report = report
    try {
      while (!call.question) {
        const asked = new Promise<null>((resolve) => (call.wake = () => resolve(null)))
        const result = await Promise.race([call.result, asked])
        if (result) {
          this.#calls.delete(call.id)
          clearTimeout(call.forget)
          return result
        }
      }
      const { id, form } = call.question
      return inputRequired({ inputRequests: { [id]: inputRequired.elicit(form) }, requestState: call.id })
    } finally {
      signal.removeEventListener('abort', stop)
      if (call.report === report) call.report = undefined
      call.wake = undefined
    }
  }
}
