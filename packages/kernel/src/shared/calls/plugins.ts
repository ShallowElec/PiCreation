/** Calls that turn plugins on and off, install and remove them, and fill in what they ask for. */
import type { Outcome } from '@picreation/core'
import type { Json } from '@picreation/plugin-api'
import { z } from 'zod'
import type { PluginCatalogInfo } from '../api'
import { absolutePath, call, type CallTable } from '../rpc'
import { request } from './document'

export const pluginsCalls = {
  savePluginSetting: call('manage', z.string(), z.string(), z.unknown()).returns(),
  /** Saves one of a plugin's credentials outside the project and the preferences; '' removes it. */
  saveCredential: call('manage', z.string(), z.string(), z.string()).returns(),
  /** The last four characters of a saved secret, to tell which one it is; null when none is saved or it is too short. */
  credentialHint: call('manage', z.string(), z.string()).returns<string | null>(),
  /** Turns a plugin on or off; the plugins load again. */
  enablePlugin: call('manage', z.string(), z.boolean()).returns(),
  /** Installs the plugin folder or archive at `source`; returns its name. */
  installPlugin: call('manage', absolutePath('插件位置')).returns<string>(),
  removePlugin: call('manage', z.string()).returns(),
  /** What the plugin catalog offers, each plugin against the copy on this machine. */
  pluginCatalog: call('manage').returns<PluginCatalogInfo>(),
  /**
   * Installs plugin `id` from the plugin catalog, its archive checked against the catalog; returns its name. It then
   * waits for the user's consent.
   */
  installFromCatalog: call('manage', z.string()).returns<string>(),
  /** Updates plugin `id` to the catalog's newer version; returns its name. It waits for consent only when it asks for more. */
  updatePlugin: call('manage', z.string()).returns<string>(),
  /**
   * Runs a plugin's command by its global id, `<plugin id>.<id>`, and answers what its handler did. It needs `edit`
   * whatever the command's declared effect, since nothing holds the plugin's code to it; a `run` command needs `run`
   * too.
   */
  runPluginCommand: call('edit', z.string().min(1), z.json().optional()).returns<unknown>(),
  /**
   * Calls what plugin `plugin` handles as `method` (`context.handle`) with `args`, and answers what it returns. It needs
   * `edit`, since nothing holds the plugin's code to what it does.
   */
  pluginCall: call('edit', z.string().min(1), z.string().min(1), z.array(z.json())).returns<Json>(),
  /**
   * Runs a document command for plugin `plugin`'s page components as the actor `plugin:<id>`, so the history names the
   * plugin, while the page may load its module and it declares `project.access: write`. Its scope is that of `execute`.
   */
  pluginExecute: call('view', z.string().min(1), request).returns<Outcome>(),
} satisfies CallTable
