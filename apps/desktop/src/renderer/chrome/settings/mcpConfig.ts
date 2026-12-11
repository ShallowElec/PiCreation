/**
 * What an MCP client is given to reach the kernel with an agent's token, in the form each client reads: over HTTP to the
 * kernel's `/mcp` on its fixed port, or on a server to a project's `/p/<id>/mcp`, the token as a bearer header. Built by
 * serializing rather than by pasting text into a template, so a Windows path's backslashes and quotes in a name stay valid.
 */
import type { McpLaunch } from '@picreation/kernel/shared/admin'

export type McpClient = 'claude-code' | 'cursor' | 'codex' | 'stdio'

/** The clients that reach an MCP server at an address, which is all a server offers: it starts no program here. */
export type HttpClient = Exclude<McpClient, 'stdio'>

/** The name a client keeps the MCP server under: the kernel on this machine, which serves one project at a time. */
const LOCAL = 'picreation'

/**
 * The name a client keeps a server project's MCP server under, one each, as a client holds one server per name: one
 * name for all would make `claude mcp add` refuse the second project, Cursor overwrite the first and Codex repeat its
 * table. Its id keeps it apart from a project of the same name; the name's letters and digits, when it has any, say
 * which it is in the client's list. Only letters, digits and hyphens, the characters every client takes bare, and
 * short, as clients put it before each tool's name, which models take only up to 64 characters.
 */
export function projectServer({ id, name }: { id: string; name: string }): string {
  const words = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 12)
    .replace(/^-+|-+$/g, '')
  return [LOCAL, words, id.slice(0, 6)].filter(Boolean).join('-')
}

const servers = (name: string, server: object) => JSON.stringify({ mcpServers: { [name]: server } }, null, 2)

/** A TOML basic string; JSON's escapes are TOML's for every character a URL or a token holds. */
const toml = (text: string) => JSON.stringify(text)

/** The config for `client` reaching the MCP server at `url` with `token`, kept under `name`. */
export function httpConfig(client: HttpClient, { name, url }: { name: string; url: string }, token: string): string {
  const bearer = `Bearer ${token}`
  switch (client) {
    case 'claude-code':
      return `claude mcp add --transport http --scope user ${name} ${url} --header ${JSON.stringify(`Authorization: ${bearer}`)}`
    case 'cursor':
      return servers(name, { url, headers: { Authorization: bearer } })
    case 'codex':
      return `[mcp_servers.${name}]\nurl = ${toml(url)}\nhttp_headers = { "Authorization" = ${toml(bearer)} }\n`
  }
}

/** The config for `client` with `token`; `stdio` runs the kernel's proxy, which finds the kernel in its data folder. */
export function mcpConfig(client: McpClient, { url, command, args, dataDir }: McpLaunch, token: string): string {
  if (client !== 'stdio') return httpConfig(client, { name: LOCAL, url }, token)
  return servers(LOCAL, { command, args: [...args, 'mcp', '--data', dataDir], env: { PICREATION_MCP_TOKEN: token } })
}
