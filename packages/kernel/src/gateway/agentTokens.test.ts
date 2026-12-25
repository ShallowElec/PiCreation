import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TokenRequest } from '../shared/admin'
import type { ModeSet } from '../shared/agentMode'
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
    const { info, token } = await tokens.add('a', request(), false)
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
    const { info, token } = await tokens.add('a', request(60_000), false)
    await end(info.id)
    expect(tokens.verify(token)).toBeNull()
  })

  it('has written down when a token was last used once it is closed', async () => {
    const { token } = await tokens.add('a', request(), false)
    tokens.verify(token)
    await tokens.close()
    expect(await readFile(join(dir, 'agent-tokens.json'), 'utf8')).toContain('lastSeen')
  })

  it('refuses a token beyond the limit of an account, and not of another', async () => {
    for (let i = 0; i < AGENT_TOKEN_LIMIT; i++) await tokens.add('a', request(), false)
    await expect(tokens.add('a', request(), false)).rejects.toThrow('访问令牌已达 10 个：先撤销一个')
    await expect(tokens.add('b', request(), false)).resolves.toBeDefined()
  })

  const DAY = 24 * 60 * 60 * 1000
  it.each<[string, { ttlMs: number | null; onPage: boolean }, ModeSet, ModeSet | null]>([
    ['made on a page, for no set time', { ttlMs: 30 * DAY, onPage: true }, { is: 'bypass' }, null],
    [
      'made on a page, for longer than it lasts',
      { ttlMs: DAY, onPage: true },
      { is: 'bypass', until: 2 * DAY },
      { is: 'bypass', until: DAY },
    ],
    ['made on a page, for less', { ttlMs: DAY, onPage: true }, { is: 'bypass', until: 9 }, { is: 'bypass', until: 9 }],
    ['made by the desktop app', { ttlMs: DAY, onPage: false }, { is: 'bypass' }, { is: 'bypass' }],
  ])('lets a token go by 全部放行, %s, only as it may', async (_, { ttlMs, onPage }, asked, given) => {
    vi.useFakeTimers({ toFake: ['Date'], now: 0 })
    const { info } = await tokens.add('a', request(ttlMs), onPage)
    const said = await tokens.setMode('a', info.id, asked, true).then(
      ({ mode }) => mode,
      () => null,
    )
    expect(said).toEqual(given)
    const loaded = new AgentTokens(join(dir, 'agent-tokens.json'), () => undefined)
    await loaded.load()
    expect(loaded.get(info.id)?.mode).toEqual(given ?? undefined)
  })

  it('keeps what a token went by before 限时, and when it was last stopped, past 继续 and a restart', async () => {
    const { info } = await tokens.add('a', request(), false)
    await tokens.setMode('a', info.id, { is: 'review' }, true)
    await tokens.setMode('a', info.id, { is: 'bypass', until: 9 }, true)
    await tokens.setStopped('a', info.id, 5)
    await tokens.setStopped('a', info.id, null)
    const loaded = new AgentTokens(join(dir, 'agent-tokens.json'), () => undefined)
    await loaded.load()
    expect(loaded.get(info.id)).toMatchObject({ mode: { is: 'bypass', until: 9, then: 'review' }, lastStop: 5 })
    expect(loaded.get(info.id)?.stoppedAt).toBeUndefined()
  })

  it('counts a token kept from before pages were noted as made on one when it lasts as those do', async () => {
    const { info } = await tokens.add('a', request(DAY), false)
    const file = join(dir, 'agent-tokens.json')
    await writeFile(file, (await readFile(file, 'utf8')).replace(/"onPage": false,?/, ''))
    const old = new AgentTokens(file, () => undefined)
    await old.load()
    await expect(old.setMode('a', info.id, { is: 'bypass' }, true)).rejects.toThrow('只能限时全部放行')
  })

  it("changes no mode and stops no agent of another's", async () => {
    const { info } = await tokens.add('a', request(), false)
    await expect(tokens.setMode('b', info.id, { is: 'bypass' }, true)).rejects.toThrow('没有这个令牌')
    await expect(tokens.setStopped('b', info.id, 1)).rejects.toThrow('没有这个令牌')
  })

  it.each<[string, TokenRequest, boolean, string]>([
    ['raises one on the desktop app, however long it lasts', request(), false, 'raised'],
    [
      'raises on a page one that could be made there',
      { ...request(DAY), limits: { allowance: { amount: 5, currency: 'CNY' } } },
      true,
      'raised',
    ],
    ['refuses on a page one that has no end', request(), true, '在浏览器里创建的访问令牌最长 30 天有效'],
    ['refuses on a page one that has no allowance', request(DAY), true, '在浏览器里创建可生成的访问令牌要设额度'],
  ])('%s', async (_, asked, onPage, said) => {
    const { info } = await tokens.add('a', asked, false, 'review')
    const outcome = await tokens.raise('a', info.id, onPage ? { kind: 'browser' } : undefined).then(
      () => 'raised',
      (error: Error) => error.message,
    )
    expect(outcome).toBe(said)
    const loaded = new AgentTokens(join(dir, 'agent-tokens.json'), () => undefined)
    await loaded.load()
    const scopes = said === 'raised' ? ['view', 'edit', 'run', 'own', 'admin'] : info.scopes
    expect(loaded.get(info.id)).toEqual({ ...info, mode: { is: 'review' }, scopes, onPage: onPage && said === 'raised' })
    await expect(tokens.raise('b', info.id)).rejects.toThrow('没有这个令牌')
  })
})
