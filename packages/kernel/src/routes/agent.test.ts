import { expect, it } from 'vitest'
import { KernelError } from '../shared/rpc'
import type { Principal } from '../shared/auth'
import { agentRoutes } from './agent'

const person = (account: string, more: Partial<Principal> = {}): Principal => ({
  id: account,
  name: account,
  kind: 'person',
  scopes: ['view', 'edit'],
  account,
  createdAt: 0,
  expiresAt: null,
  ...more,
})

it.each([
  ['the person it is of', person('a', { projectOwner: '小林' }), true],
  ['the owner of the project', person('b'), true],
  ['someone the project is only shared with', person('b', { projectOwner: '小林' }), false],
  ['an agent of the same person', person('a', { kind: 'agent' }), false],
])('lets an agent be stopped, and go on, by %s: %j', (_, principal, may) => {
  const did: unknown[][] = []
  const live = { ownerOf: () => 'a', stop: (...o: unknown[]) => did.push(o), resume: (...o: unknown[]) => did.push(o) }
  const routes = agentRoutes(...([{}, { live }] as unknown as Parameters<typeof agentRoutes>))
  const refused = [routes.stopAgent, routes.resumeAgent].filter((call) => {
    try {
      call('external:x', { principal })
      return false
    } catch (error) {
      return error instanceof KernelError
    }
  })
  expect(refused).toHaveLength(may ? 0 : 2)
  const by = { actor: `user:${principal.id}`, account: principal.account, accountName: expect.anything() }
  expect(did).toEqual(
    may
      ? [
          ['external:x', by],
          ['external:x', by],
        ]
      : [],
  )
})
