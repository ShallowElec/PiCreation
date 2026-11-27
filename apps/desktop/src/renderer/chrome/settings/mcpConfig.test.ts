import { describe, expect, it } from 'vitest'
import { httpConfig, stdioConfig } from './mcpConfig'

const TOKEN = 'pc_abc_def'

const LAUNCHES = [
  ['Linux', { node: '/usr/bin/node', cli: '/opt/PiCreation/resources/kernel/dist/cli.js', dataDir: '/home/a/.config/PiCreation' }],
  [
    'macOS, with spaces',
    {
      node: '/Applications/PiCreation.app/Contents/Resources/node/bin/node',
      cli: '/Applications/PiCreation.app/Contents/Resources/kernel/dist/cli.js',
      dataDir: '/Users/a b/Library/Application Support/PiCreation',
    },
  ],
  [
    'Windows, with backslashes and quotes',
    {
      node: 'C:\\Program Files\\PiCreation\\resources\\node\\node.exe',
      cli: 'C:\\Program Files\\PiCreation\\resources\\kernel\\dist\\cli.js',
      dataDir: 'C:\\Users\\"a"\\AppData\\Roaming\\PiCreation',
    },
  ],
] as const

const server = (json: string) => (JSON.parse(json) as { mcpServers: { picreation: unknown } }).mcpServers.picreation

describe('the MCP client configs', () => {
  it.each(LAUNCHES)('run the stdio proxy from the paths as given on %s', (_, paths) => {
    const launch = { url: 'http://127.0.0.1:47600/mcp', ...paths }
    expect(server(stdioConfig(launch, TOKEN))).toEqual({
      command: paths.node,
      args: [paths.cli, 'mcp', '--data', paths.dataDir],
      env: { PICREATION_MCP_TOKEN: TOKEN },
    })
  })

  it('reach the kernel’s /mcp over HTTP with the token as a bearer', () => {
    const launch = { url: 'https://127.0.0.1:47600/mcp', node: '/n', cli: '/c', dataDir: '/d' }
    expect(server(httpConfig(launch, TOKEN))).toEqual({
      type: 'http',
      url: 'https://127.0.0.1:47600/mcp',
      headers: { Authorization: `Bearer ${TOKEN}` },
    })
  })
})
