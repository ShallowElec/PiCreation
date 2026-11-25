/** Calls that turn plugins on and off, install and remove them, and fill in what they ask for. */
import { z } from 'zod'
import { absolutePath, call, type CallTable } from '../rpc'

export const pluginsCalls = {
  savePluginSetting: call(z.string(), z.string(), z.unknown()).returns(),
  /** Saves one of a plugin's credentials outside the project and the preferences; '' removes it. */
  saveCredential: call(z.string(), z.string(), z.string()).returns(),
  /** Turns a plugin on or off; the plugins load again. */
  enablePlugin: call(z.string(), z.boolean()).returns(),
  /** Installs the plugin folder or archive at `source`; returns its name. */
  installPlugin: call(absolutePath('插件位置')).returns<string>(),
  removePlugin: call(z.string()).returns(),
} satisfies CallTable
