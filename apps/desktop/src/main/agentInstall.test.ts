import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { installAgent } from './agentInstall'

const roots: string[] = []
const TOKEN = 'pc_token_for_agent_setup'
const ENDPOINT = 'http://127.0.0.1:47620/mcp'
const skills = ['picreation', 'picreation-scene-draft', 'picreation-shot-list', 'picreation-continuity']

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'picreation-agent-install-'))
  roots.push(root)
  const source = join(root, 'source')
  for (const name of skills) {
    await mkdir(join(source, name), { recursive: true })
    await writeFile(join(source, name, 'SKILL.md'), `# ${name}\n`)
  }
  return { root, home: join(root, 'home'), source }
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const request = (home: string, skillSource: string, client: 'codex' | 'claude-code', confirm = vi.fn().mockResolvedValue(true)) => ({
  client,
  token: TOKEN,
  endpoint: ENDPOINT,
  home,
  skillSource,
  confirm,
})

it('installs Codex without reformatting its existing configuration', async () => {
  const { home, source } = await fixture()
  await mkdir(join(home, '.codex'), { recursive: true })
  const config = join(home, '.codex', 'config.toml')
  await writeFile(config, 'model = "gpt-5"\n\n[mcp_servers.other]\nurl = "https://mcp.example.com"\n')
  const confirm = vi.fn().mockResolvedValue(true)

  await expect(installAgent(request(home, source, 'codex', confirm))).resolves.toEqual({ state: 'installed' })
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ config, skillNames: skills }))
  await expect(readFile(config, 'utf8')).resolves.toBe(
    'model = "gpt-5"\n\n[mcp_servers.other]\nurl = "https://mcp.example.com"\n\n[mcp_servers.picreation]\nurl = "http://127.0.0.1:47620/mcp"\nhttp_headers = { "Authorization" = "Bearer pc_token_for_agent_setup" }\n',
  )
  await expect(readFile(join(home, '.codex', 'skills', 'picreation', 'SKILL.md'), 'utf8')).resolves.toBe('# picreation\n')
})

it('merges Claude Code MCP servers without rewriting the rest of its JSON', async () => {
  const { home, source } = await fixture()
  await mkdir(home, { recursive: true })
  const config = join(home, '.claude.json')
  await writeFile(
    config,
    '{\n  "theme": "dark",\n  "mcpServers": {\n    "other": { "type": "http", "url": "https://mcp.example.com" }\n  }\n}\n',
  )

  await expect(installAgent(request(home, source, 'claude-code'))).resolves.toEqual({ state: 'installed' })
  const written = await readFile(config, 'utf8')
  expect(written).toContain('"theme": "dark"')
  expect(written).toContain('"other": { "type": "http", "url": "https://mcp.example.com" }')
  expect(JSON.parse(written).mcpServers.picreation).toEqual({
    type: 'http',
    url: ENDPOINT,
    headers: { Authorization: `Bearer ${TOKEN}` },
  })
  await expect(readFile(join(home, '.claude', 'skills', 'picreation-continuity', 'SKILL.md'), 'utf8')).resolves.toBe(
    '# picreation-continuity\n',
  )
})

it('leaves a matching user configuration and skills untouched', async () => {
  const { home, source } = await fixture()
  await mkdir(join(home, '.codex', 'skills', 'picreation'), { recursive: true })
  const config = join(home, '.codex', 'config.toml')
  await writeFile(config, '[mcp_servers.picreation]\nurl = "https://keep.example.com"\n')
  await writeFile(join(home, '.codex', 'skills', 'picreation', 'SKILL.md'), '# personal\n')
  const confirm = vi.fn()

  await expect(installAgent(request(home, source, 'codex', confirm))).resolves.toEqual({ state: 'conflict', kind: 'mcp' })
  expect(confirm).not.toHaveBeenCalled()
  await expect(readFile(config, 'utf8')).resolves.toBe('[mcp_servers.picreation]\nurl = "https://keep.example.com"\n')
  await expect(readFile(join(home, '.codex', 'skills', 'picreation', 'SKILL.md'), 'utf8')).resolves.toBe('# personal\n')
})

it('does not write anything when the native confirmation is cancelled', async () => {
  const { home, source } = await fixture()
  const confirm = vi.fn().mockResolvedValue(false)

  await expect(installAgent(request(home, source, 'claude-code', confirm))).resolves.toEqual({ state: 'cancelled' })
  expect(confirm).toHaveBeenCalledOnce()
  await expect(readFile(join(home, '.claude.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(readFile(join(home, '.claude', 'skills', 'picreation', 'SKILL.md'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
})

it('refuses a symlinked coding-agent directory', async () => {
  const { root, home, source } = await fixture()
  await mkdir(home, { recursive: true })
  const elsewhere = join(root, 'elsewhere')
  await mkdir(elsewhere)
  await symlink(elsewhere, join(home, '.codex'))

  await expect(installAgent(request(home, source, 'codex'))).rejects.toThrow('配置目录不是普通目录')
  await expect(readFile(join(elsewhere, 'config.toml'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
})

it('refuses a symlinked Claude Code skills directory', async () => {
  const { root, home, source } = await fixture()
  await mkdir(home, { recursive: true })
  const elsewhere = join(root, 'elsewhere')
  await mkdir(elsewhere)
  await symlink(elsewhere, join(home, '.claude'))

  await expect(installAgent(request(home, source, 'claude-code'))).rejects.toThrow('配置目录不是普通目录')
  await expect(readFile(join(elsewhere, 'skills', 'picreation', 'SKILL.md'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
})
