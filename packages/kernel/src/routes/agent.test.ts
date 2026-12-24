import { expect, it } from 'vitest'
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
  const did: string[] = []
  const live = { ownerOf: () => 'a', stop: () => did.push('stop'), resume: () => did.push('resume') }
  const routes = agentRoutes(...([{}, { live }] as unknown as Parameters<typeof agentRoutes>))
  for (const call of [routes.stopAgent, routes.resumeAgent]) {
    const press = () => call('external:x', { principal })
    if (may) press()
    else expect(press).toThrow()
  }
  expect(did).toEqual(may ? ['stop', 'resume'] : [])
})
