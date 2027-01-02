/**
 * Every setting the settings place shows, by id: its words, which a search matches, and, where its default is known,
 * whether it differs from it and how it goes back. A section draws each row from here (`Setting` in primitives.tsx),
 * so the page, the search and the 已修改 filter cannot say different things. Search also finds the sections of every
 * place, by more words than their names, and each plugin's settings and credentials, which open the plugin.
 */
import type { AgentPreferences, AnimationId, Contribution, Preferences } from '@picreation/kernel/shared/api'
import { ANIMATION_IDS, SETTING_ROWS } from '@picreation/kernel/shared/settingsIndex'
import type { Scope } from '@picreation/kernel/shared/auth'
import type { SettingRow } from '@picreation/kernel/shared/catalogue'
import type { NetSettings } from '@picreation/kernel/shared/models'
import { DEFAULT_NET, defaultPreferences, defaultSettings } from '@picreation/kernel/shared/prefs'
import { DEFAULT_BACKGROUND, saveBackground } from '../../background'
import * as act from '../../actions'
import { CANVAS, PLACE_NAMES, placeAt, type Where } from '../../places/places'
import { holds, type State, type Store } from '../../store'
import { loopback } from '../LanShare'

export { ANIMATION_IDS }
export type SettingId = keyof typeof SETTING_ROWS

export interface SettingDef extends SettingRow {
  section: string
  /** What a page must hold to have it, beyond its section, as only one that may manage the machine reads the log. */
  scope?: Scope
  /** The names of what the plugins bring to it, such as the mirrors, which it is looked for by too. */
  names?(state: State): readonly string[]
  /** Whether it differs from its default; absent where the default is the machine's, as a folder's is. */
  modified?(state: State): boolean
  reset?(store: Store): void
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const preferred = (s: State) => defaultPreferences(s.app.version)

type Control = Pick<SettingDef, 'modified' | 'reset' | 'names'>

function preference<K extends keyof Preferences>(key: K): Control {
  return {
    modified: (s) => !same(s.preferences[key], preferred(s)[key]),
    reset: (store) => {
      const patch: Partial<Preferences> = {}
      patch[key] = preferred(store.state)[key]
      act.savePreferences(store, patch)
    },
  }
}

function agent(...keys: (keyof AgentPreferences)[]): Control {
  return {
    modified: (s) => keys.some((k) => !same(s.preferences.agent[k], preferred(s).agent[k])),
    reset: (store) => {
      const start = preferred(store.state).agent
      const next = { ...store.state.preferences.agent, ...Object.fromEntries(keys.map((k) => [k, start[k]])) }
      act.savePreferences(store, { agent: next })
    },
  }
}

function net(...keys: (keyof NetSettings)[]): Control {
  return {
    modified: (s) => keys.some((k) => !same(s.downloads.net[k], DEFAULT_NET[k])),
    reset: (store) =>
      void act.downloads.save({ ...store.state.downloads.net, ...Object.fromEntries(keys.map((k) => [k, DEFAULT_NET[k]])) }),
  }
}

const NEW = defaultSettings([])

/** The names of the plugins turned on that bring a contribution of `kind`. */
const bringing = (s: State, kind: Contribution['kind']): string[] =>
  s.plugins.plugins.filter((p) => s.contributions.entries.some((e) => e.kind === kind && e.enabled && e.plugin === p.id)).map((p) => p.name)

const agentProviders = (s: State) => s.agent?.providers ?? []

const controls: Partial<Record<SettingId, Control>> = {
  sky: {
    modified: (s) => !same(s.background, DEFAULT_BACKGROUND),
    reset: (store) => saveBackground(store, DEFAULT_BACKGROUND),
  },
  size: {
    modified: (s) => s.settings.width !== NEW.width || s.settings.height !== NEW.height,
    reset: (store) => act.saveSettings(store, { width: NEW.width, height: NEW.height }),
  },
  count: {
    modified: (s) => s.settings.count !== NEW.count,
    reset: (store) => act.saveSettings(store, { count: NEW.count }),
  },
  mirrors: {
    names: (s) => [...bringing(s, 'mirrors'), ...s.downloads.upstreams.flatMap((u) => [u.name, ...u.sources.map((x) => x.name)])],
  },
  agentProvider: { names: (s) => ['模型提供商', ...agentProviders(s).map((p) => p.name)] },
  // Choosing a model pins its provider; resetting just the model keeps that provider and takes its newest model.
  agentModel: { ...agent('model'), names: (s) => agentProviders(s).flatMap((p) => [p.name, ...p.models]) },
}

function defaults({ action, fields }: SettingRow['change']): Control | undefined {
  if (action === 'saveNetSettings') return net(...(fields as (keyof NetSettings)[]))
  if (action !== 'savePreferences' || !fields) return
  const key = fields[0]!
  // The built-in mode has its own control: a global preference reset would not clear a project override.
  if (key === 'agentMode') return
  if (key.startsWith('agent.')) return agent(...fields.map((field) => field.slice(6) as keyof AgentPreferences))
  if (key.startsWith('still.')) {
    const id = key.slice(6) as AnimationId
    return {
      modified: (s) => s.preferences.still.includes(id),
      reset: (store) => act.savePreferences(store, { still: { [id]: false } }),
    }
  }
  return preference(key as keyof Preferences)
}

export const SETTINGS = Object.fromEntries(
  Object.entries(SETTING_ROWS).map(([id, row]) => [id, { ...row, ...defaults(row.change), ...controls[id as SettingId] }]),
) as Record<SettingId, SettingDef>

/** Words beyond its name and intro that find a section, most of them for what moved out of settings to other places. */
const SECTION_WORDS: Readonly<Record<string, readonly string[]>> = {
  agent: ['小派', '小派记得的', '记忆与技能', '个人记忆', '项目记忆', '偏好', '允许小派学习', '新对话'],
  models: ['LoRA', 'VAE', 'checkpoint', '模型文件夹', '数据', '导入', '共用'],
  downloads: ['下载队列', '暂停', '继续'],
  sites: ['令牌', '访问令牌', 'token', '登录', '网站', '模型网站', '浏览器扩展', '模型页面'],
  engine: ['后端', '预算', '花费', '余额', '显卡', 'GPU', 'API 密钥', '密钥', 'key', '云端平台'],
  plugins: ['安装', '停用'],
  'external-agents': ['MCP', '令牌', 'SKILL.md', 'Codex', 'Claude Code', '一键安装', '接入', '断开', '移除', '备份'],
  general: ['远程访问', '配对码', '手机', '版本', '关于', '存储', '本机连接', '端口', '浏览器扩展'],
  keys: ['快捷键', '按键', '键盘'],
  members: ['邀请', '用户', '账号', '设备', '在线', '显卡时长'],
  queue: ['任务', '排队', '暂停', '取消', 'GPU'],
  server: ['磁盘', '空间'],
  sharing: ['协作', '仅查看', '只看', '可编辑'],
}

/**
 * What the share card in the canvas's 导出 menu holds, which no place does, as the page that may share (`own`) finds
 * it; the switch only where the card shows it, on a page that reached the kernel at this machine's address.
 */
const shareCard = (): { key: string; label: string; words: string[] }[] => [
  { key: 'share', label: '分享链接', words: ['分享', '只读链接', '撤销', '访问次数', '喜欢'] },
  ...(loopback() ? [{ key: 'lanShare', label: '允许局域网打开分享链接', words: ['局域网', 'LAN', '其他设备', '同一网络'] }] : []),
]

/**
 * The names of what the plugins bring to a section, which find it too: the sites, the backends and their engines, the
 * other tools whose model folders are shared, the runtimes.
 */
const SECTION_NAMES: Readonly<Record<string, (state: State) => readonly string[]>> = {
  sites: (s) => bringing(s, 'sites'),
  engine: (s) => [
    ...bringing(s, 'backends'),
    ...s.backend.backends.map((b) => b.name),
    ...s.backend.backends.flatMap((b) => b.library?.items ?? []).flatMap((i) => (i.kind === 'engine' ? [i.name] : [])),
    ...s.components.map((c) => c.name),
  ],
  models: (s) => s.contributions.entries.flatMap((e) => (e.kind === 'toolFolders' && e.enabled ? [e.data.name, e.data.tool] : [])),
}

/** A plugin's setting or credential as the index names it, which its row on the plugin's page carries. */
export const fieldId = (plugin: string, key: string) => `plugin:${plugin}.${key}`

/**
 * A search's result: what it is, and where choosing it goes. `at` names its section, its plugin, another place, or the
 * menu that holds it.
 */
export interface Hit {
  key: string
  label: string
  at: string
  where: Where
  /** Choosing it opens the share card over the canvas too (`openShares`). */
  share?: true
}

interface Section {
  id: string
  name: string
  intro: string
}

/** An editor can open Agent for this project's private notebook, not the account preferences indexed under it. */
function showsRow(state: State, row: SettingDef): boolean {
  const scope = row.section === 'agent' ? 'own' : row.scope
  return !scope || holds(state, scope)
}

/**
 * What `query` finds, every word of it, across the settings, the sections of every place and the plugins' own fields,
 * whose names match first. Only what `sections`, the page's, holds is found, so a page that may not change something
 * is not led to it.
 */
export function search(query: string, state: State, sections: readonly Section[]): Hit[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!terms.length) return []
  const has = (words: readonly (string | undefined)[]) => {
    const text = words.join('\n').toLowerCase()
    return terms.every((t) => text.includes(t))
  }
  const byId = new Map(sections.map((s) => [s.id, s]))
  const at = (section: string) => {
    const { place } = placeAt(section)
    return place === 'settings' || place === 'canvas' ? (byId.get(section)?.name ?? '') : PLACE_NAMES[place]
  }
  const found: [Hit, (string | undefined)[]][] = [
    ...Object.entries(SETTINGS as Record<string, SettingDef>).flatMap(([id, d]): [Hit, (string | undefined)[]][] =>
      byId.has(d.section) && showsRow(state, d)
        ? [
            [
              { key: id, label: d.label, at: at(d.section), where: { ...placeAt(d.section), setting: id } },
              [d.note, ...(d.synonyms ?? []), ...(d.names?.(state) ?? [])],
            ],
          ]
        : [],
    ),
    ...sections.map((s): [Hit, (string | undefined)[]] => [
      { key: `section:${s.id}`, label: s.name, at: at(s.id), where: placeAt(s.id) },
      [s.intro, ...(SECTION_WORDS[s.id] ?? []), ...(SECTION_NAMES[s.id]?.(state) ?? [])],
    ]),
    ...state.plugins.plugins.flatMap((p) => {
      // A backend's credentials are on its card in 引擎与平台, which 插件 leaves them to.
      const card = state.backend.backends.some((b) => b.plugin === p.id) ? 'engine' : 'plugins'
      const fields = [...p.settings.map((f) => ({ f, section: 'plugins' })), ...p.credentials.map((f) => ({ f, section: card }))]
      return fields
        .filter(({ section }) => byId.has(section))
        .map(({ f, section }): [Hit, (string | undefined)[]] => {
          const key = fieldId(p.id, f.key)
          // The plugin's page scrolls to the field and marks it; the card in 引擎与平台 is found by its plugin.
          const where = section === 'plugins' ? { ...placeAt(section, p.id), setting: key } : placeAt(section, p.id)
          // Named by its plugin, as several plugins ask for a field of one name, such as API 令牌.
          return [{ key, label: f.title, at: p.name, where }, [f.description, p.name]]
        })
    }),
    ...(holds(state, 'own') ? shareCard() : []).map((c): [Hit, string[]] => [
      { key: `card:${c.key}`, label: c.label, at: '导出', where: CANVAS, share: true },
      c.words,
    ]),
  ]
  const hits = found.filter(([h, words]) => has([h.label, ...words])).map(([h]) => h)
  const named = hits.filter((h) => has([h.label]))
  return [...named, ...hits.filter((h) => !named.includes(h))]
}

/** How many settings `sections` holds differ from their defaults, the shortcuts the user gave their own chords among them. */
export function modifiedCount(state: State, sections: readonly { id: string }[]): number {
  const held = new Set(sections.map((s) => s.id))
  const settings = Object.values(SETTINGS as Record<string, SettingDef>).filter(
    (d) => held.has(d.section) && showsRow(state, d) && d.modified?.(state),
  )
  return settings.length + (held.has('keys') ? Object.keys(state.preferences.keys).length : 0)
}
