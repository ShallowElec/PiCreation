import { expect, it } from 'vitest'
import { catalogue } from '../shared/catalogue'
import type { Pointed } from '../shared/pointed'
import { SHELL_ACTIONS } from '../shared/shellActions'
import type { ClientView, ViewCommand } from '../shared/view'
import { Views } from '../views'
import { Handles } from './handles'
import { pageAction } from './pageActions'

const actions = new Map(catalogue({ shell: SHELL_ACTIONS }).map((entry) => [entry.id, entry]))

function setup() {
  const sent: ViewCommand[] = []
  const views = new Views({
    present: (client, account, scope) =>
      (!account || account === (client === 'other' ? 'ben' : 'ann')) && (scope !== 'admin' || client === 'desk'),
    emit: (command) => sent.push(command),
  })
  const view: ClientView = { viewport: { x: 0, y: 0, width: 800, height: 600, zoom: 1 }, selection: ['note'], focused: true }
  views.report('desk', { ...view, shell: 'local' })
  views.report('browser', view)
  views.report('other', view)
  const handles = new Handles()
  const card = (id: string) => ({ id, type: id, position: { x: 0, y: 0 }, params: {} })
  const ctx = {
    account: 'ann',
    actor: 'external:one',
    name: 'Codex',
    turn: 'task1',
    signal: new AbortController().signal,
    handles,
    session: { bus: { document: { nodes: { note: card('note'), frame: card('frame') }, edges: {} } } },
  } satisfies Parameters<typeof pageAction>[2]
  const point = (id: string, args: unknown = {}, client?: string, pointed?: Pointed) =>
    pageAction(actions.get(id)!, args, { ...ctx, ...(client && { client }), ...(pointed && { pointed }) }, views)
  return { sent, point, handles, views }
}

it('resolves a mixed selection by handle and id on the person’s last page, not the last page of the project', async () => {
  const { sent, point, handles } = setup()
  await point('page.fitSelection', { items: [handles.of('f', 'frame'), 'note', 'frame'] })
  expect(sent).toMatchObject([
    { client: 'browser', account: 'ann', agent: 'external:one', manual: false, target: { kind: 'select', nodes: ['frame', 'note'] } },
  ])
})

it('takes for the selection what the question to 小派 points at, not what the page has selected since', async () => {
  const { point, sent } = setup()
  await point('page.fitSelection', {}, 'browser', { page: 'canvas', cards: [{ id: 'frame' }] })
  expect(sent.at(-1)).toMatchObject({ target: { nodes: ['frame'] } })
  const empty = point('page.fitSelection', {}, 'browser', { page: 'canvas', leftOut: ['cards'] })
  await expect(empty).rejects.toThrow('Give the cards')
})

it('uses the same destination as settings search even when given only the catalogue id', async () => {
  const { sent, point } = setup()
  await point('page.settings', { setting: 'setting.wheel' })
  expect(sent[0]?.target).toEqual({ kind: 'place', place: 'settings', section: 'canvas', setting: 'wheel' })
})

it('does not fall through to someone else’s page or claim a hint was delivered when the page is gone', async () => {
  const { sent, point, views } = setup()
  await expect(point('page.settings', {}, 'other')).rejects.toMatchObject({ code: 'unavailable' })
  views.forget('browser')
  views.forget('desk')
  await expect(point('page.settings')).rejects.toMatchObject({ code: 'unavailable' })
  expect(sent).toEqual([])
})

it.each(['shell.disconnectAgent', 'shell.removeAgent'])('offers %s only as a manual destination on the local desktop', async (id) => {
  const { sent, point } = setup()
  await expect(point(id, {}, 'browser')).resolves.toMatchObject({ status: 'hint' })
  expect(sent).toMatchObject([{ client: 'desk', manual: true, target: { kind: 'place', place: 'settings', section: 'external-agents' } }])
})

it('finds the eligible desktop even when its browser was focused more recently and never applies an update itself', async () => {
  const { sent, point } = setup()
  await expect(point('shell.installUpdate', {}, 'browser')).resolves.toMatchObject({ status: 'hint' })
  expect(sent).toMatchObject([{ client: 'desk', manual: true, target: { kind: 'place', place: 'settings', section: 'general' } }])
})

it.each([
  ['jobsCancel', ['j2'], { place: 'members', section: 'queue', row: 'j2' }],
  ['downloadsApprove', ['r3', { pickle: true }], { place: 'members', section: 'members', row: 'r3' }],
  ['setGpuRate', [{ amount: 1, currency: 'USD' }], { place: 'members', section: 'server', setting: 'gpuRate' }],
  ['pauseDownload', ['download-1'], { place: 'models', section: 'downloads' }],
  ['saveCredential', ['acme.example', 'apiKey', 'never-forward-this'], { place: 'engines' }],
] as const)('points the owner at %s without forwarding its arguments as a call', async (id, args, destination) => {
  const { sent, point } = setup()
  await point(id, args)
  expect(sent).toMatchObject([{ client: 'desk', manual: true }])
  expect(sent[0]?.target).toEqual({ kind: 'place', ...destination })
  expect(JSON.stringify(sent)).not.toContain('never-forward-this')
})

it('offers only the member’s own page an attributed prompt draft, not a turn or an echo to the caller', async () => {
  const { sent, point } = setup()
  const result = await point('agentPrompt', ['do not submit'])
  expect(sent).toMatchObject([{ client: 'browser', name: 'Codex', manual: true, target: { kind: 'agent', draft: 'do not submit' } }])
  expect(result).toMatchObject({ status: 'hint' })
  expect(JSON.stringify(result)).not.toContain('do not submit')
})

it.each([
  ['shell.openExternal', { url: 'file:///not-a-web-page' }],
  ['shell.openExternal', { url: 'https://someone:password@example.com/' }],
  ['shell.reveal', { path: '/not-the-project' }],
  ['page.settings', { section: 'general', command: 'run' }],
  ['page.zoomIn', {}],
] as const)('does not turn %s into a way to run a command or open arbitrary files', async (id, args) => {
  const { sent, point } = setup()
  await expect(point(id, args)).rejects.toMatchObject({ code: 'invalid' })
  expect(sent).toEqual([])
})
