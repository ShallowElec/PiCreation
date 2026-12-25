import type { Actor, Effect } from '@picreation/core'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { Principal, Scope as TokenScope } from '../shared/auth'
import { KernelError } from '../shared/rpc'
import type { Dispatcher, Scope } from '../tools/dispatcher'
import { ToolRegistry, type CallerContext, type ToolResult } from '../tools/registry'
import { mcpHandler, mcpRefusal } from './server'
import { agent, modern, NO_SKILLS } from './testing'

interface Called {
  name: string
  args: unknown
  caller: CallerContext
  scope: Scope
}

/** A registry of one tool of each effect, and one only the built-in agent is offered; and a dispatcher that records. */
function setup(answer: (caller: CallerContext) => ToolResult = () => ({ text: 'done' })) {
  const registry = new ToolRegistry()
  const tool = (name: string, effect: Effect, audience?: ('builtin' | 'mcp')[]) =>
    registry.register({
      name,
      title: name,
      description: `A ${effect} tool.`,
      effect,
      input: z.object({ note: z.string().optional() }),
      source: 'builtin',
      does: [],
      ...(audience ? { audience } : {}),
      run: () => Promise.reject(new Error('the fake dispatcher runs no tool')),
    })
  tool('remove', 'destructive')
  tool('look', 'read')
  tool('render', 'run')
  tool('rename', 'edit')
  tool('think', 'read', ['builtin'])
  const called: Called[] = []
  const dispatcher: Pick<Dispatcher, 'call' | 'taskTurn' | 'turnedAway'> = {
    call: (name, args, caller, scope) => {
      called.push({ name, args, caller, scope })
      return Promise.resolve(answer(caller))
    },
    taskTurn: (actor: Actor, handle: string) => {
      if (actor === 'external:a1' && handle === 't1') return 'turn-1'
      throw new KernelError('invalid', `task: ${handle} is not a task handle any tool has given.`)
    },
    turnedAway: () => undefined,
  }
  const spent: Actor[] = []
  const mcp = mcpHandler({
    version: '1.2.3',
    registry,
    dispatcher,
    client: (account) => `${account}-tab`,
    spent: (actor) => {
      spent.push(actor)
      return [{ amount: 1, currency: 'CNY' }]
    },
    assetPath: async () => null,
    activity: () => ({ entries: [], more: false, turns: {}, unsaved: false }),
    skills: NO_SKILLS,
    warn: () => undefined,
  })
  return { mcp, called, spent }
}

/** Sends one request of the 2025-11-25 protocol and gives each message of the event stream it is answered with. */
async function legacy(mcp: ReturnType<typeof setup>['mcp'], principal: Principal, method: string, params: object = {}) {
  const res = await mcp.fetch(
    new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
    principal,
  )
  const text = await res.text()
  return [...text.matchAll(/^data: (.+)$/gm)].map((m) => JSON.parse(m[1]!) as Record<string, unknown>)
}

describe('the MCP server', () => {
  it('answers a 2025-11-25 initialize, naming itself and offering tools and resources', async () => {
    const { mcp } = setup()
    const init = { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } }
    expect(await legacy(mcp, agent(['view']), 'initialize', init)).toEqual([
      expect.objectContaining({
        result: expect.objectContaining({
          protocolVersion: '2025-11-25',
          capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
          serverInfo: { name: 'picreation', version: '1.2.3' },
        }),
      }),
    ])
  })

  it('lists the tools offered over MCP in the registry’s order, with hints matching their effects and a task field', async () => {
    const { mcp } = setup()
    const { body } = await modern(mcp, agent(['view']), 'tools/list')
    const tools = body.result?.['tools'] as { name: string; annotations: object; inputSchema: { properties: object } }[]
    const hints = (read: boolean, destructive: boolean, openWorld: boolean) => ({
      readOnlyHint: read,
      destructiveHint: destructive,
      idempotentHint: false,
      openWorldHint: openWorld,
    })
    expect(tools.map(({ name, annotations }) => [name, annotations])).toEqual([
      ['look', hints(true, false, false)],
      ['remove', hints(false, true, false)],
      ['rename', hints(false, false, false)],
      ['render', hints(false, false, true)],
    ])
    expect(Object.keys(tools[0]!.inputSchema.properties)).toEqual(['note', 'task'])
  })

  it.each<[string, TokenScope[], number, Scope['tier'][]]>([
    ['view', ['view'], 200, ['read']],
    ['view and edit', ['view', 'edit'], 200, ['edit']],
    ['view, edit and run', ['view', 'edit', 'run'], 200, ['run']],
    ['view and run', ['view', 'run'], 200, ['read']],
    ['edit and run', ['edit', 'run'], 403, []],
  ])('holds a token of %s to its tier', async (_, scopes, status, tiers) => {
    const { mcp, called } = setup()
    const answer = await modern(mcp, agent(scopes), 'tools/call', { name: 'rename', arguments: {} })
    expect([answer.status, called.map((c) => c.scope.tier)]).toEqual([status, tiers])
  })

  it('calls a tool as the token’s agent, for the page focused last, in the turn of the task it names', async () => {
    const { mcp, called, spent } = setup()
    const principal = agent(['view', 'edit', 'run'], { allowance: { amount: 5, currency: 'CNY' } })
    const { body } = await modern(mcp, principal, 'tools/call', { name: 'render', arguments: { note: 'a', task: 't1' } })
    expect(body.result).toMatchObject({ content: [{ type: 'text', text: 'done' }] })
    const [{ name, args, caller, scope }] = called as [Called]
    expect({ name, args, actor: caller.actor, client: caller.client, turn: caller.turn }).toEqual({
      name: 'render',
      args: { note: 'a' },
      actor: 'external:a1',
      client: 'owner-tab',
      turn: 'turn-1',
    })
    expect([scope.allowance?.cap, scope.allowance?.used(), spent]).toEqual([
      { amount: 5, currency: 'CNY' },
      [{ amount: 1, currency: 'CNY' }],
      ['external:a1'],
    ])
  })

  it("puts a call of a server's agent down to its person, by their name rather than its token's, for the page they are at", async () => {
    const { mcp, called } = setup()
    const principal: Principal = { ...agent(['view', 'run']), account: 'ann', accountName: 'Ann' }
    await modern(mcp, principal, 'tools/call', { name: 'render', arguments: {} })
    const [{ caller }] = called as [Called]
    expect([caller.account, caller.accountName, caller.client]).toEqual(['ann', 'Ann', 'ann-tab'])
  })

  it('answers a task handle the agent was not given with an error result, calling nothing', async () => {
    const { mcp, called } = setup()
    const { body } = await modern(mcp, agent(['view', 'edit']), 'tools/call', { name: 'rename', arguments: { task: 't9' } })
    expect(body.result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('t9') as string }] })
    expect(called).toEqual([])
  })

  it('gives a tool’s pictures for the model, each project file linked to, and its errors as MCP content', async () => {
    const asset = `${'a'.repeat(64)}.png`
    const { mcp } = setup(() => ({
      text: 'no',
      images: [
        { asset, mime: 'image/webp', data: 'AAAA' },
        { mime: 'image/webp', data: 'BBBB' },
      ],
      isError: true,
    }))
    const { body } = await modern(mcp, agent(['view']), 'tools/call', { name: 'look', arguments: {} })
    const forModel = { audience: ['assistant'] }
    expect(body.result).toMatchObject({
      content: [
        { type: 'text', text: 'no' },
        { type: 'image', mimeType: 'image/webp', data: 'AAAA', annotations: forModel },
        { type: 'resource_link', uri: `picreation://asset/${asset}`, name: asset, mimeType: 'image/png' },
        { type: 'image', mimeType: 'image/webp', data: 'BBBB', annotations: forModel },
      ],
      isError: true,
    })
  })

  it('sends what a tool reports of its progress before its result, to a client that asked for it', async () => {
    const { mcp } = setup((caller) => {
      caller.progress('half way')
      return { text: 'done' }
    })
    const call = { name: 'look', arguments: {}, _meta: { progressToken: 'p' } }
    expect(await legacy(mcp, agent(['view']), 'tools/call', call)).toEqual([
      expect.objectContaining({ method: 'notifications/progress', params: { progressToken: 'p', progress: 1, message: 'half way' } }),
      expect.objectContaining({ result: expect.objectContaining({ content: [{ type: 'text', text: 'done' }] }) }),
    ])
  })
})

describe('who may reach /mcp', () => {
  it.each<[string, string | undefined, string | undefined, string | undefined, boolean]>([
    ['this machine', '127.0.0.1', '127.0.0.1:4000', undefined, true],
    ['this machine over IPv6', '::1', '[::1]:4000', undefined, true],
    ['this machine as an IPv4-mapped address', '::ffff:127.0.0.1', 'localhost:4000', undefined, true],
    ['a page of this kernel', '127.0.0.1', 'localhost:4000', 'http://localhost:4000', true],
    ['another machine', '192.168.1.20', '127.0.0.1:4000', undefined, false],
    ['no peer', undefined, '127.0.0.1:4000', undefined, false],
    ['a site rebound to this machine', '127.0.0.1', 'evil.example:4000', undefined, false],
    ['no Host', '127.0.0.1', undefined, undefined, false],
    ['a site posting from the browser', '127.0.0.1', '127.0.0.1:4000', 'https://evil.example', false],
    ['an opaque origin', '127.0.0.1', '127.0.0.1:4000', 'null', false],
  ])('%s: lets it on %s', (_, peer, host, origin, allowed) => {
    expect(mcpRefusal(peer, host, origin) === null).toBe(allowed)
  })
})
