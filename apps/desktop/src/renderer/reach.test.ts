/** The kernel's reach tests exercise the tools. The page and the shell must describe the very same actions. */
import { catalogue } from '@picreation/kernel/shared/catalogue'
import { SETTING_ROWS } from '@picreation/kernel/shared/settingsIndex'
import { SHELL_ACTIONS } from '@picreation/kernel/shared/shellActions'
import { expect, it, vi } from 'vitest'
import { shellChannels } from '../shared/shell'
import { SETTINGS } from './chrome/settings/settingsIndex'

// The page's modules read the window at import.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, matchMedia: () => ({ matches: false }) })
})
vi.mock('@picreation/starry', () => ({ StarField: class {} }))

const actions = catalogue({ shell: SHELL_ACTIONS, settings: SETTING_ROWS })
const setting = (id: string) => actions.find((a) => a.id === `setting.${id}`)

it('offers the shell’s actions as page destinations, not its plumbing or duplicate ways to an action', () => {
  const ids = Object.keys(shellChannels).filter((key) => 'title' in SHELL_ACTIONS[key as keyof typeof SHELL_ACTIONS])
  expect(
    actions
      .filter((a) => a.source === 'shell')
      .map((a) => a.id)
      .sort(),
  ).toEqual(ids.map((key) => `shell.${key}`).sort())
})

it('finds every settings row as the same action the page changes, with its own fields or as a synonym', () => {
  for (const [id, { label, change }] of Object.entries(SETTINGS).filter(([, row]) => row.change.fields))
    expect(setting(id)).toMatchObject({ title: label, through: change, args: { type: 'object' } })
  for (const { label, change } of Object.values(SETTINGS).filter((row) => !row.change.fields)) {
    const entry = actions.find((a) => a.id === change.action)!
    expect([entry.title, ...entry.synonyms]).toContain(label)
  }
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
