/**
 * What an MCP client is given to reach the kernel with an agent's token, in the form each client reads: over HTTP to the
 * kernel's `/mcp` on its fixed port, or on a server to a project's `/p/<id>/mcp`, the token as a bearer header. Built by
 * serializing rather than by pasting text into a template, so a Windows path's backslashes and quotes in a name stay valid.
 */
import type { McpLaunch } from '@picreation/kernel/shared/admin'

export type McpClient = 'claude-code' | 'cursor' | 'codex' | 'stdio'

/** The clients that reach an MCP server at an address, which is all a server offers: it starts no program here. */
export type HttpClient = Exclude<McpClient, 'stdio'>

const servers = (server: object) => JSON.stringify({ mcpServers: { picreation: server } }, null, 2)

/** A TOML basic string; JSON's escapes are TOML's for every character a URL or a token holds. */
const toml = (text: string) => JSON.stringify(text)

/** The config for `client` reaching the MCP server at `url` with `token`. */
export function httpConfig(client: HttpClient, url: string, token: string): string {
  const bearer = `Bearer ${token}`
  switch (client) {
    case 'claude-code':
      return `claude mcp add --transport http --scope user picreation ${url} --header ${JSON.stringify(`Authorization: ${bearer}`)}`
    case 'cursor':
      return servers({ url, headers: { Authorization: bearer } })
    case 'codex':
      return `[mcp_servers.picreation]\nurl = ${toml(url)}\nhttp_headers = { "Authorization" = ${toml(bearer)} }\n`
  }
}

/** The config for `client` with `token`; `stdio` runs the kernel's proxy, which finds the kernel in its data folder. */
export function mcpConfig(client: McpClient, { url, command, args, dataDir }: McpLaunch, token: string): string {
  if (client !== 'stdio') return httpConfig(client, url, token)
  return servers({ command, args: [...args, 'mcp', '--data', dataDir], env: { PICREATION_MCP_TOKEN: token } })
}
