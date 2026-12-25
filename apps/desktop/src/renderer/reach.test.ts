/**
 * The actions the kernel does not know, held to what `tools/reach.test.ts` there holds the others to: the shell's, which
 * an agent's tools, running in the kernel, have no way to, and each setting. None has a route yet: a new one fails here
 * until it is on its list. Whoever gives an agent a setting takes it off SETTINGS_WITHOUT, as the tools are not known here.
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

const SETTINGS_WITHOUT = [
  'setting.updateChannel',
  'setting.autoUpdate',
  'setting.remoteMachines',
  'setting.wheel',
  'setting.minimap',
  'setting.depthView',
  'setting.motion',
  'setting.still.glide',
  'setting.still.coast',
  'setting.still.flight',
  'setting.still.develop',
  'setting.still.unfold',
  'setting.still.place',
  'setting.still.sparkle',
  'setting.model',
  'setting.tier',
  'setting.size',
  'setting.count',
  'setting.proxy',
  'setting.bandwidth',
  'setting.parallel',
  'setting.mirrors',
  'setting.agentProvider',
  'setting.agentModel',
  'setting.effort',
  'setting.newAgentMode',
  'setting.turnCap',
]

const actions = catalogue({ shell: SHELL_ACTIONS, settings: SETTINGS })
const setting = (id: string) => actions.find((a) => a.id === `setting.${id}`)

it('counts every action of the shell among those an agent cannot do', () => {
  expect(actions.filter((a) => a.source === 'shell').map((a) => a.id)).toEqual(NO_ROUTE)
})

it('counts every setting among those an agent cannot change', () => {
  expect(actions.filter((a) => a.source === 'setting').map((a) => a.id)).toEqual(SETTINGS_WITHOUT)
})

it.each([
  ['wheel', 'savePreferences', []],
  ['turnCap', 'savePreferences', ['rights']],
  ['autoUpdate', 'savePreferences', ['code', 'rights']],
  ['agentModel', 'savePreferences', ['send']],
  ['proxy', 'saveNetSettings', ['send']],
  ['mirrors', 'saveNetSettings', ['send']],
  ['parallel', 'saveNetSettings', []],
  ['size', 'saveSettings', []],
])('has the setting %s changed by %s, risking %j', (id, through, risks) => {
  expect(setting(id)).toMatchObject({ through: { action: through }, risks })
})

it.each([
  ['checkUpdates', ['code']],
  ['saveDeviceBackground', ['overwrite']],
])('says what the shell’s %s risks: %j', (id, risks) => {
  expect(actions.find((a) => a.id === `shell.${id}`)?.risks).toEqual(risks)
})

it('finds an action by the words the settings are searched by', () => {
  expect(actions.find((a) => a.id === 'setDownloadFolder')?.synonyms).toEqual(expect.arrayContaining(['模型位置', '磁盘']))
})
