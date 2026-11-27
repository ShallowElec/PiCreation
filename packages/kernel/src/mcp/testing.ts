/** For the MCP server's tests: a server, an agent's principal, and one request to the server as a client sends it. */
import type { Principal, Scope } from '../shared/auth'
import { ToolRegistry } from '../tools/registry'
import { mcpHandler, type Mcp, type McpOptions } from './server'
import type { Skills } from './skills'

export const agent = (scopes: Scope[], limits?: Principal['limits']): Principal => ({
  id: 'a1',
  name: '外部 Agent',
  kind: 'agent',
  scopes,
  ...(limits ? { limits } : {}),
  createdAt: 0,
  expiresAt: null,
})

/** A server that offers no skills. */
export const NO_SKILLS: Skills = { attach: () => Promise.resolve(), file: () => Promise.resolve(null) }

/** A server with `options`, and else no tools, no page, no project open and no skills. */
export const testServer = (options: Partial<McpOptions>): Mcp =>
  mcpHandler({
    version: '1.2.3',
    registry: new ToolRegistry(),
    dispatcher: { call: () => Promise.reject(new Error('no tool is called')), taskTurn: () => 'turn' },
    client: () => undefined,
    spent: () => [],
    assetPath: () => null,
    skills: NO_SKILLS,
    warn: () => undefined,
    ...options,
  })

const envelope = (capabilities: object) => ({
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': capabilities,
})

/**
 * Sends one request of the 2026-07-28 protocol as `principal`, from a client that declares `capabilities`, and reads its
 * JSON answer.
 */
export async function modern(
  mcp: Mcp,
  principal: Principal,
  method: string,
  params: Record<string, unknown> = {},
  capabilities: object = {},
) {
  // The header the protocol has a request repeat the tool or resource it names in.
  const named = params['name'] ?? params['uri']
  const res = await mcp.fetch(
    new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': method,
        ...(named === undefined ? {} : { 'mcp-name': String(named) }),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: envelope(capabilities) } }),
    }),
    principal,
  )
  return { status: res.status, body: (await res.json()) as { result?: Record<string, unknown>; error?: { message: string } } }
}
