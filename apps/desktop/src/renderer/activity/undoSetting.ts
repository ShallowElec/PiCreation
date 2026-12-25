/** Puts a setting 活动 shows back as it was, each field alone. */
import { equal } from '@picreation/core'
import type { ActivityChange } from '@picreation/kernel/shared/activity'
import type { Settings } from '@picreation/kernel/shared/api'
import type { NetSettings } from '@picreation/kernel/shared/models'
import type { PreferencesPatch } from '@picreation/kernel/shared/prefs'
import * as act from '../actions'
import { api } from '../bridge'
import type { State, Store } from '../store'

/** The preferences sent whole, whose entry not set before is taken out again. */
const WHOLE: ReadonlySet<string> = new Set(['agent', 'keys'])

const parts = (field: string): [string, string] => {
  const dot = field.indexOf('.')
  return dot < 0 ? ['', field] : [field.slice(0, dot), field.slice(dot + 1)]
}
/** A plugin's id has dots, its setting's key none. */
const pluginField = (path: string): [string, string] => [path.slice(0, path.lastIndexOf('.')), path.slice(path.lastIndexOf('.') + 1)]

/** What setting `field` is now; undefined too where this page does not know. */
export function settingNow(state: State, field: string): unknown {
  const [group, key] = parts(field)
  const held = (of: object) => (of as Record<string, unknown>)[key]
  if (group === 'new') return held(state.settings)
  if (group === 'net') return held(state.downloads.net)
  if (group === 'plugin') {
    const [plugin, name] = pluginField(key)
    return state.plugins.plugins.find((p) => p.id === plugin)?.settings.find((s) => s.key === name)?.value
  }
  if (group === '') return held(state.preferences)
  return WHOLE.has(group) ? held(state.preferences[group as 'agent' | 'keys']) : undefined
}

/** Whether `change` can be put back: its value before was kept, and it is not that already. */
export function undoableSetting(state: State, change: ActivityChange): boolean {
  const [group, key] = parts(change.field)
  const settable = group === '' ? Object.hasOwn(state.preferences, key) : ['new', 'net', 'plugin', ...WHOLE].includes(group)
  const known = change.before ? 'value' in change.before : WHOLE.has(group)
  return settable && known && !change.secret && !equal(settingNow(state, change.field), before(change))
}

/** Whether the setting is again what it was before `change`. */
export const isSettingBack = (state: State, change: ActivityChange): boolean =>
  !!change.before && 'value' in change.before && equal(settingNow(state, change.field), change.before.value)

const before = ({ before }: ActivityChange): unknown => (before && 'value' in before ? before.value : undefined)

/** Whether the setting was changed again since `change`, so that putting it back takes back more than that. */
export const changedSince = (state: State, change: ActivityChange): boolean =>
  !change.after || !('value' in change.after) || !equal(settingNow(state, change.field), change.after.value)

export function undoSetting(store: Store, change: ActivityChange): void {
  const [group, key] = parts(change.field)
  const value = before(change)
  const { preferences, downloads } = store.state
  if (group === 'new') act.saveSettings(store, { [key]: value } as Partial<Settings>)
  else if (group === 'net') void act.downloads.save({ ...downloads.net, [key]: value } as NetSettings)
  else if (group === 'plugin') void api.savePluginSetting(...pluginField(key), value).catch(act.failed)
  else if (group === '') act.savePreferences(store, { [key]: value } as PreferencesPatch)
  else {
    const { [key]: _now, ...others } = preferences[group as 'agent' | 'keys'] as unknown as Record<string, unknown>
    act.savePreferences(store, { [group]: value === undefined ? others : { ...others, [key]: value } } as PreferencesPatch)
  }
}
