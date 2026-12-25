/** Calls that turn plugins on and off, install and remove them, and fill in what they ask for. */
import type { Outcome } from '@picreation/core'
import type { Json } from '@picreation/plugin-api'
import { z } from 'zod'
import { PLUGIN_UNSAID, risks, risksBy } from '../actions'
import type { PluginCatalogInfo } from '../api'
import { absolutePath, call, type CallTable } from '../rpc'
import { request } from './document'

const machineAdmin = { scope: 'admin', worker: 'machine' } as const
const credential = { scope: 'own', worker: 'machine', forward: 'credential' } as const

export const pluginsCalls = {
  savePluginSetting: call(machineAdmin, z.string(), z.string(), z.unknown()).returns({
    title: '更改插件设置',
    at: 'plugins',
    risks: PLUGIN_UNSAID,
    undo: 'again',
  }),
  /** Saves one of a plugin's credentials outside the project and the preferences; '' removes it. */
  saveCredential: call(credential, z.string(), z.string(), z.string()).returns({
    title: '保存或清除密钥',
    at: 'engines',
    risks: ['rights'],
    undo: 'none',
    note: '换掉或清除后，原来的密钥无法取回',
  }),
  /** The last four characters of a saved secret, to tell which one it is; null when none is saved or it is too short. */
  credentialHint: call(credential, z.string(), z.string()).returns<string | null>({
    title: '显示末四位',
    at: 'engines',
    risks: ['rights'],
    undo: 'look',
  }),
  /** Turns a plugin on or off; the plugins load again. */
  enablePlugin: call(machineAdmin, z.string().meta(risks()), z.boolean().meta(risksBy({ true: ['code'], false: ['interrupt'] }))).returns({
    title: '启用或停用插件',
    at: 'plugins',
    risks: 'fields',
    undo: 'again',
  }),
  /** Installs the plugin folder or archive at `source`; returns its name. */
  installPlugin: call(machineAdmin, absolutePath('插件位置')).returns<string>({
    title: '从文件夹或压缩包安装',
    at: 'plugins',
    risks: ['code'],
    undo: { by: 'removePlugin' },
    note: '插件拥有和应用相同的权限',
  }),
  removePlugin: call(machineAdmin, z.string()).returns({
    title: '卸载',
    at: 'plugins',
    risks: ['purge', 'interrupt'],
    undo: 'none',
    note: '插件的文件夹和它的 Python 运行环境会被删除',
  }),
  /** What the plugin catalog offers, each plugin against the copy on this machine. */
  pluginCatalog: call(machineAdmin).returns<PluginCatalogInfo>({ title: '插件目录', at: 'plugins', risks: [], undo: 'look' }),
  /** Installs plugin `id` from the plugin catalog, its archive checked against the catalog; returns its name. */
  installFromCatalog: call(machineAdmin, z.string()).returns<string>({
    title: '安装插件',
    at: 'plugins',
    risks: ['code'],
    undo: { by: 'removePlugin' },
    note: '插件拥有和应用相同的权限',
  }),
  /** Updates plugin `id` to the catalog's newer version; returns its name. */
  updatePlugin: call(machineAdmin, z.string()).returns<string>({
    title: '更新插件',
    at: 'plugins',
    risks: ['code', 'interrupt'],
    undo: 'none',
  }),
  /**
   * Runs a plugin's command by its global id, `<plugin id>.<id>`, and answers what its handler did. It needs `edit`
   * whatever the command's declared effect, since nothing holds the plugin's code to it; a `run` command needs `run`
   * too.
   */
  runPluginCommand: call({ scope: 'edit', spending: '运行' }, z.string().min(1), z.json().optional()).returns<unknown>({
    title: '运行插件命令',
    at: 'plugins',
    risks: PLUGIN_UNSAID,
    undo: 'none',
  }),
  /**
   * Calls what plugin `plugin` handles as `method` (`context.handle`) with `args`, and answers what it returns. It needs
   * `edit`, since nothing holds the plugin's code to what it does.
   */
  pluginCall: call('edit', z.string().min(1), z.string().min(1), z.array(z.json())).returns<Json>({
    plumbing: 'What a plugin’s own page parts ask of its host code; what a person does there is the plugin’s command',
    of: 'runPluginCommand',
  }),
  /**
   * Runs a document command for plugin `plugin`'s page components as the actor `plugin:<id>`, so the history names the
   * plugin, while the page may load its module. Its scope is that of `execute`.
   */
  pluginExecute: call('view', z.string().min(1), request).returns<Outcome>({
    plumbing: 'Carries a document command for a plugin’s page parts, as execute does',
  }),
} satisfies CallTable
