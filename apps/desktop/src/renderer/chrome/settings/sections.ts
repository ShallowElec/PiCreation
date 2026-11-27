/**
 * The settings sections, in navigation order: the app's, a component file plus one entry here each, then the ones
 * plugins declare (`settingsSections`). Each belongs to one of the places beside the canvas (places/places.ts), which
 * builds its section list and pages from these alone.
 */
import { createElement, Fragment, useMemo, type ReactNode } from 'react'
import type { Contribution } from '@picreation/kernel/shared/api'
import { contributionId } from '@picreation/kernel/shared/appContributions'
import { placeAt } from '../../places/places'
import { PluginMount } from '../../plugins/PluginMount'
import { shell } from '../../shell'
import { holds, useStore, type Store } from '../../store'
import { About } from './About'
import { Agent } from './Agent'
import { ComponentList } from './Components'
import { DownloadList } from './Downloads'
import { Engine } from './Engine'
import { ExternalAgents } from './ExternalAgents'
import { General } from './General'
import { Keys } from './Keys'
import { Models } from './Models'
import { Motion } from './Motion'
import { NewPictures } from './NewPictures'
import { PluginSection } from './pluginFields'
import { PluginList } from './Plugins'
import { Remote } from './Remote'
import { ShareList } from './Shares'
import { SitesSection } from './SitesSection'
import { Storage } from './Storage'

/**
 * The app's navigation groups, by what their sections are about: how the app behaves, what makes pictures, what
 * extends it, and the app itself. A group only a plugin's section names follows them.
 */
export const GROUPS = ['偏好设置', '生成', '扩展', '应用']

export interface SectionDef {
  /** What `placeAt` names to open the section: bare for the app's own, `<plugin id>.<id>` for a plugin's. */
  id: string
  group: string
  name: string
  /** One sentence under the section's title. */
  intro: string
  Component: (props: { store: Store }) => ReactNode
  /** Shown to a page whose token may not `manage` too, as it changes nothing; the others save through calls that need it. */
  anyone?: true
}

// A tuple type, so the first section, the fallback, exists without a check.
export const SECTIONS: [SectionDef, ...SectionDef[]] = [
  { id: 'general', group: '偏好设置', name: '通用', intro: '画布的基本操作方式与图片详情的显示方式。', Component: General },
  { id: 'motion', group: '偏好设置', name: '外观与动画', intro: '画布的显示内容，以及界面动画的速度与开关。', Component: Motion },
  {
    id: 'new',
    group: '偏好设置',
    name: '新建图片',
    intro: '在画布空白处双击新建图片时使用的默认参数。创建后，每张图片可单独修改。',
    Component: NewPictures,
  },
  { id: 'keys', group: '偏好设置', name: '快捷键', intro: '画布与图片的常用操作。', Component: Keys, anyone: true },
  {
    id: 'engine',
    group: '生成',
    name: '引擎',
    intro: '用于生成图片和视频的后端与推理引擎、后端的账户，以及花费与预算。',
    Component: Engine,
  },
  {
    id: 'models',
    group: '生成',
    name: '模型',
    intro: '本机的全部模型：应用下载的、导入的，以及与其他工具共用的文件夹中的。相同的文件只列出一次，导入的文件不会被复制。',
    Component: Models,
  },
  { id: 'downloads', group: '生成', name: '下载', intro: '模型与引擎的下载任务，以及下载使用的网络设置。', Component: DownloadList },
  {
    id: 'sites',
    group: '生成',
    name: '网站',
    intro: '下载模型的网站：读取受限或私有模型所用的 API 令牌，以及清除登录。令牌只发送给对应的网站。',
    Component: SitesSection,
  },
  {
    id: 'components',
    group: '生成',
    name: '运行环境',
    intro:
      '插件所需的运行环境由此统一提供：优先使用本机已安装的版本，缺失时才下载。下载内容仅保存在 PiCreation 的数据文件夹中，不修改系统。',
    Component: ComponentList,
  },
  {
    id: 'agent',
    group: '扩展',
    name: 'Agent',
    intro: '内置 Agent 登录的模型提供方、使用的模型、思考强度，以及每轮的花费上限。',
    Component: Agent,
  },
  {
    id: 'plugins',
    group: '扩展',
    name: '插件',
    intro: '为 PiCreation 增加后端、引擎与功能。从插件目录安装，确认它要用的权限后运行。',
    Component: PluginList,
  },
  {
    id: 'external-agents',
    group: '扩展',
    name: '外部 Agent',
    intro: '外部 Agent 以你授予的权限操作画布；删除和超出额度的花费总要你在这里确认。',
    Component: ExternalAgents,
  },
  { id: 'storage', group: '应用', name: '存储', intro: '项目文件的存放位置。', Component: Storage },
  {
    id: 'shares',
    group: '应用',
    name: '分享',
    intro: '当前项目通过只读链接分享的图片：访问次数、每张图收到的喜欢，以及复制或撤销链接。',
    Component: ShareList,
  },
  {
    id: 'remote',
    group: '应用',
    name: '远程访问',
    intro: '让同一网络中的手机、平板或另一台电脑打开这个画布：开启访问，再用一次性的配对码连接每台设备。',
    Component: Remote,
  },
  {
    id: 'about',
    group: '应用',
    // In a browser there is no app to update, only the kernel it talks to.
    ...(shell ? { name: '关于与更新', intro: '版本信息与软件更新。' } : { name: '关于', intro: '版本信息。' }),
    Component: About,
    anyone: true,
  },
]

type Sections = [SectionDef, ...SectionDef[]]

/**
 * The app's sections and those of the plugins turned on; a plugin's shows the settings and credentials it names, then
 * the component of its page module it names. Without `manage`, only those `anyone` may see.
 */
export function sectionsOf(entries: readonly Contribution[], manage: boolean): Sections {
  const declared = entries.flatMap((e): SectionDef[] => {
    if (e.kind !== 'settingsSections' || !e.enabled) return []
    const { name, group, intro, fields = [], component } = e.data
    const Component = ({ store }: { store: Store }) =>
      createElement(
        Fragment,
        null,
        createElement(PluginSection, { store, plugin: e.plugin, fields }),
        component && createElement(PluginMount, { store, plugin: e.plugin, component }),
      )
    return [{ id: contributionId(e), group, name, intro, Component }]
  })
  const [first, ...rest] = [...SECTIONS, ...declared].filter((s) => manage || s.anyone)
  if (!first) throw new Error('no settings section is open to every page')
  return [first, ...rest]
}

/** The sections as the index has them now, for the page's token. */
export function useSections(store: Store): Sections {
  const { entries } = useStore(store, (s) => s.contributions)
  const manage = useStore(store, (s) => holds(s, 'manage'))
  return useMemo(() => sectionsOf(entries, manage), [entries, manage])
}

/** The navigation's groups: the app's, then any other a section names, in the order they come. */
export const groupsOf = (sections: readonly SectionDef[]): string[] => [...new Set([...GROUPS, ...sections.map((s) => s.group)])]

/** A settings path as a message names it, 「设置 › 引擎」, with the section's name captured. */
const PATH = /「设置 › ([^」]+)」/

/**
 * `text` with each settings path it names as a link that opens the section of that name, the app's or a plugin's, in
 * the place that holds it (`placeAt`), so the kernel's and the plugins' messages lead where they say without carrying
 * links of their own. A name no section has stays text.
 */
export function SettingsText({ store, text }: { store: Store; text: string }): ReactNode {
  const sections = useSections(store)
  // Split by a pattern with one group, the names are every other part.
  const parts = text.split(PATH).map((part, i) => {
    if (i % 2 === 0) return part
    const section = sections.find((s) => s.name === part)
    if (!section) return `「设置 › ${part}」`
    const open = () => store.set({ place: placeAt(section.id) })
    return createElement(Fragment, null, '「', createElement('button', { className: 'link', onClick: open }, `设置 › ${part}`), '」')
  })
  return createElement(Fragment, null, ...parts)
}
