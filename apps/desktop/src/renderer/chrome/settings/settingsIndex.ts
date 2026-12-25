/**
 * Every setting the settings place shows, by id: its words, which a search matches, and, where its default is known,
 * whether it differs from it and how it goes back. A section draws each row from here (`Setting` in primitives.tsx),
 * so the page, the search and the 已修改 filter cannot say different things. Search also finds the sections of every
 * place, by more words than their names, and each plugin's settings and credentials, which open the plugin.
 */
import type { AgentPreferences, AnimationId, Contribution, Preferences } from '@picreation/kernel/shared/api'
import type { Scope } from '@picreation/kernel/shared/auth'
import type { SettingRow } from '@picreation/kernel/shared/catalogue'
import type { NetSettings } from '@picreation/kernel/shared/models'
import { DEFAULT_NET, defaultPreferences, defaultSettings } from '@picreation/kernel/shared/prefs'
import { DEFAULT_BACKGROUND, saveBackground } from '../../background'
import * as act from '../../actions'
import { CANVAS, PLACE_NAMES, placeAt, type Where } from '../../places/places'
import { holds, type State, type Store } from '../../store'
import { loopback } from '../LanShare'

export interface SettingDef {
  section: string
  label: string
  note?: string
  /** Other words it is looked for by. */
  synonyms?: readonly string[]
  /** The action that changes it, and the fields it changes, which tell the catalogue of actions what it risks. */
  change: SettingRow['change']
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

function preference<K extends keyof Preferences>(key: K): Pick<SettingDef, 'change' | 'modified' | 'reset'> {
  return {
    change: { action: 'savePreferences', fields: [key] },
    modified: (s) => !same(s.preferences[key], preferred(s)[key]),
    reset: (store) => {
      const patch: Partial<Preferences> = {}
      patch[key] = preferred(store.state)[key]
      act.savePreferences(store, patch)
    },
  }
}

function agent(...keys: (keyof AgentPreferences)[]): Pick<SettingDef, 'change' | 'modified' | 'reset'> {
  return {
    change: { action: 'savePreferences', fields: keys.map((k) => `agent.${k}`) },
    modified: (s) => keys.some((k) => !same(s.preferences.agent[k], preferred(s).agent[k])),
    reset: (store) => {
      const start = preferred(store.state).agent
      const next = { ...store.state.preferences.agent, ...Object.fromEntries(keys.map((k) => [k, start[k]])) }
      act.savePreferences(store, { agent: next })
    },
  }
}

function net(...keys: (keyof NetSettings)[]): Pick<SettingDef, 'change' | 'modified' | 'reset'> {
  return {
    change: { action: 'saveNetSettings', fields: keys },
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

const ANIMATIONS: [AnimationId, string, string][] = [
  ['glide', '镜头移动', '缩放、定位以及打开或收起图片时，镜头平滑过渡。'],
  ['coast', '平移惯性', '拖动画布并松开后，画布沿原速度继续滑行一段距离。'],
  ['flight', '细节层抽出', '在 3D 视图中，细节层从堆叠中抽出与放回。'],
  ['develop', '画面显影', '新图片从星点噪声中逐渐显现。'],
  ['unfold', '面板展开', '导出与询问面板、Agent 输入框和小地图从原位展开与收起。'],
  ['place', '页面切换', '打开页面时画布滑开、页面从右侧滑入；切换分区时上下滑动。'],
  ['sparkle', '星光粒子', '界面元素移动时留下的细微光点。'],
]

/** The animations that can be turned off one by one, in the order their rows show. */
export const ANIMATION_IDS = ANIMATIONS.map(([id]) => id)

const animations = Object.fromEntries(
  ANIMATIONS.map(([id, label, note]): [string, SettingDef] => [
    `still.${id}`,
    {
      section: 'motion',
      label,
      note,
      synonyms: ['动画', '动效'],
      change: { action: 'savePreferences', fields: ['still'] },
      modified: (s) => s.preferences.still.includes(id),
      reset: (store) => act.savePreferences(store, { still: store.state.preferences.still.filter((x) => x !== id) }),
    },
  ]),
) as Record<`still.${AnimationId}`, SettingDef>

export const SETTINGS = {
  updateChannel: {
    section: 'general',
    label: '更新通道',
    note: '预览版每晚由最新代码生成，可提前获得新功能，但可能不稳定。',
    synonyms: ['版本', '预览版', '稳定版', 'nightly'],
    ...preference('updateChannel'),
  },
  autoUpdate: {
    section: 'general',
    label: '自动检查更新',
    note: '启动时及每隔数小时检查一次。',
    synonyms: ['更新', '升级'],
    ...preference('autoUpdate'),
  },
  remoteMachines: {
    section: 'general',
    label: '远程机器',
    note: '用自有或租用的 Linux 机器的显卡生成，在「引擎与平台」中添加。',
    synonyms: ['远程', 'SSH', '服务器', '租用', 'GPU'],
    ...preference('remoteMachines'),
  },
  projects: {
    section: 'general',
    label: '项目位置',
    note: '新项目放在这里，更改后可以把已有项目移过来。',
    synonyms: ['数据', '数据位置', '文件夹', '存储', '路径', '保存位置', '磁盘'],
    change: { action: 'moveProjects' },
  },
  modelsFolder: {
    section: 'general',
    label: '模型位置',
    note: '应用下载的模型放在这里，已下载的留在原处。',
    synonyms: ['数据', '数据位置', '文件夹', '存储', '下载', '路径', '磁盘'],
    change: { action: 'setDownloadFolder' },
  },
  wheel: {
    section: 'canvas',
    label: '鼠标滚轮行为',
    note: '触控板始终以双指滑动平移、双指捏合缩放；按住右键拖动始终平移画布。',
    synonyms: ['滚轮', '缩放', '平移', '鼠标', '触控板'],
    ...preference('wheel'),
  },
  minimap: {
    section: 'canvas',
    label: '小地图',
    note: '右下角的画布缩略图，可拖动平移、点击定位。选「自动」时，内容超出窗口才展开。',
    synonyms: ['缩略图', '导航'],
    ...preference('minimap'),
  },
  depthView: {
    section: 'canvas',
    label: '3D 视图',
    note: '历史结果在图片后方层叠排开；关闭后在图片上方排成一行。',
    synonyms: ['三维', '细节层', '聚焦', '卡片'],
    ...preference('depthView'),
  },
  sky: {
    section: 'motion',
    label: '画布背景',
    note: '选择纯色、图片或星空。图片只保存在当前设备，不随项目分享。',
    synonyms: ['背景', '星空', '星星', '壁纸', '图片', '颜色', '亮度'],
    change: { action: 'shell.saveDeviceBackground' },
    modified: (s) => !same(s.background, DEFAULT_BACKGROUND),
    reset: (store) => saveBackground(store, DEFAULT_BACKGROUND),
  },
  motion: {
    section: 'motion',
    label: '动画速度',
    note: '选「跟随系统」时，若系统要求减少动态效果，则关闭全部动画。',
    synonyms: ['动画', '减少动态效果', '速度'],
    ...preference('motion'),
  },
  ...animations,
  model: {
    section: 'new',
    label: '模型',
    note: '新图片使用的生成模型。',
    synonyms: ['默认模型'],
    change: { action: 'saveSettings', fields: ['model'] },
  },
  runsOn: {
    section: 'new',
    label: '运行于',
    note: '默认模型在哪里运行，和画布上「运行于」的选择相同。',
    synonyms: ['运行位置', '平台', '引擎'],
    change: { action: 'runOn' },
  },
  tier: {
    section: 'new',
    label: '质量',
    note: '质量越高，画面越精细，耗时也越长。',
    synonyms: ['画质', '档位'],
    change: { action: 'saveSettings', fields: ['tier'] },
  },
  size: {
    section: 'new',
    label: '图片尺寸',
    note: '宽 × 高，单位为像素。',
    synonyms: ['分辨率', '宽', '高', '比例'],
    change: { action: 'saveSettings', fields: ['width', 'height'] },
    modified: (s) => s.settings.width !== NEW.width || s.settings.height !== NEW.height,
    reset: (store) => act.saveSettings(store, { width: NEW.width, height: NEW.height }),
  },
  count: {
    section: 'new',
    label: '数量',
    note: '每次生成的图片数量。',
    synonyms: ['张数', '数量', '批量'],
    change: { action: 'saveSettings', fields: ['count'] },
    modified: (s) => s.settings.count !== NEW.count,
    reset: (store) => act.saveSettings(store, { count: NEW.count }),
  },
  proxy: {
    section: 'network',
    label: '代理服务器',
    note: '所有下载与联网请求经此代理，支持 HTTP 与 HTTPS 代理；留空则直接连接。',
    synonyms: ['代理', 'proxy', 'HTTP'],
    ...net('proxy'),
  },
  bandwidth: {
    section: 'network',
    label: '带宽限制',
    note: '所有下载共用的最高速度。',
    synonyms: ['限速', '速度', '下载'],
    ...net('bandwidth'),
  },
  parallel: { section: 'network', label: '同时下载', note: '同时进行的下载任务数。', synonyms: ['并发', '下载'], ...net('parallel') },
  mirrors: {
    section: 'network',
    label: '下载源',
    synonyms: ['镜像', '镜像站', '来源'],
    names: (s) => [...bringing(s, 'mirrors'), ...s.downloads.upstreams.flatMap((u) => [u.name, ...u.sources.map((x) => x.name)])],
    ...net('mirrors', 'picks'),
  },
  // A model belongs to its provider, so the provider goes back with its model.
  agentProvider: {
    section: 'agent',
    label: '提供商',
    note: '选自动时，使用第一个已登录的提供商。',
    synonyms: ['Agent', '登录'],
    names: (s) => agentProviders(s).map((p) => p.name),
    ...agent('provider', 'model'),
  },
  agentModel: {
    section: 'agent',
    label: '模型',
    synonyms: ['Agent', '对话模型'],
    names: (s) => agentProviders(s).flatMap((p) => [p.name, ...p.models]),
    ...agent('model'),
  },
  effort: {
    section: 'agent',
    label: '思考强度',
    note: '强度越高，回答越周全，耗时和花费也越多。',
    synonyms: ['Agent', '推理'],
    ...agent('effort'),
  },
  agentMode: {
    section: 'agent',
    label: '内置 Agent 的模式',
    synonyms: ['Agent', '权限', '全部审核', '自动', '全部放行'],
    change: { action: 'setAgentMode' },
  },
  newAgentMode: {
    section: 'external-agents',
    label: '新接入的 Agent',
    synonyms: ['模式', '权限', '全部审核', '自动'],
    ...preference('newAgentMode'),
  },
  turnCap: {
    section: 'external-agents',
    label: '每个任务最多',
    note: '同意一次花费后，这个任务还能花这么多，超出再问；内置 Agent 的模型花费到这么多就停下。「全部放行」不受限制。',
    synonyms: ['Agent', '花费', '预算', '美元', '每轮花费上限'],
    ...agent('turnCap'),
  },
  // Not settings but what 外部 Agent is for, which a search for its tokens is after.
  agentTokenNew: {
    section: 'external-agents',
    label: '新建访问令牌',
    note: '每个 Agent 客户端用一个访问令牌，便于分别撤销。',
    synonyms: ['MCP', 'Claude Code', 'Cursor', 'Codex', 'token'],
    change: { action: 'tokens.create' },
  },
  agentTokens: {
    section: 'external-agents',
    label: '已发出的令牌',
    note: '外部 Agent 的访问令牌和模式，可以随时更改或撤销。',
    synonyms: ['访问令牌', '撤销', 'MCP', 'token', '模式', '全部放行'],
    change: { action: 'devices' },
  },
  // Not a setting but where the app, its engines and its plugins say what went wrong, which a search for it is after.
  logs: {
    section: 'engine',
    label: '日志',
    note: 'PiCreation、各引擎和插件的运行记录与错误，可按来源筛选。',
    synonyms: ['错误', '报错', '出错', '排查', 'log', '引擎日志'],
    change: { action: 'logs' },
    scope: 'admin',
  },
  // The server's, whose defaults are the server's own, so none is marked 已修改.
  gpuRate: {
    section: 'server',
    label: '显卡费率',
    note: '成员每使用 1 小时显卡的费用，计入其预算；留空则免费。',
    synonyms: ['费用', '价格', 'GPU', '计费', '收费'],
    change: { action: 'setGpuRate' },
  },
  downloadsAnyone: {
    section: 'server',
    label: '免批准下载',
    note: '关闭时，成员下载模型要等你批准。',
    synonyms: ['下载', '批准', '审批', '模型'],
    change: { action: 'downloadsAnyone' },
  },
  carriedAnyone: {
    section: 'server',
    label: '免批准工作流',
    note: '关闭时，成员拖入的工作流要等你批准才能生成。',
    synonyms: ['工作流', 'ComfyUI', '拖入', '批准', '审批'],
    change: { action: 'carriedAnyone' },
  },
  idleProjects: {
    section: 'server',
    label: '空闲停止项目',
    note: '项目空闲超过此时长即停止，下次打开时重新启动。',
    synonyms: ['空闲', '无人使用', '分钟', '内存'],
    change: { action: 'server.saveSettings' },
  },
} satisfies Record<string, SettingDef>

export type SettingId = keyof typeof SETTINGS

/** Words beyond its name and intro that find a section, most of them for what moved out of settings to other places. */
const SECTION_WORDS: Readonly<Record<string, readonly string[]>> = {
  models: ['LoRA', 'VAE', 'checkpoint', '模型文件夹', '数据', '导入', '共用'],
  downloads: ['下载队列', '暂停', '继续'],
  sites: ['令牌', '访问令牌', 'token', '登录', '网站', '模型网站', '浏览器扩展', '模型页面'],
  engine: ['后端', '预算', '花费', '余额', '显卡', 'GPU', 'API 密钥', '密钥', 'key', '云端平台'],
  plugins: ['安装', '停用'],
  'external-agents': ['MCP', '令牌', 'SKILL.md'],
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
      byId.has(d.section) && (!d.scope || holds(state, d.scope))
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
  const settings = Object.values(SETTINGS as Record<string, SettingDef>).filter((d) => held.has(d.section) && d.modified?.(state))
  return settings.length + (held.has('keys') ? Object.keys(state.preferences.keys).length : 0)
}
