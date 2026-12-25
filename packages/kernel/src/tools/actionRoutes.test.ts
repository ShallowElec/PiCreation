import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { createKernel } from '../kernel'
import { agent, modern } from '../mcp/testing'
import { ROLES, type Principal } from '../shared/auth'
import { risksOf } from '../shared/catalogue'
import type { ViewCommand } from '../shared/view'
import { actions } from './actionIndex'
import type { ActionAnswer } from './general'

async function desktop() {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-routes-'))
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    version: '1.2.3',
    fakeBackend: true,
    desktopApp: true,
  })
  onTestFinished(async () => {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  })
  const principal: Principal = { ...agent([...ROLES.owner]), mode: { is: 'bypass' } }
  const call = async (lines: object[], who = principal) => {
    const { body } = await modern({ fetch: kernel.mcp }, who, 'tools/call', { name: 'do_actions', arguments: { lines } })
    const text = (body.result?.['content'] as { text: string }[])[0]!.text
    expect(text, text).toMatch(/^\[/)
    return JSON.parse(text) as ActionAnswer[]
  }
  return { kernel, call }
}

it('uses the real preference and mode handlers and keeps the agent’s turn on each settings change', async () => {
  const { kernel, call } = await desktop()
  const lines = [
    { id: 'savePreferences', args: [{ wheel: 'pan' }] },
    { id: 'setAgentMode', args: [{ agent: 'builtin', mode: 'review', here: false }] },
  ]
  expect(await call(lines)).toMatchObject([{ status: 'done' }, { status: 'done' }])
  expect((await kernel.session()).preferences).toMatchObject({ wheel: 'pan', agentMode: { is: 'review' } })
  const { entries } = await kernel.ownActivity({ limit: 10 })
  const changed = entries.filter((e) => e.kind === 'setting')
  expect(changed).toHaveLength(2)
  const mode = changed.find((e) => e.changes?.[0]?.field === 'agentMode.builtin')
  expect(mode).toMatchObject({ actor: 'external:a1', turn: expect.any(String) })
  expect(changed.find((e) => e.changes?.[0]?.field === 'wheel')).toMatchObject({
    actor: 'external:a1',
    turn: mode!.turn,
    changes: [{ field: 'wheel', before: { value: 'zoom' }, after: { value: 'pan' } }],
  })
})

it('undo and redo use one bus grant each and leave a person’s newer step alone', async () => {
  const { kernel, call } = await desktop()
  const note = (name: string) => ({ type: 'note', position: { x: 1, y: 2 }, params: { name, text: '' } })
  const [created] = await call([{ id: 'node.create', args: note('Agent') }])
  expect(created?.status, created?.reason).toBe('done')
  expect(await kernel.execute({ command: 'node.create', args: note('Person') })).toMatchObject({ ok: true })
  const names = async () =>
    Object.values((await kernel.session()).document.nodes)
      .map((n) => n.params.name)
      .sort()
  const [undone] = await call([{ id: 'undo', args: [] }])
  expect(undone?.status, undone?.reason).toBe('done')
  expect(await names()).toEqual(['Person'])
  expect(await call([{ id: 'undo', args: [] }])).toMatchObject([{ status: 'failed' }])
  const [redone] = await call([{ id: 'redo', args: [] }])
  expect(redone?.status, redone?.reason).toBe('done')
  expect(await names()).toEqual(['Agent', 'Person'])
})

it('never issues a local token without a desktop to show it, even in bypass mode', async () => {
  const { kernel, call } = await desktop()
  const args = [{ name: 'Assistant', kind: 'agent', scopes: ['view'], ttlMs: null }]
  expect(await call([{ id: 'tokens.create', args }])).toMatchObject([{ status: 'failed' }])
  expect(await kernel.devices()).toEqual([])
})

it('only offers the desktop a token draft within the agent’s reach, never an installation or a secret', async () => {
  const { kernel, call } = await desktop()
  const principal: Principal = { id: 'owner', kind: 'owner', name: 'Ann', scopes: [...ROLES.owner], createdAt: 0, expiresAt: null }
  const view = { viewport: { x: 0, y: 0, width: 800, height: 600, zoom: 1 }, selection: [], focused: true, shell: 'local' }
  const sent: ViewCommand[] = []
  kernel.on('view', (command) => sent.push(command))
  kernel.connect('desk', principal)
  await kernel.dispatch('reportView', [view], { client: 'desk', principal })
  const request = { name: 'Assistant', kind: 'agent', scopes: ['view', 'own'], ttlMs: null }
  const lines = [{ id: 'tokens.create', args: [request] }]
  const denied = await call(lines, { ...agent(['view', 'edit', 'admin']), mode: { is: 'bypass' } })
  expect(denied).toMatchObject([{ status: 'failed' }])
  expect(await call([{ id: 'tokens.create', args: [request, '/tmp/client'] }])).toMatchObject([{ status: 'failed' }])
  const offered = await call(lines)
  expect(offered).toMatchObject([{ result: { status: 'hint', created: false } }])
  expect(sent).toMatchObject([
    { client: 'desk', manual: true, target: { setting: 'agentTokenNew', form: { name: 'Assistant', scopes: ['view', 'own'] } } },
  ])
  expect(JSON.stringify([sent, offered])).not.toContain('pc_')
  expect(await kernel.devices()).toEqual([])
})

it('only replacing an edit made since a task asks about overwriting', () => {
  const entry = actions().get('undoTask')!
  const request = { task: 'turn', cards: ['node'] }
  expect(risksOf(entry, [request])).toEqual([])
  expect(risksOf(entry, [{ ...request, edited: { choice: 'keep', rev: 3 } }])).toEqual([])
  expect(risksOf(entry, [{ ...request, edited: { choice: 'replace', rev: 3 } }])).toEqual(['overwrite'])
})
