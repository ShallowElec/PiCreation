/**
 * The actions of the desktop app alone, held to what `tools/reach.test.ts` in the kernel holds the others to. An agent's
 * tools run in the kernel, which has no way into the shell, so none of these has a route yet: a new one fails here until
 * it is on the list, and one that gets a route leaves it.
 */
import { catalogue } from '@picreation/kernel/shared/catalogue'
import { expect, it, vi } from 'vitest'
import { SHELL_ACTIONS } from '../shared/shell'
import { SETTINGS } from './chrome/settings/settingsIndex'

// The page's modules read the window at import.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, matchMedia: () => ({ matches: false }) })
})
vi.mock('@picreation/starry', () => ({ StarField: class {} }))

const NO_ROUTE = [
  'shell.reveal',
  'shell.saveSkill',
  'shell.copyImage',
  'shell.dragOut',
  'shell.checkUpdates',
  'shell.installUpdate',
  'shell.rollback',
  'shell.resumeUpdates',
  'shell.openSite',
  'shell.setLocalPort',
  'shell.saveDeviceBackground',
  'shell.installAgent',
  'shell.chooseServer',
  'shell.addServer',
  'shell.removeServer',
  'shell.trustServer',
  'shell.openExternal',
]

const actions = catalogue({ shell: SHELL_ACTIONS, settings: SETTINGS })
const setting = (id: string) => actions.find((a) => a.id === `setting.${id}`)

it('counts every action of the shell among those an agent cannot do', () => {
  expect(actions.filter((a) => a.source === 'shell').map((a) => a.id)).toEqual(NO_ROUTE)
})

it.each([
  ['wheel', 'savePreferences', []],
  ['turnCap', 'savePreferences', ['rights']],
  ['autoUpdate', 'savePreferences', ['code']],
  ['agentModel', 'savePreferences', ['send']],
  ['proxy', 'saveNetSettings', ['send']],
  ['mirrors', 'saveNetSettings', []],
  ['size', 'saveSettings', []],
])('has the setting %s changed by %s, risking %j', (id, through, risks) => {
  expect(setting(id)).toMatchObject({ through: { action: through }, risks })
})

it('finds an action by the words the settings are searched by', () => {
  expect(actions.find((a) => a.id === 'setDownloadFolder')?.synonyms).toEqual(expect.arrayContaining(['模型位置', '磁盘']))
})
