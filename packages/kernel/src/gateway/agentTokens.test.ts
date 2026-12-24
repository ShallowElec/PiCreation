import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TokenRequest } from '../shared/admin'
import { AGENT_TOKEN_LIMIT, AgentTokens } from './agentTokens'

let dir = ''
let tokens: AgentTokens
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-agent-tokens-'))
  tokens = new AgentTokens(join(dir, 'agent-tokens.json'), () => undefined)
})
afterEach(async () => {
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true })
})

const request = (ttlMs: number | null = null): TokenRequest => ({ name: 'Claude Code', kind: 'agent', scopes: ['view', 'edit'], ttlMs })

describe('agent tokens', () => {
  it('keeps only the hash of a token, which a token loaded again still opens', async () => {
    const { info, token } = await tokens.add('a', request())
    const kept = await readFile(join(dir, 'agent-tokens.json'), 'utf8')
    expect(kept).not.toContain(/^pa_[0-9a-f]{16}_(.+)$/.exec(token)![1])
    const loaded = new AgentTokens(join(dir, 'agent-tokens.json'), () => undefined)
    await loaded.load()
    expect(loaded.verify(token)).toMatchObject({ id: info.id, account: 'a', scopes: ['view', 'edit'] })
    // `verify` notes when a token was used without anyone waiting for it.
    await loaded.close()
  })

  it.each([
    ['revoked', async (id: string) => tokens.revoke(id)],
    ['expired', () => vi.setSystemTime(Date.now() + 60_000)],
  ])('refuses a token once it is %s', async (_, end) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { info, token } = await tokens.add('a', request(60_000))
    await end(info.id)
    expect(tokens.verify(token)).toBeNull()
  })

  it('has written down when a token was last used once it is closed', async () => {
    const { token } = await tokens.add('a', request())
    tokens.verify(token)
    await tokens.close()
    expect(await readFile(join(dir, 'agent-tokens.json'), 'utf8')).toContain('lastSeen')
  })

  it('refuses a token beyond the limit of an account, and not of another', async () => {
    for (let i = 0; i < AGENT_TOKEN_LIMIT; i++) await tokens.add('a', request())
    await expect(tokens.add('a', request())).rejects.toThrow('访问令牌已达 10 个：先撤销一个')
    await expect(tokens.add('b', request())).resolves.toBeDefined()
  })
})
