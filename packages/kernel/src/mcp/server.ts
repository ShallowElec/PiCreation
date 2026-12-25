/**
 * The kernel's MCP server: the registry's tools for the `mcp` audience, called through the dispatcher as the agent
 * whose token the request carries, the open project's files as resources (`resources.ts`) and the app's skills
 * (`skills.ts`). The SDK speaks both protocol eras, 2026-07-28 and the stateless 2025-11-25 one, so
 * each request is answered by a server made for it and nothing is kept between requests but the dispatcher's handles
 * and tasks, and the calls waiting on the person's answer in the agent's client (`elicit.ts`). Who may reach it is
 * decided before: `mcpRefusal` here, the token in `http.ts`.
 */
import type { Actor } from '@picreation/core'
import type { Cost } from '@picreation/plugin-api'
import {
  CLIENT_CAPABILITIES_META_KEY,
  createMcpHandler,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  McpServer,
  validateHostHeader,
  validateOriginHeader,
  type CallToolResult,
  type ClientCapabilities,
  type InputRequiredResult,
  type Tool,
} from '@modelcontextprotocol/server'
import { isLoopback } from '../admin'
import { accountOf, namedAccount } from '../auth'
import type { ActivityPage } from '../shared/activity'
import { modeNow } from '../shared/agentMode'
import type { Principal } from '../shared/auth'
import { KernelError } from '../shared/rpc'
import { tierOf, type Dispatcher, type Scope, type Tier } from '../tools/dispatcher'
import type { JsonSchema, ToolDef, ToolRegistry, ToolResult } from '../tools/registry'
import { HeldCalls, takesForms } from './elicit'
import { assetType, assetUri, serveActivity, serveAssets } from './resources'
import type { Skills } from './skills'

export interface McpOptions {
  /** The app's version, which the server names itself with. */
  version: string
  registry: Pick<ToolRegistry, 'get' | 'list' | 'schema'>
  dispatcher: Pick<Dispatcher, 'call' | 'taskTurn' | 'turnedAway'>
  /** The page the calls of `account`'s agent are for, which questions go to: the one they focused last, if any is open. */
  client(account: string): string | undefined
  /** What `actor` has spent in the open project, its runs under way included, which its allowance is weighed against. */
  spent(actor: Actor): Cost[]
  /** The file to hand on for one of the open project's assets, which `picreation://asset/<id>` reads; null for anything else. */
  assetPath(id: string): Promise<string | null>
  /** The newest `limit` entries of the open project's activity, as `account` may see them. */
  activity(account: string, limit: number): ActivityPage
  /** The skills agents are offered, `skill://picreation/…` among them. */
  skills: Skills
  /** Hears a request the SDK refused or an error it met outside a call, for the log. */
  warn(message: string): void
}

export interface Mcp {
  /** Answers one request of the agent `principal`, whose token the caller has checked. */
  fetch(request: Request, principal: Principal): Promise<Response>
  /** Ends the calls of the agent `principal` that wait on its client, as its token was revoked. */
  revoke(principal: string): void
  /** Ends the exchanges under way. */
  close(): Promise<void>
}

/**
 * Why a request to `/mcp` from `peer` with these `Host` and `Origin` headers is turned away, before its token is
 * read; null lets it on. Only this machine may call, a page of any site in its browser included: the Host check stops
 * a site that rebinds its name to 127.0.0.1, and the Origin check one that posts from the person's browser. The Host's
 * port is not checked, so a tunnel that forwards another port to the kernel's still works.
 */
export function mcpRefusal(peer: string | undefined, host: string | undefined, origin: string | undefined): string | null {
  if (!isLoopback(peer)) return 'MCP 只接受本机的请求'
  if (!validateHostHeader(host, localhostAllowedHostnames()).ok) return 'MCP 请求的 Host 必须是本机地址'
  if (!validateOriginHeader(origin, localhostAllowedOrigins()).ok) return 'MCP 不接受来自网页的请求'
  return null
}

/** What every tool is offered beside its own input, unless it has a field of that name. */
const TASK = 'task'
const TASK_FIELD = {
  type: 'string',
  description: 'The handle start_task gave, such as t1: what this call changes undoes with the rest of that task.',
}

function listed(def: ToolDef, schema: JsonSchema): Tool {
  const inputSchema = schema.properties?.[TASK] ? schema : { ...schema, properties: { ...schema.properties, [TASK]: TASK_FIELD } }
  return {
    name: def.name,
    title: def.title,
    description: def.description,
    inputSchema: inputSchema as Tool['inputSchema'],
    // Each hint is given either way: left out, MCP takes a tool as destructive and open to the world.
    annotations: {
      readOnlyHint: def.effect === 'read',
      destructiveHint: def.effect === 'destructive',
      idempotentHint: false,
      openWorldHint: def.effect === 'run',
    },
  }
}

/**
 * A tool's result as MCP content: its text, then each picture as the small copy the model looks at, followed by a link
 * to the full file when it is a project file, which the agent reads with `resources/read` only when it needs it.
 */
const content = (result: ToolResult): CallToolResult['content'] => [
  { type: 'text', text: result.text },
  ...(result.images ?? []).flatMap(({ asset, mime, data }) => [
    // For the model: a client that shows results to the person in its chat has the link for that.
    { type: 'image' as const, data, mimeType: mime, annotations: { audience: ['assistant' as const] } },
    ...(asset === undefined ? [] : [{ type: 'resource_link' as const, uri: assetUri(asset), name: asset, mimeType: assetType(asset) }]),
  ]),
]

const NO_VIEW = '这个 Agent 令牌不能查看项目'

/** What a call sent again with state no call is held for is told: whatever it waited on is over. */
const GONE = 'The question this call waited on is over and its result is gone. Call the tool again if it is still needed.'

export function mcpHandler(options: McpOptions): Mcp {
  const { registry, dispatcher } = options
  const held = new HeldCalls()

  async function serverFor(principal: Principal, tier: Tier): Promise<McpServer> {
    const actor: Actor = `external:${principal.id}`
    const cap = principal.limits?.allowance
    const scope: Scope = {
      audience: 'mcp',
      tier,
      admin: principal.scopes.includes('admin'),
      ...(cap ? { allowance: { cap, used: () => options.spent(actor) } } : {}),
    }
    // A server answers one request and is gone, so it never tells a client that a list changed: the client lists again.
    const mcp = new McpServer(
      { name: 'picreation', version: options.version },
      { capabilities: { tools: { listChanged: false }, resources: { listChanged: false } } },
    )
    // The tools by hand, as the registry has them in JSON Schema already and the dispatcher checks their input.
    const { server } = mcp
    server.setRequestHandler('tools/list', () => ({
      tools: registry.list('mcp').map((def) => listed(def, registry.schema(def))),
    }))
    server.setRequestHandler('tools/call', async ({ params }, ctx): Promise<CallToolResult | InputRequiredResult> => {
      const progressToken = ctx.mcpReq._meta?.progressToken
      let step = 0
      const report = (message: string) => {
        if (progressToken === undefined) return
        ctx.mcpReq
          .notify({ method: 'notifications/progress', params: { progressToken, progress: ++step, message } })
          .catch((error: unknown) => options.warn(`MCP: could not send the progress of ${params.name}: ${String(error)}`))
      }
      const state = ctx.mcpReq.requestState()
      if (state !== undefined) {
        // The call sent again with the person's answer: it is still running, held since it asked.
        const exchange = { signal: ctx.mcpReq.signal, report }
        const resumed =
          typeof state === 'string' ? held.resume(principal.id, params.name, state, ctx.mcpReq.inputResponses, exchange) : null
        return resumed ?? { content: [{ type: 'text', text: GONE }], isError: true }
      }
      const def = registry.get(params.name)
      const given = params.arguments ?? {}
      const own = def !== undefined && registry.schema(def).properties?.[TASK] !== undefined
      const { [TASK]: task, ...rest } = given
      const caller = {
        actor,
        name: principal.name,
        account: accountOf(principal),
        ...(principal.stoppedAt === undefined ? {} : { stoppedAt: principal.stoppedAt }),
        ...(principal.account === undefined ? {} : { accountName: namedAccount(principal).name }),
        signal: ctx.mcpReq.signal,
        progress: report,
      }
      let turn: string | undefined
      if (!own && task !== undefined) {
        try {
          turn = dispatcher.taskTurn(actor, String(task))
        } catch (error) {
          // Said to the model as a tool's own refusal is, so it starts a task or looks again.
          if (!(error instanceof KernelError)) throw error
          dispatcher.turnedAway(params.name, rest, caller, error)
          return { content: [{ type: 'text', text: error.message }], isError: true }
        }
      }
      const client = options.client(accountOf(principal))
      const capabilities = (ctx.mcpReq.envelope as Record<string, unknown> | undefined)?.[CLIENT_CAPABILITIES_META_KEY]
      const elicit = principal.limits?.elicit === true && takesForms(capabilities as ClientCapabilities | undefined)
      return held.start(principal, params.name, elicit, { signal: ctx.mcpReq.signal, report }, async (kept) => {
        // What it spends weighs on the budget of the person whose token it holds.
        const context = {
          ...caller,
          ...(client === undefined ? {} : { client }),
          ...(turn === undefined ? {} : { turn }),
          ...kept,
        }
        const mode = modeNow(principal.mode)
        const result = await dispatcher.call(params.name, own ? given : rest, context, { ...scope, ...(mode && { mode }) })
        return { content: content(result), ...(result.isError ? { isError: true } : {}) }
      })
    })
    serveAssets(mcp, options.assetPath)
    serveActivity(mcp, (limit) => options.activity(accountOf(principal), limit))
    await options.skills.attach(mcp)
    return mcp
  }

  const handler = createMcpHandler(
    ({ authInfo }) => {
      const principal = authInfo?.extra?.['principal'] as Principal | undefined
      const tier = principal && tierOf(principal.scopes)
      if (!principal || !tier) throw new Error('an MCP request reached the server without its agent')
      return serverFor(principal, tier)
    },
    { onerror: (error) => options.warn(`MCP: ${error.message}`) },
  )
  return {
    fetch(request, principal) {
      if (!tierOf(principal.scopes)) return Promise.resolve(Response.json({ error: NO_VIEW, code: 'forbidden' }, { status: 403 }))
      // The token itself stays here: the SDK is handed who holds it.
      return handler.fetch(request, { authInfo: { token: '', clientId: principal.id, scopes: principal.scopes, extra: { principal } } })
    },
    revoke: (id) => held.end(id),
    close: () => handler.close(),
  }
}
