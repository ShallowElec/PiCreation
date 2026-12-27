/**
 * The built-in agent in the kernel: one conversation per open project and page, its turns run as the actor
 * `agent:builtin` through the dispatcher, each turn's writes undone as one step under its prompt, what its model calls
 * cost put in the project's ledger and weighed against the turn's caps, and its logins asked of the person through
 * Ask. `@picreation/agent` holds no policy; everything a turn may do is decided here, by the dispatcher and by the bus.
 */
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { BuiltInAgent, createAgentModels, type AgentModels, type AgentSecrets, type ToolHost, type TurnSummary } from '@picreation/agent'
import { equal, type Actor, type Change, type ProjectDocument } from '@picreation/core'
import { loginProviderSchema, type Cost, type LoginProvider } from '@picreation/plugin-api'
import { MESSAGES } from '@picreation/provider-kit'
import { Inspections, openingStatus, PictureReview } from './agentChecks'
import { layoutInput, parseLayout } from './agentLayout'
import type { Ask } from './ask'
import type { Contributions } from './contributions'
import {
  CreationTask,
  briefOf,
  checking,
  computeOf,
  continuesOrder,
  continuing,
  downloadOf,
  firstBatchOnly,
  pictureLimitOf,
} from './creationTask'
import type { TurnLimits } from './computeTarget'
import type { CreationSnapshot } from './shared/creation'
import type { Offering } from './shared/image'
import type { Views } from './views'
import { agentKey } from './agentModes'
import { accountOf, OWNER, refusal } from './auth'
import { askerOf, isNo, titleOf, type Question } from './questions'
import { inNews } from './tools/questions'
import type { Session } from './session'
import { builtinAgent, type AgentState, type AgentTurn, type Receipt, type ReceiptCounts } from './shared/agent'
import type { AgentPreferences } from './shared/api'
import type { AskAnswer, AskDetail, AskOrigin, AskRequest } from './shared/ask'
import type { Principal } from './shared/auth'
import type { LayoutRequest } from './shared/calls/agent'
import { messageOf, worded } from './shared/reason'
import { modeNow, type ModeSet } from './shared/agentMode'
import { KernelError, type CallContext } from './shared/rpc'
import type { Live } from './live'
import { tierOf, type Dispatcher, type Scope } from './tools/dispatcher'
import type { CallerContext, ToolRegistry } from './tools/registry'
import { withoutPaths } from './withoutPaths'

type Interaction = Parameters<AgentModels['login']>[2]
type AuthPrompt = Parameters<Interaction['prompt']>[0]
type AuthEvent = Parameters<Interaction['notify']>[0]

/**
 * Who the built-in agent is in the history, the ledger and the bus, acting for `principal`: on a single-user kernel one
 * agent, whose turns tell its conversations apart; on a server each person's own (`agent:<account>`), so one person's
 * agent neither undoes another's steps nor spends of another's budget. Its spend is put down to that person's account.
 */
function agentOf(principal: Principal | undefined): Pick<Running, 'actor' | 'account' | 'accountName'> {
  const account = accountOf(principal)
  const actor = builtinAgent(principal?.account)
  if (principal?.account === undefined) return { actor, account }
  return { actor, account, accountName: principal.name }
}
const RECEIPTS = 20
/** How much of the prompt names the turn in the undo history. */
const LABEL_LENGTH = 20
const NO_PROVIDER = '先在「设置 › Agent」中登录模型提供商'
const TAKEN = '这个页面上正在运行另一个令牌的 Agent'
const CHANGED_MODEL = 'Agent 的提供商或模型已变更，请重新确认后再试'
const CANCELLED_LAYOUT = '已取消布局规划'
const CAPPED = '这一轮的花费到了上限，已经停下。已经开始的生成会继续完成。'
/** The questions a turn puts to its page, which go with the turn when it stops. */
const TURN_ASKS = new Set<AskOrigin['kind']>(['agent'])
/** Why a login did not finish, by how its question ended. */
const NOT_LOGGED_IN: Record<Exclude<AskAnswer['action'], 'accept'>, string> = {
  decline: '已取消登录',
  cancel: '登录的询问已取消',
  timeout: '登录超时，已取消',
  unavailable: '没有打开的页面可以完成登录',
}
/** The one field of a login question. */
const FIELD = 'value'

/**
 * A failed model request in words for the person: what refused it and where to fix it, with the wording a cloud
 * platform's failures have; the provider's own text goes to 明细. `name` is the provider's, `oauth` whether its login is
 * an account rather than a key.
 */
function failedText({ failure }: Pick<TurnSummary, 'failure'>, name: string, oauth: boolean): string {
  if (failure === 'key')
    return oauth ? `「${name}」拒绝了登录：在「设置 › Agent」重新登录` : `「${name}」拒绝了 API 密钥：在「设置 › Agent」更换密钥`
  if (failure) return MESSAGES[failure]
  return `「${name}」没有完成这次请求：稍后重试，原文见明细`
}

export interface AgentServiceOptions {
  /** The open project's session; null while none is open. */
  open(): Session | null
  /** The agent's part of `account`'s vault, where pi keeps their logins. */
  secrets(account: string): AgentSecrets
  /** Makes the models of the login providers read, over one person's `secrets`; `createAgentModels` when left out. */
  models?(providers: readonly LoginProvider[], secrets: AgentSecrets): AgentModels
  registry: Pick<ToolRegistry, 'list' | 'schema' | 'get'>
  catalog?(account: string): Offering
  views?: Pick<Views, 'of' | 'active'>
  dispatcher: Pick<Dispatcher, 'call'>
  /** Hears of each turn as it begins and ends, and stops one. */
  live?: Pick<Live, 'turnBegan' | 'turnEnded'>
  asks: Pick<Ask, 'ask' | 'cancel'>
  /** `account`'s choices of provider, model and effort, and their cap on a turn. */
  preferences(account: string): AgentPreferences
  /** How far `account`'s agent goes by itself, as they have it now. */
  mode(account: string): ModeSet
  systemPrompt: string
  emit(state: AgentState): void
  newId(): string
  /** Hears a login provider file left out, and why. */
  warn(message: string): void
  /** Hears what failed outside any turn's receipt, such as a ledger entry not written. */
  error(message: string): void
}

interface Conversation {
  agent: BuiltInAgent
  /** Whose page it is, and who it is to the questions it asks (`askerOf`). */
  caller: CallContext
  asker: string
  running?: Running
  task?: CreationTask
  limits: TurnLimits
  /** Only card identities and result counts survive an approval, never a previous model's visual verdict. */
  comparison?: Pick<PictureReview, 'candidates' | 'pendingVariant'>
}

/** The most of an agent's last reply that 活动 keeps. */
const MAX_REPLY = 2_000

interface Running {
  turn: string
  /** The agent as the person it acts for (`agentOf`). */
  actor: Actor
  account: string
  accountName?: string
  session: Session
  conversation: Conversation
  task?: CreationTask
  client?: string
  /** The principal whose page asked for it; only it steers or stops the turn. */
  owner?: string
  label: string
  status: string
  waitingSince?: number
  checks: Inspections
  pictures: PictureReview
  stalled?: string
  checksOnly: boolean
  /** Withdraw a pending write or hash wait without stopping the model or jobs already submitted. */
  pendingWork?: AbortController
  scope: Scope
  /** What the turn's model calls may cost, as the preferences said when it started. */
  modelCap: Cost
  /** Stops what the turn does before the agent has started it. */
  stop: AbortController
  /** Set once the agent started the turn, which a steer then reaches; until then steers wait in `steers`. */
  started: boolean
  steers: string[]
  /** Stopped because what it spent reached a cap. */
  capped: boolean
}

/**
 * A receipt as the turn left it, with the account it was for; what the ledger and the runs still add is read as the
 * receipt is.
 */
type Ended = Omit<Receipt, 'entries' | 'total' | 'counts'> & { counts: Omit<ReceiptCounts, 'generated'>; account: string }

/**
 * One person's agent: the models of the login providers over their vault, the logins under way, by provider, with what
 * each is doing, and the state their pages were last told.
 */
interface Person {
  models: AgentModels
  logins: Map<string, string>
  /** The providers that refused the login on a turn since it was made, until it is made again or ended. */
  refused: Set<string>
  shown?: AgentState
}

/** The provider, model and effort a turn runs with. */
interface Choice {
  provider: string
  model?: string
  effort: AgentPreferences['effort']
}

type ModelTurn = Pick<Running, 'session' | 'turn' | 'actor' | 'account' | 'modelCap'>

function recordUsage(running: ModelTurn, title: string, cost: Cost, billing: NonNullable<LoginProvider['billing']>): Promise<void> {
  return running.session.ledger.add({
    at: Date.now(),
    actor: running.actor,
    turn: running.turn,
    account: running.account,
    kind: 'llm',
    title,
    // A plan's requests are paid by the person's subscription; pi prices them by its list all the same.
    cost: [billing === 'plan' ? { ...cost, amount: 0 } : cost],
    estimated: true,
    billing,
  })
}

/**
 * A page's conversation, by who asks and from which page: a client id is the caller's own word, so it never reaches
 * another principal's conversation (ruling 31).
 */
const keyOf = (caller: CallContext) => JSON.stringify([caller.principal?.id ?? null, caller.client ?? null])
const layoutKey = (caller: CallContext, id: string) =>
  JSON.stringify([accountOf(caller.principal), caller.principal?.id, caller.client, id])
const isOf = (running: Running, caller: CallContext) => running.client === caller.client && running.owner === caller.principal?.id

/**
 * The nodes `changes` added and the ones already there that they changed, by each node's first write: one added and
 * then edited is added. Only nodes still in `document` count, since one deleted, by the turn or by someone else while
 * it ran, is no longer there to show.
 */
function nodeCounts(changes: readonly Change[], document: ProjectDocument): Omit<ReceiptCounts, 'generated'> {
  const added = new Map<string, boolean>()
  for (const { table, id, before } of changes)
    if (table === 'nodes' && !added.has(id) && id in document.nodes) added.set(id, before === undefined)
  const created = [...added.values()].filter(Boolean).length
  return { created, changed: added.size - created }
}

const amountIn = (costs: Cost[], currency: string) => costs.reduce((sum, c) => (c.currency === currency ? sum + c.amount : sum), 0)

/**
 * What a turn asked for by `principal` may do: what its token may, as an MCP agent with that token could; an
 * in-process caller, with none, may do anything.
 */
const scopeOf = (principal: Principal | undefined): Scope => ({
  audience: 'builtin',
  ...(principal && { principal }),
  tier: principal ? (tierOf(principal.scopes) ?? 'read') : 'run',
  admin: refusal(principal, 'admin') === null,
})

/** A login provider file as the agent reads it, or why it cannot be used. */
async function parse(path: string | undefined): Promise<LoginProvider | string> {
  if (path === undefined) return 'not a file inside the plugin’s folder'
  let json: unknown
  try {
    json = JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    // The parser's message quotes the file, and the log reaches pages and remote clients.
    if (error instanceof SyntaxError) return 'not valid JSON'
    throw error
  }
  const result = loginProviderSchema.safeParse(json)
  return result.success ? result.data : result.error.message
}

/**
 * The login providers of the plugins turned on: the built-in plugins' first, so a third-party file that takes an id
 * or a pi provider of theirs is the one left out. A file that cannot be read is told to `warn` and left out.
 */
async function loginProviders(index: Pick<Contributions, 'list' | 'fileOf'>, warn: (message: string) => void): Promise<LoginProvider[]> {
  const declared = index.list('agentProviders', { enabled: true }).toSorted((a, b) => Number(b.builtIn) - Number(a.builtIn))
  const read = await Promise.all(
    declared.map(async ({ plugin, data: { file } }) => ({ plugin, file, read: await parse(await index.fileOf(plugin, file)) })),
  )
  return read.flatMap(({ plugin, file, read }) => {
    if (typeof read !== 'string') return [read]
    warn(`left out the agent login ${plugin}: ${file}: ${read}`)
    return []
  })
}

const loginLabels = new Map([
  ['Browser login (default)', '浏览器登录'],
  ['Sign in with browser (recommended)', '浏览器登录'],
  ['Device code login (headless)', '设备码登录'],
  ['Sign in with device code (when signing in from another device)', '设备码登录'],
  ['Bearer token', '访问令牌'],
  ['AWS profile', 'AWS 配置文件'],
  ['Existing AWS credential chain', '已有 AWS 凭据链'],
  ['Google Cloud API key', 'Google Cloud API 密钥'],
  ['Application Default Credentials', '应用默认凭据'],
  ['Service account credentials file', '服务账号凭据文件'],
  ['Enter Cloudflare account ID', 'Cloudflare 账号 ID'],
  ['Enter Cloudflare AI Gateway ID', 'Cloudflare AI Gateway ID'],
  ['Enter AWS profile name', 'AWS 配置名称'],
  ['Enter Google Cloud project ID', 'Google Cloud 项目 ID'],
  ['Enter Google Cloud location', 'Google Cloud 区域'],
  ['Enter service account credentials file path', '服务账号凭据文件路径'],
])

/** The question a login prompt of pi becomes; pi's own words are English, so the common prompts get the app's. */
function question(prompt: AuthPrompt, name: string): Pick<AskRequest, 'message' | 'fields'> {
  switch (prompt.type) {
    case 'secret':
      return { message: `填写 ${name} 的 API 密钥。`, fields: { [FIELD]: { type: 'secret', title: 'API 密钥' } } }
    case 'manual_code':
      return {
        message: '复制链接，在浏览器中打开并授权。若未自动返回，请粘贴跳转后的网址或授权码。',
        fields: { [FIELD]: { type: 'text', title: '跳转后的网址或授权码' } },
      }
    case 'text':
      return { fields: { [FIELD]: { type: 'text', title: loginLabels.get(prompt.message) ?? prompt.message } } }
    case 'select': {
      const options = prompt.options.map((o) => ({ value: o.id, title: loginLabels.get(o.label) ?? o.label }))
      const title = prompt.options.every((o) => loginLabels.has(o.label)) ? '登录方式' : prompt.message
      return { fields: { [FIELD]: { type: 'choice', title, options } } }
    }
  }
}

/** What a login's notice shows alongside the next prompt or while pi waits for authorization. */
function noticed(event: Exclude<AuthEvent, { type: 'progress' }>): AskDetail[] {
  switch (event.type) {
    case 'auth_url':
      return [{ type: 'link', action: 'copy', url: event.url, label: '复制 OAuth 链接' }]
    case 'device_code':
      return [
        { type: 'fact', label: '设备码', value: event.userCode },
        { type: 'link', action: 'copy', url: event.verificationUri, label: '复制 OAuth 链接' },
      ]
    case 'info':
      return [
        { type: 'text', text: event.message },
        ...(event.links ?? []).map((l) => ({ type: 'link' as const, url: l.url, label: l.label ?? l.url })),
      ]
  }
}

export class AgentService {
  readonly #o: AgentServiceOptions
  readonly #make: (providers: readonly LoginProvider[], secrets: AgentSecrets) => AgentModels
  /** The login providers the plugins turned on declare, as last read. */
  #providers: readonly LoginProvider[] = []
  /** Each person's agent, by account, made when first needed: one person's logins never log another in. */
  readonly #people = new Map<string, Person>()
  /** Counts the reads of the login providers, so one that ends after a later one is dropped. */
  #reads = 0
  /** The conversations of each open project, by principal and page; a project opened again starts them afresh. */
  readonly #conversations = new WeakMap<Session, Map<string, Conversation>>()
  readonly #turns = new Map<string, Running>()
  readonly #layouts = new Map<string, { account: string; provider: string; stop: AbortController }>()
  /** The turns that ended in each project, newest first. */
  readonly #ended = new WeakMap<Session, Ended[]>()
  readonly #listened = new WeakSet<Session>()
  /** A page keeps its own constraints. Only explicit continuation can pick up another page's saved work. */
  readonly #films = new WeakMap<Session, Map<string, CreationTask | null>>()
  #emitting: Promise<void> = Promise.resolve()
  readonly #host: ToolHost

  constructor(options: AgentServiceOptions) {
    this.#o = options
    this.#make = options.models ?? ((providers, secrets) => createAgentModels({ providers, secrets }))
    this.#host = {
      tools: () =>
        options.registry.list('builtin').map((def) => ({
          name: def.name,
          label: def.title,
          description: def.description,
          parameters: options.registry.schema(def),
        })),
      call: (name, args, turn, signal) => this.#call(name, args, turn.turn, signal),
    }
  }

  /** Reads the login providers the plugins turned on declare, and offers those from now on. */
  read(index: Pick<Contributions, 'list' | 'fileOf'>): void {
    const read = ++this.#reads
    loginProviders(index, this.#o.warn).then(
      (providers) => {
        if (read !== this.#reads) return
        this.#providers = providers
        for (const [account, person] of this.#people) person.models = this.#make(providers, this.#o.secrets(account))
        // Every person's models leave out the same files; the owner's say which.
        for (const { entry, reason } of this.#person(OWNER).models.skipped) this.#o.warn(`left out the agent login ${entry.id}: ${reason}`)
        this.#changed()
      },
      (error: unknown) => this.#o.error(`could not read the agent logins: ${messageOf(error)}`),
    )
  }

  /** `account`'s agent, made on first use over their vault. */
  #person(account: string): Person {
    const known = this.#people.get(account)
    if (known) return known
    const person: Person = { models: this.#make(this.#providers, this.#o.secrets(account)), logins: new Map(), refused: new Set() }
    this.#people.set(account, person)
    return person
  }

  /**
   * Starts a turn of the calling page's conversation on `text` and answers with its id while it runs; a turn of that
   * page already running is steered with `text` instead. Refused while another principal runs a turn under the same
   * client id, whose questions go to that page.
   */
  async prompt(text: string, caller: CallContext = {}): Promise<{ turn: string }> {
    const { questions } = this.#open()
    const begun = await this.#prompt(text, caller, text)
    // They may want by now what they said no to.
    await questions?.heard(askerOf({ ...agentOf(caller.principal), client: caller.client }))
    return begun
  }

  #open(): Session {
    const session = this.#o.open()
    if (!session) throw new KernelError('unavailable', '没有打开的项目')
    return session
  }

  #filmsOf(session: Session): Map<string, CreationTask | null> {
    let tasks = this.#films.get(session)
    if (!tasks) this.#films.set(session, (tasks = new Map()))
    return tasks
  }

  #latest(session: Session, account: string) {
    const tasks = this.#filmsOf(session)
    if (!tasks.has(account)) tasks.set(account, CreationTask.restore(session, account) ?? null)
    return tasks.get(account)
  }

  #request(running: Running, text: string, approval = false): void {
    const { session, account, conversation, client } = running
    // An approval contains provider and tool data. It cannot relax a restriction or add an instruction.
    const request = approval ? '' : text
    const previous = conversation.task ?? (continuing(request) ? this.#latest(session, account) : undefined)
    const { limits } = conversation
    const previousPlace = limits.compute ?? previous?.brief.compute
    const requested = computeOf(request)
    const place =
      requested === 'owned' && (previousPlace === 'local' || previousPlace === 'remote') ? previousPlace : (requested ?? previousPlace)
    const requestedLimit = downloadOf(request)
    const pictures = pictureLimitOf(request)
    if (limits.pictures && /(?:固定种子|种子(?:值)?\s*[:：=为]?\s*\d+|\b(?:fixed seed|seed\s*[:=]?\s*\d+))/i.test(request))
      limits.pictures.fixedSeed = true
    if (limits.pictures && firstBatchOnly(request)) {
      limits.pictures.firstBatchOnly = true
      if (limits.pictures.ordered) limits.pictures.remaining = 0
    }
    if (pictures !== undefined && limits.pictures) {
      // Count orders, not returned previews: a steer can arrive while the first batch is still in the queue.
      const remaining = Math.max(0, pictures - limits.pictures.ordered)
      limits.pictures.remaining = Math.min(remaining, limits.pictures.remaining ?? remaining)
    }
    if (place) limits.compute = place
    if (requestedLimit !== undefined) limits.downloadLimit = requestedLimit
    const brief = briefOf(
      request,
      previous?.brief,
      () => {
        const view = client ? this.#o.views?.of(client) : this.#o.views?.active(account)
        return view?.view.film ?? { cuts: {} }
      },
      session,
    )
    // Checks can concern a single picture or machine. A steer may narrow the turn, never relax a check.
    running.checksOnly ||= approval ? !!previous?.checksOnly : checking(request, !!brief)
    // A constraint-only steer must reach even a pending reservation without restarting a check as production.
    const current = running.task
    if (running.checksOnly) {
      running.pendingWork?.abort(new KernelError('refused', '本轮只做检查，已停止待执行的操作'))
      if (current) current.checksOnly = true
    }
    if (
      current &&
      (requested || requestedLimit !== undefined) &&
      (!brief ||
        (!checking(request) &&
          brief.title === current.brief.title &&
          brief.awaitingEpisode === current.brief.awaitingEpisode &&
          equal(brief.goal, current.brief.goal)))
    ) {
      if (place) current.brief.compute = place
      if (requestedLimit !== undefined) current.brief.downloadLimit = requestedLimit
      current.computeReport = undefined
      if (current.checkpoint) session.activity?.amend(current.checkpoint, { brief: current.brief })
      return
    }
    if (!brief) {
      if (previous && !running.task) this.#filmsOf(session).set(account, null)
      return
    }
    if (place) brief.compute = place
    if (limits.downloadLimit !== undefined) brief.downloadLimit = limits.downloadLimit
    else if (brief.downloadLimit !== undefined) limits.downloadLimit = brief.downloadLimit
    const task = new CreationTask(running.turn, brief, running.checksOnly)
    if (previous?.turn === running.turn) {
      task.reads = previous.reads
      task.checkpoint = previous.checkpoint
      if (task.checkpoint) session.activity?.amend(task.checkpoint, { brief })
    }
    conversation.task = running.task = task
    this.#filmsOf(session).set(account, task)
  }

  async #prompt(text: string, caller: CallContext, title: string, continuedFrom?: string): Promise<{ turn: string }> {
    const session = this.#open()
    const conversation = this.#conversation(session, caller)
    if (conversation.running) return this.#steer(conversation.running, text, continuedFrom !== undefined)
    const account = accountOf(caller.principal)
    const { choice } = await this.#choose(account)
    // Another prompt of the page may have started a turn while the logins were looked at.
    if (conversation.running) return this.#steer(conversation.running, text, continuedFrom !== undefined)
    if ([...this.#turns.values()].some((r) => r.client === caller.client && !isOf(r, caller))) throw new KernelError('conflict', TAKEN)
    const owner = caller.principal?.id
    const running: Running = {
      turn: this.#o.newId(),
      ...agentOf(caller.principal),
      session,
      conversation,
      ...(caller.client === undefined ? {} : { client: caller.client }),
      ...(owner === undefined ? {} : { owner }),
      label: `Agent：${[...title].slice(0, LABEL_LENGTH).join('')}`,
      status: '正在获取项目视图',
      waitingSince: Date.now(),
      checks: new Inspections(),
      checksOnly: false,
      pictures: new PictureReview(),
      scope: { ...scopeOf(caller.principal), ...(caller.remote && { remote: true }) },
      modelCap: this.#o.preferences(account).turnCap,
      stop: new AbortController(),
      started: false,
      steers: [],
      capped: false,
    }
    // Queued work keeps its turn's limits, not the instructions of a later turn on the same page.
    const approval = continuedFrom !== undefined
    const sameRequest = approval || continuesOrder(text)
    const pictures = sameRequest && conversation.limits.pictures
    conversation.limits = { ...conversation.limits, pictures: pictures || { ordered: 0 } }
    if (sameRequest && conversation.comparison) Object.assign(running.pictures, conversation.comparison)
    this.#request(running, text, approval)
    running.status = openingStatus('view', approval ? '' : text, running.checksOnly, !!running.task, conversation.limits.compute)
    conversation.running = running
    this.#turns.set(running.turn, running)
    this.#listen(session)
    const { turn, actor, accountName } = running
    if (continuedFrom !== undefined) session.questions?.continued(conversation.asker, continuedFrom, turn)
    const agent = { turn, actor, account, standing: this.#o.mode(account), ...(accountName === undefined ? {} : { accountName }) }
    this.#o.live?.turnBegan(agent, session, () => this.#stop(running))
    this.#changed()
    void this.#run(running, text, choice, approval)
    return { turn: running.turn }
  }

  /**
   * The person answered `question` of the agent in `session`: the turn that still runs hears it, else a yes starts the
   * conversation's next one. A no starts none, which would cost money to say nothing; the agent hears it when next asked.
   */
  answered(session: Session, { who, lines, turn }: Question): void {
    const conversation = [...(this.#conversations.get(session)?.values() ?? [])].find(({ asker }) => asker === who)
    if (!conversation || !session.questions) return
    const yes = lines.filter(({ answer }) => answer?.yes)
    if (!conversation.running && !yes.length) return
    const tell = async () => {
      const news = await session.questions!.news(who)
      if (news.length && this.#o.open() === session)
        await this.#prompt(
          inNews(news),
          conversation.caller,
          `${yes.length ? '已允许' : '不允许'}：${titleOf(yes.length ? yes : lines)}`,
          turn,
        )
    }
    tell().catch((error: unknown) => this.#o.warn(`could not tell the agent what the person answered: ${messageOf(error)}`))
  }

  /**
   * Stops the turns of the calling page with the questions they put to that page: after 新对话 the turn before it may
   * still be ending while a new one runs.
   */
  abort(caller: CallContext = {}): void {
    for (const running of this.#turns.values()) if (isOf(running, caller)) this.#stop(running)
  }

  /** A page supplies a cancellation id, never a ledger turn id or the credentials to use. */
  async layout(request: LayoutRequest, caller: CallContext = {}) {
    const session = this.#open()
    const { actor, account } = agentOf(caller.principal)
    const key = layoutKey(caller, request.id)
    if (this.#layouts.has(key)) throw new KernelError('conflict', '这次布局规划已在进行中')
    return session.alongside(async (ending) => {
      const stop = new AbortController()
      const signal = AbortSignal.any([ending, stop.signal])
      const check = () => {
        if (signal.aborted || session !== this.#o.open()) throw new KernelError('refused', CANCELLED_LAYOUT)
      }
      this.#layouts.set(key, { account, provider: request.provider, stop })
      try {
        const person = this.#person(account)
        if (person.logins.has(request.provider)) throw new KernelError('conflict', 'Agent 正在登录，请稍后再试')
        const { models } = person
        const { choice, chosen, prefs } = await this.#choose(account)
        check()
        if (choice.provider !== request.provider || (choice.model ?? chosen.latest) !== request.model)
          throw new KernelError('conflict', CHANGED_MODEL)
        const model = await models.resolve(choice.provider, choice.model)
        if (model.id !== request.model) throw new KernelError('conflict', CHANGED_MODEL)
        if (request.asset && !model.input.includes('image'))
          throw new KernelError('refused', '当前 Agent 模型不支持看图，请在「设置 › Agent」换用支持图片的模型，或改用文字规划')
        check()
        const input = await layoutInput(request, session.project, caller.principal)
        check()
        const billing = await models.billing(choice.provider)
        check()
        // Reading a large image can outlive a project, login or settings change. Never redirect the consent to a new model.
        const now = this.#o.preferences(account)
        if (person.models !== models || chosen.billing !== billing || now.provider !== prefs.provider || now.model !== prefs.model)
          throw new KernelError('conflict', CHANGED_MODEL)
        const running = { actor, account, session, turn: this.#o.newId(), modelCap: prefs.turnCap }
        const reply = await BuiltInAgent.once(models, model, { ...input, effort: choice.effort, signal })
        // Even a late or malformed answer can cost money. Record it before deciding whether the page may use it.
        await recordUsage(running, '布局规划', reply.cost, billing).catch(() => {
          throw new KernelError('unavailable', '这次布局规划的费用记录未能保存，请检查项目所在磁盘，不要重复发送')
        })
        check()
        if (reply.stopReason === 'aborted') throw new KernelError('refused', CANCELLED_LAYOUT)
        if (this.#reached(running)) throw new KernelError('refused', '布局规划已达到每轮模型花费上限，请在「设置 › Agent」调整上限')
        if (reply.failure) {
          if (reply.failure === 'key') {
            person.refused.add(chosen.id)
            this.#changed()
          }
          throw new KernelError('refused', failedText(reply, chosen.name, chosen.loggedIn === 'oauth'))
        }
        if (reply.stopReason === 'error') throw new KernelError('unavailable', 'Agent 请求失败，请检查模型设置后重试')
        return parseLayout(reply.text)
      } catch (error) {
        check()
        if (error instanceof KernelError) throw error
        // Provider and parser errors can quote the request, including the picture.
        throw new KernelError('unavailable', '布局规划失败，请检查 Agent 设置后重试')
      } finally {
        this.#layouts.delete(key)
      }
    })
  }

  abortLayout(id: string, caller: CallContext = {}): void {
    this.#layouts.get(layoutKey(caller, id))?.stop.abort()
  }

  #stopLayouts(account: string, provider?: string): void {
    for (const job of this.#layouts.values()) if (job.account === account && (!provider || job.provider === provider)) job.stop.abort()
  }

  /** Stops the turns of `account`'s agent, with the questions they put, as for a person the server's owner disabled. */
  stopAccount(account: string): void {
    this.#stopLayouts(account)
    for (const running of this.#turns.values()) if (running.account === account) this.#stop(running)
  }

  /** Starts the conversation of the calling page over, stopping its turn. */
  reset(caller: CallContext = {}): void {
    this.abort(caller)
    const session = this.#o.open()
    if (!session) return
    this.#conversations.get(session)?.delete(keyOf(caller))
    this.#filmsOf(session).set(accountOf(caller.principal), null)
    this.#changed()
    const asker = askerOf({ ...agentOf(caller.principal), client: caller.client })
    void session.questions?.withdraw(({ who }) => who === asker, 'gone')
    session.questions
      ?.forget(asker)
      .catch((error: unknown) => this.#o.warn(`could not save that a conversation is over: ${messageOf(error)}`))
  }

  /**
   * Logs the caller's account in with provider `id`, asking the calling page what the login needs; refused when the
   * person says no. Resolves to the provider's name.
   */
  async login(id: string, type: 'api_key' | 'oauth', caller: CallContext = {}): Promise<string> {
    const { client } = caller
    // An unaddressed question would send the authorization link to every page of this account.
    if (!client) throw new KernelError('refused', NOT_LOGGED_IN.unavailable)
    const account = accountOf(caller.principal)
    const { models, logins, refused } = this.#person(account)
    const provider = (await models.status()).find((p) => p.id === id)
    if (!provider) throw new KernelError('not-found', `没有登录方式 ${id}`)
    if (logins.has(id)) throw new KernelError('conflict', `正在登录 ${provider.name}`)
    const stop = new AbortController()
    const origin: AskOrigin = { kind: 'login', label: `登录 ${provider.name}`, provider: id }
    let ended: keyof typeof NOT_LOGGED_IN | undefined
    const cancel = (reason: keyof typeof NOT_LOGGED_IN) => {
      ended = reason
      stop.abort()
    }
    let notes: AskDetail[] = []
    let waiting: AbortController | undefined
    const ask = (step: Pick<AskRequest, 'message' | 'fields' | 'accept' | 'decline' | 'timeoutMs'>, signal: AbortSignal) => {
      const details = notes
      notes = []
      // The page that asked, whose token reaches credentials; the client id alone is no credential.
      return this.#o.asks.ask(
        { title: origin.label, origin, scope: 'own', account, client, ...step, ...(details.length ? { details } : {}) },
        signal,
      )
    }
    const interaction: Interaction = {
      signal: stop.signal,
      prompt: async (prompt) => {
        waiting?.abort()
        const answer = await ask(
          { ...question(prompt, provider.name), accept: '继续' },
          prompt.signal ? AbortSignal.any([prompt.signal, stop.signal]) : stop.signal,
        )
        if (answer.action === 'accept') return String(answer.values[FIELD])
        // A question the flow took back itself, as when the browser's callback came first, leaves the login going.
        if (!prompt.signal?.aborted) cancel(answer.action)
        throw new Error(`the login question ended: ${answer.action}`)
      },
      notify: (event) => {
        if (stop.signal.aborted) return
        if (event.type === 'progress') {
          // Progress can name a private callback URL. Only the scoped question carries sign-in details.
          logins.set(id, '正在完成登录')
          this.#changed()
          return
        }
        notes.push(...noticed(event))
        if (event.type === 'info') return
        // pi either asks for a manual code immediately or waits for a callback or device poll without another prompt.
        // Give the prompt first claim on the link, otherwise keep it visible until pi finishes or the page cancels.
        waiting?.abort()
        waiting = new AbortController()
        const { signal } = waiting
        queueMicrotask(() => {
          if (signal.aborted) return
          const expires = event.type === 'device_code' ? event.expiresInSeconds : undefined
          const card = ask(
            {
              message:
                event.type === 'device_code'
                  ? '复制链接，在浏览器中打开并输入设备码。授权后此处会自动关闭。'
                  : '复制链接，在浏览器中打开并授权。授权后此处会自动关闭。',
              accept: '取消登录',
              decline: '取消登录',
              ...(expires === undefined ? {} : { timeoutMs: expires * 1000 }),
            },
            signal,
          )
          void card.then(({ action }) => {
            if (!signal.aborted) cancel(action === 'accept' ? 'decline' : action)
          })
        })
      },
    }
    this.#stopLayouts(account, id)
    logins.set(id, '等待登录')
    this.#changed()
    try {
      await models.login(id, type, interaction)
      stop.signal.throwIfAborted()
      refused.delete(id)
      return provider.name
    } catch (error) {
      if (ended !== undefined) throw new KernelError('refused', NOT_LOGGED_IN[ended])
      // Provider errors can quote the authorization URL or code. Keep them out of RPC logs and error details.
      if (type === 'oauth') throw new KernelError('unavailable', `未能完成 ${provider.name} 的授权，请重试`)
      throw error
    } finally {
      waiting?.abort()
      logins.delete(id)
      this.#changed()
    }
  }

  /** Logs `account` out of provider `id`, and gives its name. */
  async logout(id: string, account: string): Promise<string> {
    const { models, refused } = this.#person(account)
    const provider = (await models.status()).find((p) => p.id === id)
    if (!provider) throw new KernelError('not-found', `没有登录方式 ${id}`)
    this.#stopLayouts(account, id)
    await models.logout(id)
    refused.delete(id)
    this.#changed()
    return provider.name
  }

  /** The agent as `account` has it: their logins, and their turns running and ended in the open project. */
  async state(account: string): Promise<AgentState> {
    return this.#state(account, true)
  }

  async #state(account: string, refresh = false): Promise<AgentState> {
    const { models, logins, refused } = this.#person(account)
    const providers = (await models.status()).map((p) => {
      const login = logins.get(p.id)
      return {
        ...p,
        ...(login === undefined ? {} : { login }),
        ...(p.loggedIn !== null && refused.has(p.id) ? { refused: true } : {}),
      }
    })
    const session = this.#o.open()
    if (!session) return { providers, running: [], receipts: [] }
    const theirs = <T extends { account: string }>(list: T[]) => list.filter((t) => t.account === account)
    const task = this.#latest(session, account)
    const creation = task && (await this.#snapshot(session, account, task, refresh))
    if (session !== this.#o.open()) return { providers, running: [], receipts: [] }
    return {
      providers,
      ...(creation &&
        task === this.#latest(session, account) && {
          creation: { ...creation, spent: session.ledger.turn(creation.turn).total },
        }),
      running: theirs([...this.#turns.values()].filter((r) => r.session === session)).map((r) => this.#turnState(r)),
      receipts: theirs(this.#ended.get(session) ?? []).map(({ account: _account, ...ended }) => {
        const { entries, total } = session.ledger.turn(ended.turn)
        return {
          ...ended,
          counts: { ...ended.counts, generated: session.generated(ended.turn) },
          entries: entries.map(({ kind, title, targets, cost, estimated, billing }) => ({
            kind,
            title,
            ...(targets ? { targets } : {}),
            cost,
            estimated,
            ...(billing ? { billing } : {}),
          })),
          total,
        }
      }),
    }
  }

  async #snapshot(session: Session, account: string, task: CreationTask, refresh = false): Promise<CreationSnapshot> {
    this.#listen(session)
    const film = await task.assess(session, () => this.#o.catalog?.(account), refresh)
    const running = this.#turns.get(task.turn)
    const waiting = session.questions?.waitingForTurn(account, task.turn) ?? false
    const active = session.runs.states().find((r) => r.state !== 'failed' && session.runs.origin(r.node)?.turn === task.turn)
    const status = active
      ? active.state === 'queued'
        ? active.paused
          ? undefined
          : '排队中'
        : '正在生成'
      : (task.jobs.values().next().value ?? running?.status)
    if (active?.state === 'queued' && active.paused) task.interrupted = true
    return task.snapshot(film, status, waiting)
  }

  #turnState(running: Running): AgentTurn {
    const { entries, total } = running.session.ledger.turn(running.turn)
    const { currency } = running.modelCap
    const llm = entries.flatMap((e) => (e.kind === 'llm' ? e.cost : []))
    const { cap } = running.session.questions?.given(askerOf(this.#caller(running, running.stop.signal)), running.turn) ?? {}
    return {
      turn: running.turn,
      ...(running.client === undefined ? {} : { client: running.client }),
      label: running.label,
      status: running.status,
      ...(running.waitingSince === undefined && !running.stop.signal.aborted && running.pictures.progress),
      ...(running.waitingSince !== undefined && { waitingSince: running.waitingSince }),
      ...(running.checks.count && { inspections: running.checks.count }),
      spent: total,
      model: { spent: { amount: amountIn(llm, currency), currency }, cap: running.modelCap },
      ...(cap ? { agreed: cap } : {}),
    }
  }

  /** The provider, model and effort `account` chose, among the providers they logged in to. */
  async #choose(account: string) {
    const prefs = this.#o.preferences(account)
    const status = await this.#person(account).models.status()
    const chosen = status.find((p) => p.loggedIn !== null && (prefs.provider === null || p.id === prefs.provider))
    if (!chosen) throw new KernelError('refused', NO_PROVIDER)
    // A model is one of the provider's; with no provider chosen, it is that provider's newest.
    const model = prefs.provider !== null && prefs.model !== null ? { model: prefs.model } : {}
    return { choice: { provider: chosen.id, ...model, effort: prefs.effort }, chosen, prefs }
  }

  #conversation(session: Session, caller: CallContext): Conversation {
    const byPage = this.#conversations.get(session) ?? new Map<string, Conversation>()
    this.#conversations.set(session, byPage)
    const known = byPage.get(keyOf(caller))
    if (known) return known
    // The agent reads the models through the service, so a turn keeps working while the providers are read again. A
    // page's conversation is its principal's, whose account's logins it runs on.
    const person = () => this.#person(accountOf(caller.principal)).models
    const models: ConstructorParameters<typeof BuiltInAgent>[0]['models'] = {
      resolve: (id, model) => person().resolve(id, model),
      billing: (id) => person().billing(id),
      stream: (model, context, options) => {
        conversation.running?.pictures.request(model.input.includes('image'), context.messages)
        return person().stream(model, context, options)
      },
    }
    const conversation: Conversation = {
      caller,
      limits: {},
      asker: askerOf({ ...agentOf(caller.principal), client: caller.client }),
      agent: new BuiltInAgent({
        models,
        host: this.#host,
        systemPrompt: this.#o.systemPrompt,
        onEvent: (event) => {
          const running = this.#turns.get(event.turn)
          if (!running || running.stop.signal.aborted) return
          if (event.type === 'started') {
            running.started = true
            for (const steer of running.steers.splice(0)) conversation.agent.steer(steer)
          } else if (event.type === 'retrying') {
            delete running.waitingSince
            running.status = '回复中断，正在续接'
          } else if (event.type === 'tool_start') {
            delete running.waitingSince
            running.status =
              running.checks.start(event.tool, event.args, conversation.limits.compute, running.session.bus.rev) ?? event.label
          } else if (event.type === 'tool_end' && running.waitingSince === undefined)
            running.status = running.checks.summary ?? `${event.isError ? '未成功' : '上一步'}：${event.label}`
          else return
          this.#changed()
        },
        onUsage: ({ cost, billing }) => {
          const running = conversation.running
          if (!running) return
          recordUsage(running, '模型对话', cost, billing).catch((error: unknown) =>
            this.#o.error(`could not record a model call of the agent in the ledger: ${messageOf(error)}`),
          )
        },
      }),
    }
    byPage.set(keyOf(caller), conversation)
    return conversation
  }

  #steer(running: Running, text: string, approval: boolean): { turn: string } {
    running.checks.reset()
    if (!approval) this.#request(running, text)
    running.waitingSince = Date.now()
    running.status = openingStatus(
      approval ? 'approval' : 'steer',
      approval ? '' : text,
      running.checksOnly,
      !!running.task,
      running.conversation.limits.compute,
    )
    this.#changed()
    if (running.started) running.conversation.agent.steer(text)
    else running.steers.push(text)
    return { turn: running.turn }
  }

  async #run(running: Running, text: string, choice: Choice, approval: boolean): Promise<void> {
    const { turn, session, conversation } = running
    running.pictures.syncVariant(session)
    const stopWatching = session.watchGenerated(turn, (batch) => running.pictures.added(batch))
    const stopTracking = session.runs.listen((states) => {
      if (!running.stop.signal.aborted && running.pictures.track(session, turn, states)) this.#changed()
    })
    let ended: Pick<Ended, 'outcome' | 'reply' | 'message' | 'detail' | 'failure'>
    const stopped = (reply: string): Pick<Ended, 'outcome' | 'reply' | 'message'> =>
      running.capped ? { outcome: 'capped', reply, message: CAPPED } : { outcome: 'aborted', reply }
    try {
      const viewNote = await this.#viewNote(running)
      if (session !== this.#o.open()) this.#stop(running)
      if (running.stop.signal.aborted) ended = stopped('')
      else {
        if (!running.steers.length) {
          running.status = openingStatus(
            approval ? 'approval' : 'model',
            approval ? '' : text,
            running.checksOnly,
            !!running.task,
            conversation.limits.compute,
          )
          this.#changed()
        }
        const summary = await conversation.agent.prompt(text, {
          turn,
          ...(running.client === undefined ? {} : { client: running.client }),
          ...choice,
          viewNote,
        })
        if (running.stalled) ended = { outcome: 'error', reply: '', message: running.stalled }
        else if (summary.error !== undefined) ended = await this.#failed(running.account, choice.provider, summary)
        else ended = summary.aborted ? stopped(summary.text) : { outcome: 'done', reply: summary.text }
      }
    } catch (error) {
      // Such as the model no longer there: the receipt says so, the log keeps it.
      this.#o.error(`the agent's turn failed: ${messageOf(error)}`)
      const { message, detail } = worded(error)
      ended = { outcome: 'error', reply: '', message, ...(detail && { detail: withoutPaths(detail, []) }) }
    } finally {
      stopTracking()
      stopWatching()
      session.bus.endTurn(turn)
      this.#turns.delete(turn)
      this.#o.live?.turnEnded(turn)
      if (conversation.running === running) {
        const { candidates, pendingVariant } = running.pictures
        conversation.comparison = candidates && { candidates, pendingVariant }
        delete conversation.running
      }
    }
    const { actor, account, label, task } = running
    if (ended.outcome === 'done') ended = await running.pictures.reply(session, turn, ended.reply)
    if (task && ended.outcome !== 'done') {
      task.interrupted = ended.outcome === 'aborted'
      task.failure = ended.message
    }
    const creation = task && !session.closed ? await this.#snapshot(session, account, task, true) : undefined
    if (ended.outcome === 'done' && creation?.checksOnly && creation.state === 'blocked' && creation.reason)
      ended.reply = `${creation.reason}。下一步：${creation.next}`
    session.activity?.add({
      id: randomUUID(),
      at: Date.now(),
      kind: 'end',
      actor,
      account,
      turn,
      task: label.replace(/^Agent：/, ''),
      title: running.checksOnly ? '检查已结束' : '本轮结束',
      ...(creation && task && { creation, brief: task.brief }),
      // Stopped by the person, it was their no to the rest.
      outcome: ended.outcome === 'done' ? 'done' : ended.outcome === 'aborted' ? 'declined' : 'failed',
      ...(ended.outcome === 'aborted' ? { reason: '已停止' } : ended.message === undefined ? {} : { reason: ended.message }),
      ...(ended.detail === undefined ? {} : { detail: ended.detail }),
      ...(ended.reply ? { said: ended.reply.slice(0, MAX_REPLY) } : {}),
    })
    const changes = session.bus.turnChanges(turn)
    const receipt: Ended = {
      turn,
      account: running.account,
      ...(running.client === undefined ? {} : { client: running.client }),
      label: running.label,
      at: Date.now(),
      ...ended,
      // Taken as the turn ends, so undoing the turn afterwards leaves the receipt saying what the turn did.
      counts: nodeCounts(changes, session.bus.document),
    }
    this.#ended.set(session, [receipt, ...(this.#ended.get(session) ?? [])].slice(0, RECEIPTS))
    this.#changed()
  }

  /**
   * How a turn whose model request failed ends: in words for the person, with what the provider said kept for 明细. A
   * login refused marks the provider's row until the person logs in again.
   */
  async #failed(
    account: string,
    id: string,
    summary: TurnSummary,
  ): Promise<Pick<Ended, 'outcome' | 'reply' | 'message' | 'detail' | 'failure'>> {
    const person = this.#person(account)
    const provider = (await person.models.status()).find((p) => p.id === id)
    if (summary.failure === 'key') person.refused.add(id)
    const message = failedText(summary, provider?.name ?? id, provider?.loggedIn === 'oauth')
    return {
      outcome: 'error',
      reply: summary.text,
      message,
      ...(summary.error ? { detail: summary.error } : {}),
      ...(summary.failure ? { failure: summary.failure } : {}),
    }
  }

  /**
   * The canvas as the page sees it, read with `canvas_view` as the turn's own first call, so the handles it names are
   * the agent's and the pictures in it count as seen.
   */
  async #viewNote(running: Running): Promise<string> {
    const { task, session, account } = running
    const caller = this.#caller(running, running.stop.signal)
    const result = await this.#o.dispatcher.call(
      'canvas_view',
      {},
      { ...caller, ...(task && { checkpoint: task.brief }) },
      this.#scope(running),
    )
    if (result.isError) this.#o.warn(`the agent's turn starts without the canvas note: ${result.text}`)
    const notes = result.isError ? [] : [result.text]
    if (task) {
      const { shots, ready, seconds, captions, delivered, reason } = await task.assess(session, () => this.#o.catalog?.(account))
      notes.push(`Film: ${JSON.stringify({ ...task.brief, current: { shots, ready, seconds, captions, delivered, reason } })}`)
    }
    return notes.join('\n')
  }

  /** What `running` may do, by the mode its person has the agent in now, which they may change as it works. */
  #scope({ scope, account, checksOnly }: Running): Scope {
    const mode = modeNow(this.#o.mode(account))
    return { ...scope, tier: checksOnly ? 'read' : scope.tier, ...(mode && { mode }) }
  }

  async #call(name: string, args: unknown, turn: string, signal: AbortSignal): ReturnType<ToolHost['call']> {
    const running = this.#turns.get(turn)
    if (!running) throw new Error(`no turn ${turn} of the agent is running`)
    // The dispatcher acts on the project open now; a turn of one that was closed must not act on the next.
    if (this.#o.open() !== running.session) {
      this.#stop(running)
      return { content: [{ type: 'text', text: 'The project was closed, so the turn stops.' }], isError: true }
    }
    const { task, checks, pictures } = running
    const read = this.#o.registry.get(name)?.effect === 'read'
    if (running.checksOnly) {
      // A write the person never requested is not a failure of the film being inspected.
      if (!read) return { content: [{ type: 'text', text: 'This is a read-only check. Do not start or change anything.' }], isError: true }
      if (name === 'prepare_compute' && args && typeof args === 'object' && !Array.isArray(args)) args = { ...args, waitForHash: false }
    }
    const stalled = checks.before(name, args, running.session.bus.rev)
    if (stalled) {
      // End the search without withdrawing a pending approval or cancelling a submitted job.
      running.stalled = stalled
      running.conversation.agent.abort()
      return { content: [{ type: 'text', text: stalled }], isError: true }
    }
    if (!running.checksOnly && (!read || name === 'prepare_compute')) {
      running.pendingWork = new AbortController()
      signal = AbortSignal.any([signal, running.pendingWork.signal])
    }
    const result = await this.#o.dispatcher.call(name, args, this.#caller(running, signal), this.#scope(running))
    delete running.pendingWork
    if (task && task === running.task && name === 'write_script' && !result.isError && result.createdEpisode)
      task.bindEpisode(running.session, result.createdEpisode)
    if (task && name === 'prepare_compute' && args && typeof args === 'object' && 'capability' in args && args.capability === 'video')
      task.computeReport = result.computeReport
    const images = result.images ?? []
    if (running.waitingSince === undefined && !running.stop.signal.aborted)
      checks.after(name, args, !pictures.vision && images.length ? { ...result, images: undefined } : result, read)
    if (pictures.vision && images.length) pictures.previews(images)
    return {
      content: [
        { type: 'text', text: result.text },
        ...(result.news ? [{ type: 'text' as const, text: result.news }] : []),
        ...(pictures.vision
          ? images.map(({ data, mime }) => ({ type: 'image' as const, data, mimeType: mime }))
          : images.length
            ? [{ type: 'text' as const, text: 'This model cannot see the previews.' }]
            : []),
      ],
      ...(result.isError ? { isError: true } : {}),
    }
  }

  #caller(running: Running, signal: AbortSignal): CallerContext {
    const { limits } = running.conversation
    return {
      actor: running.actor,
      limits,
      comparison: running.pictures,
      ...(running.task && { filmGoal: running.task.brief.goal }),
      reserveDownload: (bytes) => {
        const left = limits.downloadLimit
        if (left === undefined) return
        if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > left)
          throw new KernelError('refused', '下载大小未知或超过这次委托的剩余额度，请先确认下载量')
        limits.downloadLimit = left - bytes
        const { task } = running
        if (task) {
          task.brief.downloadLimit = limits.downloadLimit
          if (task.checkpoint) running.session.activity?.amend(task.checkpoint, { brief: task.brief })
        }
      },
      account: running.account,
      ...(running.accountName === undefined ? {} : { accountName: running.accountName }),
      ...(running.client === undefined ? {} : { client: running.client }),
      turn: running.turn,
      turnLabel: running.label,
      signal,
      progress: (text) => {
        if (running.waitingSince !== undefined || running.stop.signal.aborted) return
        running.status = running.checks.progress(text)
        this.#changed()
      },
    }
  }

  /**
   * Stops `running` with the questions it put to its page: a budget question of the spend gate is not passed the
   * turn's signal, so it is ended here by who asked it.
   */
  #stop(running: Running): void {
    delete running.waitingSince
    running.status = '正在停止'
    running.stop.abort()
    this.#changed()
    running.conversation.agent.abort()
    this.#o.asks.cancel((ask) => TURN_ASKS.has(ask.origin.kind) && ask.client === running.client)
    void running.session.questions?.withdraw(({ turn }, line) => turn === running.turn && !isNo(line), 'stopped')
  }

  /** Has each entry of a running turn weighed against its caps, and the pages told what the turns spent. */
  #listen(session: Session): void {
    if (this.#listened.has(session)) return
    this.#listened.add(session)
    const refresh = () => {
      if (this.#o.open() !== session || session.closed) return
      for (const task of this.#films.get(session)?.values() ?? []) if (task) return this.#changed()
    }
    session.activity?.listen((entry) => {
      if (!entry?.turn || !entry.account) return
      if (entry.kind === 'run' && !entry.outside && entry.targets?.length) this.#turns.get(entry.turn)?.pictures.observe(entry)
      const task = this.#films.get(session)?.get(entry.account)
      if (task?.turn !== entry.turn) return
      task.observe(entry)
      if (entry.kind === 'run') refresh()
    })
    session.bus.subscribe(refresh)
    session.questions?.listen(refresh)
    session.films.watch((job) => {
      if (job.state !== 'running') refresh()
    })
    session.ledger.listen((entry) => {
      if (entry.turn === undefined) return
      const running = this.#turns.get(entry.turn)
      // A turn stopped already, as by 新对话, is not stopped again: its page's questions may be those of the next turn.
      if (running && !running.stop.signal.aborted && this.#reached(running)) {
        running.capped = true
        this.#stop(running)
      }
      if (running || this.#ended.get(session)?.some((e) => e.turn === entry.turn)) this.#changed()
    })
  }

  /**
   * Whether the model calls of `running` reached their cap. What else it spends is asked about before it is spent
   * (`tools/consent.ts`), so it stops no turn.
   */
  #reached(running: ModelTurn): boolean {
    const { actor, account, session } = running
    if ((modeNow(session.modes?.of(agentKey({ actor, account }))) ?? modeNow(this.#o.mode(account))) === 'bypass') return false
    const llm = session.ledger.turn(running.turn).entries.flatMap((e) => (e.kind === 'llm' ? e.cost : []))
    return amountIn(llm, running.modelCap.currency) >= running.modelCap.amount
  }

  /**
   * The state `account`'s pages were last told, for a stream that hears the `agent` channel's news, which is the owner's
   * (`personal.ts`). Asked before their agent was ever made, it is made now and nothing is shown until it is told.
   */
  shown(account: string): AgentState {
    const person = this.#person(account)
    if (person.shown) return person.shown
    this.#changed()
    return { providers: [], running: [], receipts: [] }
  }

  /**
   * Tells the pages the state, in the order the changes came: the owner's as the news, everyone else's kept for their
   * pages to be shown (`shown`).
   */
  #changed(): void {
    this.#emitting = this.#emitting
      .then(async () => {
        for (const [account, person] of this.#people) if (account !== OWNER) person.shown = await this.#state(account)
        this.#o.emit(await this.#state(OWNER))
      })
      .catch((error: unknown) => this.#o.error(`could not tell the pages what the agent does: ${messageOf(error)}`))
  }
}
