/**
 * What an MCP client is given to reach the kernel with an agent's token, in the form each client reads: over HTTP to the
 * kernel's `/mcp` on its fixed port, the token as a bearer header. Built by serializing rather than by pasting text into
 * a template, so a Windows path's backslashes and quotes in a name stay valid.
 */
import type { McpLaunch } from '@picreation/kernel/shared/admin'

export type McpClient = 'claude-code' | 'cursor' | 'codex' | 'stdio'

const servers = (server: object) => JSON.stringify({ mcpServers: { picreation: server } }, null, 2)

/** A TOML basic string; JSON's escapes are TOML's for every character a URL or a token holds. */
const toml = (text: string) => JSON.stringify(text)

/** The config for `client` with `token`; `stdio` runs the kernel's proxy, which finds the kernel in its data folder. */
export function mcpConfig(client: McpClient, { url, command, args, dataDir }: McpLaunch, token: string): string {
  const bearer = `Bearer ${token}`
  switch (client) {
    case 'claude-code':
      return `claude mcp add --transport http --scope user picreation ${url} --header ${JSON.stringify(`Authorization: ${bearer}`)}`
    case 'cursor':
      return servers({ url, headers: { Authorization: bearer } })
    case 'codex':
      return `[mcp_servers.picreation]\nurl = ${toml(url)}\nhttp_headers = { "Authorization" = ${toml(bearer)} }\n`
    case 'stdio':
      return servers({ command, args: [...args, 'mcp', '--data', dataDir], env: { PICREATION_MCP_TOKEN: token } })
  }
}
