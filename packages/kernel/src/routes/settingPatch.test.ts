import type { AgentModels } from '@picreation/agent'
import { fauxAgentModels, fauxAssistantMessage } from '@picreation/agent/testing'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createKernel, type Kernel } from '../kernel'
import type { Principal } from '../shared/auth'
import { actions, settingCall } from '../tools/actionIndex'

let dir: string
let kernel: Kernel
const open = (models?: AgentModels) =>
  createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    version: '1.2.3',
    fakeBackend: true,
    ...(models && { agentModels: () => models }),
  })
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-settings-'))
  kernel = await open()
})
afterEach(async () => {
  await kernel.close()
  await rm(dir, { recursive: true, force: true })
})

it('keeps concurrent changes to other fields, including on restart, and records only the changes made', async () => {
  const turnCap = { currency: 'USD' as const, amount: 3 }
  await kernel.savePreferences({ still: ['glide'] })
  await kernel.saveNetSettings({ proxy: '', parallel: 2, bandwidth: 0, mirrors: 'off', picks: { hub: 'near' } })
  await Promise.all([
    kernel.savePreferences({ agent: { turnCap } }),
    kernel.savePreferences({ agent: { effort: 'low' } }),
    kernel.savePreferences({ still: { sparkle: true } }),
    kernel.saveNetSettings({ bandwidth: 1024 }),
    kernel.saveNetSettings({ parallel: 4 }),
  ])
  await kernel.close()
  kernel = await open()
  const { preferences, downloads } = await kernel.session()
  expect(preferences.agent).toEqual({ provider: null, model: null, effort: 'low', turnCap })
  expect(preferences.still).toEqual(['glide', 'sparkle'])
  expect(downloads.net).toEqual({ proxy: '', parallel: 4, bandwidth: 1024, mirrors: 'off', picks: { hub: 'near' } })
  const { entries } = await kernel.ownActivity({})
  const changes = entries.flatMap((entry) => entry.changes ?? [])
  expect(
    changes
      .filter(({ field }) => field.startsWith('agent.'))
      .map(({ field }) => field)
      .sort(),
  ).toEqual(['agent.effort', 'agent.turnCap'])
  expect(changes).toContainEqual({ field: 'net.parallel', before: { value: 2 }, after: { value: 4 } })
  expect(changes).toContainEqual({ field: 'still', before: { value: [] }, after: { value: ['glide', 'sparkle'] } })
  await kernel.savePreferences({ agent: { effort: 'medium' }, still: { sparkle: false } })
  expect((await kernel.session()).preferences).toMatchObject({ agent: { effort: 'medium', turnCap }, still: ['glide'] })
})

it('pins the automatic provider when choosing a chat model and uses both on the next turn', async () => {
  await kernel.close()
  const selected: [string, string | undefined][] = []
  const models = fauxAgentModels([fauxAssistantMessage('Done')])
  kernel = await open({
    ...models,
    resolve(provider, model) {
      selected.push([provider, model])
      return models.resolve(provider, model)
    },
  })
  const call = settingCall(actions().get('setting.agentModel')!, { agent: { model: 'faux-opus' } })
  await kernel.dispatch(call.id, call.args, {})
  const { turn } = await kernel.agentPrompt('Tell me the selected model')
  await expect.poll(async () => (await kernel.agentState()).receipts.find((receipt) => receipt.turn === turn)?.outcome).toBe('done')
  expect(selected).toContainEqual(['faux', 'faux-opus'])
  expect((await kernel.session()).preferences.agent).toMatchObject({ provider: 'faux', model: 'faux-opus' })
})

it('records the old model being cleared when the provider changes, unless the patch chooses a new one', async () => {
  const model = settingCall(actions().get('setting.agentModel')!, { agent: { provider: 'a', model: 'a-1' } })
  await kernel.dispatch(model.id, model.args, {})
  const principal: Principal = { id: 'p', name: 'Editor', kind: 'person', scopes: ['view', 'own'], createdAt: 0, expiresAt: null }
  const provider = settingCall(actions().get('setting.agentProvider')!, { agent: { provider: 'b' } })
  await kernel.dispatch(provider.id, provider.args, { principal })
  expect((await kernel.session()).preferences.agent).toMatchObject({ provider: 'b', model: null })
  const changes = (await kernel.ownActivity({})).entries.flatMap((entry) => entry.changes ?? [])
  expect(changes).toContainEqual({ field: 'agent.model', before: { value: 'a-1' }, after: { value: null } })
  await kernel.savePreferences({ agent: { provider: 'c', model: 'c-1' } })
  expect((await kernel.session()).preferences.agent).toMatchObject({ provider: 'c', model: 'c-1' })
})

it('does not report an ignored model choice as saved when there is no provider', async () => {
  await expect(kernel.savePreferences({ agent: { model: 'unavailable' } })).rejects.toMatchObject({ code: 'refused' })
  expect((await kernel.session()).preferences.agent).toMatchObject({ provider: null, model: null })
})

it('refuses a machine change from an agent without admin, before applying any part of its patch', async () => {
  const principal: Principal = { id: 'a', name: 'Editor', kind: 'agent', scopes: ['view', 'edit', 'own'], createdAt: 0, expiresAt: null }
  await expect(kernel.dispatch('savePreferences', [{ wheel: 'pan', remoteMachines: false }], { principal })).rejects.toMatchObject({
    code: 'forbidden',
  })
  expect((await kernel.session()).preferences.wheel).toBe('zoom')
})
