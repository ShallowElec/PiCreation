import { expect, it } from 'vitest'
import type { AgentClient, AgentConflict } from '../shared/shell'
import { claudeConfig, codexConfig, Conflict, withoutAgent } from './agentConfig'

const url = 'http://localhost:47621/mcp'
const connection = { url, token: 'pc_test_install' }
const local = `"picreation":{"url":"${url}"}`
const other = '"other": {"args":["}","\\"",","],"id":9223372036854775807}'

it.each<[AgentClient, string]>([
  ['codex', '\uFEFF# mine\r\n[mcp_servers.other]\r\nid = 9223372036854775807\r\n'],
  ['claude-code', `\uFEFF{\r\n\t"mcpServers": {\r\n\t\t${other}\r\n\t}\r\n}  `],
])('removes a connection installed in %s without rewriting its neighbours, and only once', (client, before) => {
  const install = client === 'codex' ? codexConfig : claudeConfig
  const installed = install('config', before, connection)
  const { text, removed } = withoutAgent(client, 'config', installed.text)
  expect(removed).toBe(true)
  expect(text.slice(0, before.length)).toBe(before)
  expect(text.slice(before.length).trim()).toBe('')
  expect(withoutAgent(client, 'config', text)).toEqual({ text, removed: false })
})

it.each([
  [`${local}, ${other}`, ` ${other}`],
  [`${other} , ${local}, "last":1`, `${other} , "last":1`],
  [`${other} , ${local}`, `${other} `],
  [local.replace('picreation', 'picre\\u0061tion'), ''],
])('removes only the Claude Code server at the top level (case %#)', (before, after) => {
  const config = (entries: string) => `\uFEFF{"projects":{"x":{"mcpServers":{${local}}}},"mcpServers":{${entries}}}\r\n `
  expect(withoutAgent('claude-code', 'config', config(before))).toEqual({ text: config(after), removed: true })
})

it.each([
  [`[ mcp_servers . 'picreation' ]\nurl = '${url}'\nhttp_headers = { Authorization = 'Bearer test' }`, ''],
  [`[mcp_servers]\npicreation.url = '${url}'\nother.url = '${url}'`, `[mcp_servers]\nother.url = '${url}'`],
  [`mcp_servers.picreation = { url = '${url}', enabled = false } # mine\n`, ' # mine\n'],
  [`mcp_servers = { private = {}, picreation = { url = '${url}' } }`, 'mcp_servers = { private = {} }'],
  [`[mcp_servers]\n"picre\\u0061tion" = { url = '${url}' }\n`, '[mcp_servers]\n'],
])('removes an older Codex entry without removing its parent table (case %#)', (before, after) => {
  expect(withoutAgent('codex', 'config', before)).toEqual({ text: after, removed: true })
})

const old = 'http://127.0.0.1:47620/mcp'
const inline = `picreation = { url = "${old}", http_headers = { Authorization = "Bearer old" } }`
const neighbour = `other = { args = ["},#", "picreation"], nested = [{ id = 9223372036854775807 }] }`
const last = `'picreation.url' = { command = 'mine' }`
it.each([
  [` ${inline} `, ' '],
  [` ${inline}, ${neighbour} `, ` ${neighbour} `],
  [` ${neighbour}, ${inline}, ${last} `, ` ${neighbour}, ${last} `],
  [` ${neighbour}, ${inline} `, ` ${neighbour} `],
  [` ${neighbour}, ${inline}, `, ` ${neighbour}, `],
  [
    ` picreation.url = '${old}', ${neighbour}, picreation.enabled = false, picreation.http_headers.Authorization = 'Bearer old' `,
    ` ${neighbour} `,
  ],
  [
    ` # start\r\n ${neighbour}, # before\r\n "picreation" = { # note\r\n url = '${old}',\r\n http_headers = { Authorization = 'Bearer old' }\r\n }, # after\r\n ${last}\r\n`,
    ` # start\r\n ${neighbour}, # before\r\n # note\r\n # after\r\n ${last}\r\n`,
  ],
])('removes a renewed Codex connection from an inline table and keeps its neighbours (case %#)', (before, after) => {
  const config = (entries: string) => `\uFEFF# mine\r\n"mcp_servers" = {${entries}} # end\r\n[profile.mcp_servers.picreation]\r\nn = 1`
  const renewed = codexConfig('config', config(before), connection)
  expect(withoutAgent('codex', 'config', renewed.text)).toEqual({ text: config(after), removed: true })
})

it('keeps Codex comments, lookalikes in strings and other tables between parts of the connection', () => {
  const before = `\uFEFFmessage = """\r\n[mcp_servers.picreation]\r\n# text\r\n"""\r\n# title\r\n`
  const between = `[profiles.dev.mcp_servers.picreation]\r\nurl = '${url}'\r\n[mcp_servers.picreation-2]\r\nport = 7\r\n`
  const after = "[notes]\r\ntext = '''\r\n[mcp_servers.picreation.http_headers]\r\n'''  "
  const entry = `[mcp_servers.picreation] # note\r\nurl = '${url}'\r\ntools = [\r\n # keep\r\n 'one', 'two'\r\n]\r\n`
  const headers = `[mcp_servers.picreation.http_headers]\r\nAuthorization = 'Bearer test'\r\n`
  expect(withoutAgent('codex', 'config', before + entry + between + headers + after)).toEqual({
    text: `${before} # note\r\n # keep\r\n${between}${after}`,
    removed: true,
  })
})

it.each<[AgentClient, string]>([
  ['codex', ''],
  ['claude-code', '\uFEFF\r\n'],
  ['codex', `["mcp_servers.picreation"]\nurl = '${url}'`],
  ['claude-code', `{"projects":[{"mcpServers":{${local}}}]}`],
])('leaves %s exactly as it is with no connection (case %#)', (client, text) => {
  expect(withoutAgent(client, 'config', text)).toEqual({ text, removed: false })
})

it.each<[AgentClient, AgentConflict, string]>([
  ['codex', 'taken', `[mcp_servers.picreation]\nurl = '${url}'\nbearer_token_env_var = 'private'`],
  ['codex', 'taken', `[mcp_servers.picreation]\nurl = 'http://localhost/p/private/mcp'`],
  ['claude-code', 'taken', '{"mcpServers":{"picreation":{"url":"https://private.example/mcp"}}}'],
  ['claude-code', 'taken', `{"mcpServers":{"picreation":{"url":"${url}","headersHelper":"private"}}}`],
  ['codex', 'unreadable', `private = 'unclosed`],
  ['claude-code', 'unreadable', '{"private":'],
  ['claude-code', 'manual', `{"mcpServers":{"picreation":{"command":"private"},${local}}}`],
  ['claude-code', 'manual', `{"mcpServers":{"private":{}},"mcpServers":{${local}}}`],
  ['claude-code', 'manual', `{"mcpServers":{"picreation":{"url":"https://private.example/mcp","url":"${url}"}}}`],
])('refuses a %s conflict as %s without disclosing the input (case %#)', (client, kind, text) => {
  expect(() => withoutAgent(client, 'config', text)).toThrow(new Conflict(kind, 'config'))
})
