import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import type { Json } from '@picreation/plugin-api'
import { ROLES, type Scope } from '../shared/auth'
import type { GatewayCall } from '../shared/gateway'
import { Accounts } from './accounts'
import { AgentActions } from './agentActions'
import { agentTokenHandlers, AgentTokens } from './agentTokens'
import { Devices } from './devices'
import { Invites } from './invites'
import { memberHandlers, type MembersOptions } from './members'
import { ProjectIndex } from './projects'
import { GatewayStreams, type GatewayHandlers } from './rpc'

async function server(scopes: Scope[] = [...ROLES.owner]) {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-gateway-actions-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const accounts = new Accounts(join(dir, 'accounts.json'))
  const devices = new Devices(join(dir, 'devices.json'), (msg) => expect.fail(msg))
  const tokens = new AgentTokens(join(dir, 'agent-tokens.json'), (msg) => expect.fail(msg))
  const projects = new ProjectIndex(join(dir, 'projects.json'))
  const owner = await accounts.add('Ann', 'owner')
  const member = await accounts.add('Ben', 'member')
  const project = await projects.add('Film', owner.id, 'film')
  const other = await projects.add('Video', owner.id, 'video')
  const { info } = await tokens.add(owner.id, { name: 'Studio', kind: 'agent', ttlMs: null, scopes }, false)
  const invites = new Invites(join(dir, 'invites.json'))
  const options = {
    root: dir,
    accounts,
    devices,
    invites,
    streams: new GatewayStreams(),
    origin: () => undefined,
    log: (line: string) => expect(line).not.toContain('pa_'),
  }
  const handlers = {
    ...memberHandlers(options as MembersOptions),
    ...agentTokenHandlers({ ...options, projects, tokens, newMode: async () => 'auto', made: () => undefined }),
  } as GatewayHandlers
  const routes = new AgentActions({ accounts, devices, tokens, projects })
  const request = routes.open(project.id, info.id)
  const call = (name: GatewayCall, ...args: Json[]) => routes.answer(project, { ticket: request.ticket, name, args }, handlers)
  return { owner, member, project, other, request, call, info, accounts, devices, projects, tokens, routes, handlers, invites }
}

it('checking a token draft twice uses no slots and sends no secret back to the project', async () => {
  const { owner, info, tokens, call } = await server()
  const prepare = () => call('agentTokens.create', { name: 'Other', kind: 'agent', ttlMs: null, scopes: ['view'] })
  const replies = await Promise.all([prepare(), prepare()])
  expect(tokens.of(owner.id)).toEqual([info])
  expect(replies).toEqual([null, null])
})

it('preparing an invitation neither creates an account nor invalidates a working invitation', async () => {
  const { member, owner, invites, accounts, call } = await server()
  const existing = await invites.create(member.id)
  await call('members.invite', 'Chris')
  await call('members.reinvite', member.id)
  expect(accounts.list()).toEqual([owner, member])
  expect(invites.find(existing.id)).toMatchObject({ account: member.id })
  await expect(call('members.reinvite', owner.id)).rejects.toMatchObject({ code: 'not-found' })
  await expect(call('members.invite', '   ')).rejects.toMatchObject({ code: 'invalid' })
})

it('still raises and revokes an existing token on the authenticated account', async () => {
  const { owner, tokens, call } = await server()
  const {
    info: { id },
  } = await tokens.add(owner.id, { name: 'Other', kind: 'agent', ttlMs: null, scopes: ['view'] }, false)
  await call('agentTokens.raise', id)
  expect(tokens.get(id)?.scopes).toEqual(ROLES.owner)
  await call('agentTokens.revoke', id)
  expect(tokens.get(id)).toBeUndefined()
})

it('refuses an expired request or a request for another project, even if the token owns both projects', async () => {
  const { routes, other, handlers, request, call } = await server()
  await expect(routes.answer(other, { ticket: request.ticket, name: 'agentTokens.list', args: [null] }, handlers)).rejects.toMatchObject({
    code: 'forbidden',
  })
  await expect(call('devices.approve', 'd')).rejects.toMatchObject({ code: 'forbidden' })
  await expect(call('agentTokens.list', 17)).rejects.toMatchObject({ code: 'invalid' })
  request.close()
  await expect(call('agentTokens.list', null)).rejects.toMatchObject({ code: 'forbidden' })
})

it('rechecks the real scopes, even for an owner, and revocation between two actions', async () => {
  const { tokens, call, member, info } = await server(['view', 'own'])
  await expect(call('agentTokens.list', member.id)).rejects.toMatchObject({ code: 'not-found' })
  await expect(call('members.list')).rejects.toMatchObject({ code: 'forbidden' })
  await expect(call('members.invite', 'Chris')).rejects.toMatchObject({ code: 'forbidden' })
  await expect(call('members.reinvite', member.id)).rejects.toMatchObject({ code: 'forbidden' })
  await expect(call('agentTokens.raise', info.id)).rejects.toMatchObject({ code: 'forbidden' })
  await expect(call('agentTokens.create', { kind: 'agent', name: 'Other', ttlMs: null, scopes: ['admin'] })).rejects.toMatchObject({
    code: 'forbidden',
  })
  expect(await call('agentTokens.list', null)).toMatchObject([{ id: info.id, scopes: ['view', 'own'] }])
  await tokens.revoke(info.id)
  await expect(call('agentTokens.list', null)).rejects.toMatchObject({ code: 'forbidden' })
})

it('a built-in turn retains the prompting device’s rights only while its person can edit the project', async () => {
  const { member, owner, project, projects, routes, devices, handlers } = await server()
  await projects.setMember(project, member.id, 'edit')
  const { device } = await devices.add(member.id, 'Other', 'desktop', 'loopback')
  const { device: stolen } = await devices.add(owner.id, 'Owner', 'desktop', 'loopback')
  const ticket = routes.prompt(project, device)
  const list = (id = device.id) => routes.answer(project, { ticket, device: id, name: 'agentTokens.list', args: [null] }, handlers)
  expect(await list()).toEqual([])
  await expect(list(stolen.id)).rejects.toMatchObject({ code: 'forbidden' })
  await expect(routes.answer(project, { ticket, device: device.id, name: 'members.list', args: [] }, handlers)).rejects.toMatchObject({
    code: 'forbidden',
  })
  await projects.setMember(project, member.id, 'view')
  await expect(list()).rejects.toMatchObject({ code: 'forbidden' })
  await projects.setMember(project, member.id, 'edit')
  await devices.revoke(device.id)
  await expect(list()).rejects.toMatchObject({ code: 'forbidden' })
})
