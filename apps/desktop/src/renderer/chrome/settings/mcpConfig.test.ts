import { describe, expect, it } from 'vitest'
import { httpConfig, mcpConfig, projectServer, type HttpClient, type McpClient } from './mcpConfig'

const TOKEN = 'pc_abc_def'
const URL = 'http://127.0.0.1:47620/mcp'
const PROJECT = 'https://gpu.example.com:47610/p/0123456789abcdef/mcp'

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

  const POSTER = 'picreation-poster-012345'

  it.each<[HttpClient, (config: string) => unknown, unknown]>([
    [
      'claude-code',
      (config) => config,
      `claude mcp add --transport http --scope user ${POSTER} ${PROJECT} --header "Authorization: Bearer ${TOKEN}"`,
    ],
    [
      'cursor',
      (config) => JSON.parse(config) as unknown,
      { mcpServers: { [POSTER]: { url: PROJECT, headers: { Authorization: `Bearer ${TOKEN}` } } } },
    ],
    ['codex', (config) => config, `[mcp_servers.${POSTER}]\nurl = "${PROJECT}"\nhttp_headers = { "Authorization" = "Bearer ${TOKEN}" }\n`],
  ])('reach a server project’s /mcp at its address, port and path as given, under its own name, for %s', (client, read, expected) => {
    const name = projectServer({ id: '0123456789abcdef', name: 'Poster 海报' })
    expect(read(httpConfig(client, { name, url: PROJECT }, TOKEN))).toEqual(expected)
  })

  it.each<[HttpClient, (config: string) => string | undefined]>([
    ['claude-code', (config) => config.split(' ')[7]],
    ['cursor', (config) => Object.keys((JSON.parse(config) as { mcpServers: object }).mcpServers)[0]],
    ['codex', (config) => /^\[mcp_servers\.(.+)\]$/m.exec(config)?.[1]],
  ])('keep two server projects, even of one name, under two names a client takes bare, for %s', (client, nameIn) => {
    const names = ['0123456789abcdef', 'fedcba9876543210'].map((id) =>
      nameIn(httpConfig(client, { name: projectServer({ id, name: '未命名项目' }), url: PROJECT }, TOKEN)),
    )
    expect(new Set(names).size).toBe(2)
    for (const name of names) expect(name).toMatch(/^[a-z0-9-]{1,30}$/)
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
