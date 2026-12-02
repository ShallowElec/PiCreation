import { describe, expect, it } from 'vitest'
import { mcpConfig, type McpClient } from './mcpConfig'

const TOKEN = 'pc_abc_def'
const URL = 'http://127.0.0.1:47620/mcp'

const LAUNCHES = [
  ['Linux', { command: '/usr/bin/node', args: ['/opt/PiCreation/resources/kernel/dist/cli.js'], dataDir: '/home/a/.config/PiCreation' }],
  ['an AppImage', { command: '/home/a/Apps/PiCreation.AppImage', args: [], dataDir: '/home/a/.config/PiCreation' }],
  [
    'macOS, with spaces',
    {
      command: '/Applications/PiCreation.app/Contents/Resources/node/bin/node',
      args: ['/Applications/PiCreation.app/Contents/Resources/kernel/dist/cli.js'],
      dataDir: '/Users/a b/Library/Application Support/PiCreation',
    },
  ],
  [
    'Windows, with backslashes and quotes',
    {
      command: 'C:\\Program Files\\PiCreation\\resources\\node\\node.exe',
      args: ['C:\\Program Files\\PiCreation\\resources\\kernel\\dist\\cli.js'],
      dataDir: 'C:\\Users\\"a"\\AppData\\Roaming\\PiCreation',
    },
  ],
] as const

const server = (json: string) => (JSON.parse(json) as { mcpServers: { picreation: unknown } }).mcpServers.picreation

describe('the MCP client configs', () => {
  it.each<[McpClient, (config: string) => unknown, unknown]>([
    [
      'claude-code',
      (config) => config,
      `claude mcp add --transport http --scope user picreation ${URL} --header "Authorization: Bearer ${TOKEN}"`,
    ],
    ['cursor', server, { url: URL, headers: { Authorization: `Bearer ${TOKEN}` } }],
    ['codex', (config) => config, `[mcp_servers.picreation]\nurl = "${URL}"\nhttp_headers = { "Authorization" = "Bearer ${TOKEN}" }\n`],
  ])('reach the kernel’s /mcp over HTTP with the token as a bearer, for %s', (client, read, expected) => {
    const launch = { url: URL, ...LAUNCHES[0][1], args: [...LAUNCHES[0][1].args] }
    expect(read(mcpConfig(client, launch, TOKEN))).toEqual(expected)
  })

  it.each(LAUNCHES)('run the stdio proxy from the paths as given on %s', (_, paths) => {
    const launch = { url: URL, ...paths, args: [...paths.args] }
    expect(server(mcpConfig('stdio', launch, TOKEN))).toEqual({
      command: paths.command,
      args: [...paths.args, 'mcp', '--data', paths.dataDir],
      env: { PICREATION_MCP_TOKEN: TOKEN },
    })
  })
})
