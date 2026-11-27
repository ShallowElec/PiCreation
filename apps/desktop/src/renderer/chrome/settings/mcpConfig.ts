/**
 * What an MCP client is given to reach the kernel with an agent's token: JSON in the `mcpServers` shape that Claude
 * Code, Claude Desktop and Cursor read, built by serializing rather than by pasting text into a template, so a Windows
 * path's backslashes and quotes in a name stay valid JSON.
 */
import type { McpLaunch } from '@picreation/kernel/shared/admin'

const config = (server: object) => JSON.stringify({ mcpServers: { picreation: server } }, null, 2)

/** Over HTTP to the kernel's `/mcp`, with the token in the header. */
export const httpConfig = ({ url }: McpLaunch, token: string): string =>
  config({ type: 'http', url, headers: { Authorization: `Bearer ${token}` } })

/** Over stdio: the client starts the kernel's proxy, which finds the running kernel in its data folder after a restart too. */
export const stdioConfig = ({ node, cli, dataDir }: McpLaunch, token: string): string =>
  config({ command: node, args: [cli, 'mcp', '--data', dataDir], env: { PICREATION_MCP_TOKEN: token } })
