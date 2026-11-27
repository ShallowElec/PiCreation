import type { Actor, Effect } from '@picreation/core'
import { describe, expect, it } from 'vitest'
import { effectTier, Grants } from './permissions'

describe('permissions', () => {
  it.each<[Actor, Effect, 'allowed' | 'grant']>([
    ['user', 'destructive', 'allowed'],
    ['user', 'run', 'allowed'],
    ['user:0123456789abcdef', 'destructive', 'allowed'],
    ['system', 'destructive', 'allowed'],
    ['agent:built-in', 'read', 'allowed'],
    ['agent:built-in', 'edit', 'allowed'],
    ['agent:built-in', 'run', 'grant'],
    ['agent:built-in', 'destructive', 'grant'],
    ['external:claude-code', 'edit', 'allowed'],
    ['external:claude-code', 'run', 'grant'],
    ['external:claude-code', 'destructive', 'grant'],
  ])('lets %s run %s commands: %s', (actor, effect, tier) => {
    expect(effectTier(actor, effect)).toBe(tier)
  })

  it('accepts a grant once, only from the actor and for the command it was issued for', () => {
    const grants = new Grants()
    const id = grants.issue('agent:a', 'node.delete')
    expect(grants.consume(id, 'agent:b', 'node.delete')).toBe(false)
    expect(grants.consume(id, 'agent:a', 'run.start')).toBe(false)
    expect(grants.consume(id, 'agent:a', 'node.delete')).toBe(true)
    expect(grants.consume(id, 'agent:a', 'node.delete')).toBe(false)
  })

  it('refuses a grant once its time to live has passed', () => {
    let now = 1000
    const grants = new Grants(() => now)
    const id = grants.issue('agent:a', 'node.delete', 500)
    now = 1500
    expect(grants.consume(id, 'agent:a', 'node.delete')).toBe(false)
  })
})
