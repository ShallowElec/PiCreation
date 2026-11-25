import type { Credential } from '@earendil-works/pi-ai'
import { manifestSchema } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import { agentVault, type AgentSecrets } from './credentials'

type Secrets = Record<string, Record<string, string>>

/** The kernel's view in memory; each call yields once, as a save does, so concurrent writes interleave. */
function memoryStore(): AgentSecrets & { data(): Secrets } {
  const data: Secrets = {}
  return {
    get: async (namespace) => {
      await Promise.resolve()
      return { ...data[namespace] }
    },
    set: async (namespace, entries) => {
      await Promise.resolve()
      data[namespace] = { ...entries }
    },
    data: () => data,
  }
}

const key = (value: string): Credential => ({ type: 'api_key', key: value })

describe('agentVault', () => {
  it('runs two changes to one provider in order, the second seeing the first', async () => {
    const { credentials } = agentVault(memoryStore())
    let release = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    const first = credentials.modify('anthropic', async () => {
      await gate
      return key('first')
    })
    const seen: (Credential | undefined)[] = []
    const second = credentials.modify('anthropic', async (current) => {
      seen.push(current)
      return key('second')
    })
    release()
    await Promise.all([first, second])
    expect(seen).toEqual([key('first')])
    expect(await credentials.read('anthropic')).toEqual(key('second'))
  })

  it('keeps both credentials when two providers save at once', async () => {
    const store = memoryStore()
    const { credentials } = agentVault(store)
    await Promise.all([credentials.modify('anthropic', async () => key('a')), credentials.modify('openrouter', async () => key('b'))])
    expect(store.data()).toEqual({
      'picreation.agent.credentials': { anthropic: JSON.stringify(key('a')), openrouter: JSON.stringify(key('b')) },
    })
  })

  it('deletes one credential and lists the rest by type, without their secrets', async () => {
    const { credentials } = agentVault(memoryStore())
    await credentials.modify('anthropic', async () => key('a'))
    await credentials.modify('openai', async () => ({ type: 'oauth', access: 'x', refresh: 'y', expires: 1 }))
    await credentials.delete('anthropic')
    expect(await credentials.list()).toEqual([{ providerId: 'openai', type: 'oauth' }])
  })

  it('makes one device id per vault and keeps it', async () => {
    const store = memoryStore()
    const vault = agentVault(store)
    const [a, b] = await Promise.all([vault.deviceId(), vault.deviceId()])
    expect(a).toMatch(/^[0-9a-f-]{36}$/)
    expect([b, await agentVault(store).deviceId()]).toEqual([a, a])
  })

  it('keeps its secrets under names no plugin id can take, so no plugin is handed them', async () => {
    const store = memoryStore()
    const vault = agentVault(store)
    await vault.credentials.modify('anthropic', async () => key('a'))
    await vault.deviceId()
    const names = Object.keys(store.data())
    expect(names).toHaveLength(2)
    expect(names.filter((name) => manifestSchema.shape.id.safeParse(name).success)).toEqual([])
  })
})
