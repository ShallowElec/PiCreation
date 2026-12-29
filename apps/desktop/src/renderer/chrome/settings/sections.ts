/**
 * The settings sections, in navigation order: the app's, a component file plus one entry here each, then the ones
 * plugins declare (`settingsSections`). Each belongs to one of the places beside the canvas (places/places.ts), which
 * builds its section list and pages from these alone.
 */
import { createElement, Fragment, useMemo, type ReactNode } from 'react'
import { pluginIconUrl, type Contribution } from '@picreation/kernel/shared/api'
import { contributionId } from '@picreation/kernel/shared/appContributions'
import type { Needs, Scope } from '@picreation/kernel/shared/auth'
import { listedCloudModels } from '@picreation/kernel/shared/models'
import { isSectionIcon } from '@picreation/plugin-api'
import { PluginImage, SECTION_ICON } from '../../icons'
import { stayed } from '../../modal'
import { jump, PLACE_NAMES, placeAt, sectionsAt, type Away } from '../../places/places'
import { useStore, type State, type Store } from '../../store'
import type { Tab } from '../../ui/inputs'
import { Agent } from './Agent'
import { CanvasInput } from './CanvasInput'
import { Devices } from './Devices'
import { DownloadList } from './Downloads'
import { Engines } from './Engine'
import { ExternalAgents } from './ExternalAgents'
import { General } from './General'
import { Keys } from './Keys'
import { Models } from './Models'
import { Motion } from './Motion'
import { Network } from './Network'
import { NewPictures } from './NewPictures'
import { DeclaredSection } from './pluginFields'
import { Members } from '../members/Members'
import { Queue } from '../members/Queue'
import { ServerSection } from '../members/ServerSection'
import { Sharing } from './Sharing'
import { SitesSection } from './SitesSection'

/**
 * The app's navigation groups, by what their sections are about: how the app behaves, which is all of settings, what
 * makes pictures, what extends it, and on a server its people and machine, which is all of 成员. A group only a
 * plugin's section names follows them.
 */
export const GROUPS = ['偏好设置', '生成', '扩展', '服务器']

export interface SectionDef {
  /** What `placeAt` names to open the section: bare for the app's own, `<plugin id>.<id>` for a plugin's. */
  id: string
  group: string
  name: string
  /** One sentence under the section's title. */
  intro: string
  /** The sentence instead for a page without `admin`, where the section shows only part of itself. */
  memberIntro?: string
  /** The sentence instead on a server's page (`session().server`), where what the section shows is the server's. */
  serverIntro?: string
  /** What the section shows; absent for the 插件 place's tabs, which it draws itself (`PluginsPlace`). */
  Component?: (props: { store: Store }) => ReactNode
  /** The plugin that declares it, for a plugin's own, which its page in 插件 shows. */
  plugin?: string
  /** For a plugin's own, the settings and credentials it shows, which the plugin's page leaves out of 其他设置. */
  fields?: readonly string[]
  /**
   * A scope the page must hold to see the section, or one of a list for a section with separately gated controls.
   * None for one that changes nothing, shown to every page.
   */
  needs?: Needs
  /** What it needs on a server instead, where what it shows is each person's own and not the machine's. */
  serverNeeds?: Extract<Scope, 'own' | 'admin'>
  /**
   * Shown to every page whose kernel runs on a server's worker (`serverState`) whatever it `needs`, as what it shows of
   * the worker is everyone's to see, read-only.
   */
  server?: true
  /** Shown only on a server (`session().server`), as what it shows is the gateway's; with `needs`, only to a page that holds it. */
  serverOnly?: true
  /** How many things it holds, for the badge on its tab in a place of tabs (places/places.ts `TABBED`); 0 shows none. */
  count?: (state: State) => number
  countTone?: Tab['countTone']
}

/**
 * The models the 模型库 lists: the library's, and those of each platform the person has a key for, each once, as the
 * platforms that offer one model share its id.
 */
const listedModels = ({ models, backend }: State) => models.models.length + new Set(listedCloudModels(backend).map((m) => m.id)).size

/** The downloads under way or waiting, a failed one too, as it waits for a retry. */
const openDownloads = ({ downloads }: State) => downloads.downloads.filter((d) => d.state !== 'done' && d.state !== 'cancelled').length

// A tuple type, so the first section, the fallback, exists without a check.
export const SECTIONS: [SectionDef, ...SectionDef[]] = [
  {
    id: 'general',
    group: '偏好设置',
    name: '通用',
    intro: '版本与软件更新、项目的存放位置，以及从其他设备访问这个画布。',
    // A server is reached through its gateway, so its page has no remote access to set (`General`).
    serverIntro: '版本与软件更新，以及项目的存放位置。',
    Component: General,
  },
  {
    id: 'canvas',
    group: '偏好设置',
    name: '画布与输入',
    intro: '鼠标与触控板在画布上的操作方式，以及小地图和 3D 视图的显示方式。',
    Component: CanvasInput,
    needs: 'own',
  },
  {
    id: 'motion',
    group: '偏好设置',
    name: '外观与动画',
    intro: '画布的显示内容，以及界面动画的速度与开关。',
    Component: Motion,
    needs: 'own',
  },
  {
    id: 'new',
    group: '偏好设置',
    name: '新图片默认值',
    intro: '在画布空白处双击新建图片时使用的默认参数。创建后，每张图片可单独修改。',
    Component: NewPictures,
    needs: 'own',
  },
  {
    id: 'keys',
    group: '偏好设置',
    name: '快捷键',
    intro: '画布与图片的常用操作。点击铅笔，再按下新的按键即可更改。',
    Component: Keys,
  },
  { id: 'network', group: '偏好设置', name: '网络', intro: '下载与联网请求的代理、速度和下载源。', Component: Network, needs: 'admin' },
  {
    id: 'agent',
    group: '偏好设置',
    name: 'Agent',
    intro: '小派的对话、记忆与技能。',
    Component: Agent,
    needs: ['own', 'edit'],
  },
  {
    id: 'devices',
    group: '偏好设置',
    name: '我的设备',
    intro: '用你的账号登录这台服务器的设备：查看、移除，或用配对码添加一台。',
    Component: Devices,
    needs: 'own',
    serverOnly: true,
  },
  {
    id: 'sharing',
    group: '偏好设置',
    name: '共享给成员',
    intro: '把当前项目共享给服务器上的其他人，可编辑或仅查看；共享后它会出现在对方的项目列表里。',
    Component: Sharing,
    needs: 'own',
    serverOnly: true,
  },
  {
    id: 'engine',
    group: '生成',
    name: PLACE_NAMES.engines,
    intro: '在本机运行模型的引擎、云端平台的密钥与花费，以及它们共用的运行环境。',
    serverIntro: '在服务器上运行模型的引擎、云端平台的密钥与花费，以及它们共用的运行环境。',
    memberIntro: '查看服务器的引擎和运行状态，管理自己的云端平台密钥与花费。',
    Component: Engines,
    // A person's cloud keys are their own; the machine's parts of the page show to `admin` only (`Engines`).
    needs: 'own',
  },
  {
    id: 'models',
    group: '生成',
    name: '模型',
    intro: '本机与云端平台的全部模型。导入只记录位置，不复制文件。',
    // On a server, the models are on it, not on the computer the page runs on.
    serverIntro: '服务器与云端平台的全部模型。导入只记录位置，不复制文件。',
    Component: Models,
    count: listedModels,
    needs: 'admin',
    // A member sees the server's models, which its owner manages, with what changes them greyed (`Models`).
    serverNeeds: 'own',
  },
  {
    id: 'sites',
    group: '生成',
    name: '获取模型',
    intro: '下载引擎推荐的模型，或在模型网站找模型、粘贴页面地址下载。',
    Component: SitesSection,
    needs: 'admin',
    // A member finds a model there and asks the server's owner for its download (`downloadModel`).
    serverNeeds: 'own',
  },
  {
    id: 'downloads',
    group: '生成',
    name: '下载队列',
    intro: '模型与引擎的下载任务。',
    Component: DownloadList,
    count: openDownloads,
    countTone: 'accent',
    needs: 'admin',
    server: true,
  },
  {
    id: 'plugins',
    group: '扩展',
    name: '插件',
    intro: '为 PiCreation 增加引擎、平台与功能。从插件目录一键安装。',
    needs: 'admin',
  },
  {
    id: 'catalog',
    group: '扩展',
    name: '插件目录',
    intro: '经过审查、可以安装的插件，以及已安装插件的新版本。',
    needs: 'admin',
  },
  {
    id: 'external-agents',
    group: '扩展',
    name: '外部 Agent',
    intro: '外部 Agent 以你授予的权限操作 PiCreation；每个 Agent 的模式决定哪些事先问你。',
    Component: ExternalAgents,
    needs: 'admin',
    // A server's agent tokens are each person's, for their own projects there (`agentTokens.*`).
    serverNeeds: 'own',
  },
  {
    id: 'members',
    group: '服务器',
    name: '成员',
    intro: '使用这台服务器的人：是否在线、设备、本月的显卡时长和占用的空间；邀请新成员。',
    Component: Members,
    needs: 'admin',
    serverOnly: true,
  },
  {
    id: 'queue',
    group: '服务器',
    name: '队列',
    intro: '所有人在服务器显卡上正在生成和排队的任务：取消其中一个，或暂停整个队列。',
    Component: Queue,
    needs: 'admin',
    serverOnly: true,
  },
  {
    id: 'server',
    group: '服务器',
    name: '服务器',
    intro: '服务器的磁盘、显卡费率、成员的下载和工作流要不要批准，以及无人使用的项目何时停止。',
    Component: ServerSection,
    needs: 'admin',
    serverOnly: true,
  },
]

type Sections = [SectionDef, ...SectionDef[]]

/** Where a page is: on a server (`session().server`), and on a kernel that runs on the server's worker (`serverState`). */
interface SectionsOn {
  server?: boolean
  worker?: boolean
}

/**
 * The app's sections and those of the plugins turned on; a plugin's shows the settings and credentials it names, then
 * the component of its page module it names, on the plugin's page; only those a token of `scopes` may see, by what
 * they need there (`serverNeeds` on a `server`), and on a `worker` those that show it; a `serverOnly` one only on a
 * `server`, whose gateway answers it with or without a worker.
 */
export function sectionsOf(entries: readonly Contribution[], scopes: readonly Scope[], on: SectionsOn = {}): Sections {
  const declared = entries.flatMap((e): SectionDef[] => {
    if (e.kind !== 'settingsSections' || !e.enabled) return []
    const { name, group, intro, icon, fields = [], component } = e.data
    const drawn =
      icon && (isSectionIcon(icon) ? createElement(SECTION_ICON[icon]) : createElement(PluginImage, { src: pluginIconUrl(e.plugin, icon) }))
    const Component = ({ store }: { store: Store }) =>
      createElement(DeclaredSection, {
        store,
        plugin: e.plugin,
        name,
        intro,
        fields,
        ...(drawn && { icon: drawn }),
        ...(component && { component }),
      })
    // A plugin's section shows its settings and credentials, which change the machine.
    return [{ id: contributionId(e), group, name, intro, Component, plugin: e.plugin, fields, needs: 'admin' }]
  })
  const [first, ...rest] = [...SECTIONS, ...declared].filter((s) => {
    const needs = (on.server && s.serverNeeds) || s.needs
    const allowed = !needs || (typeof needs === 'string' ? scopes.includes(needs) : needs.some((scope) => scopes.includes(scope)))
    return (allowed || (on.worker && s.server)) && (!s.serverOnly || on.server)
  })
  if (!first) throw new Error('no settings section is open to every page')
  return [first, ...rest]
}

/** The sections as the index has them now, for the page's token. */
export function useSections(store: Store): Sections {
  const { entries } = useStore(store, (s) => s.contributions)
  const scopes = useStore(store, (s) => s.principal.scopes)
  const server = useStore(store, (s) => s.server !== undefined)
  const worker = useStore(store, (s) => s.serverState !== undefined)
  return useMemo(() => sectionsOf(entries, scopes, { server, worker }), [entries, scopes, server, worker])
}

/** The navigation's groups: the app's, then any other a section names, in the order they come. */
export const groupsOf = (sections: readonly SectionDef[]): string[] => [...new Set([...GROUPS, ...sections.map((s) => s.group)])]

/** The places a message can name, each by its name; 服务器 and 活动 hold no sections, so they lead nowhere. */
const NAMED = (Object.entries(PLACE_NAMES) as [Away, string][]).filter(([place]) => place !== 'servers' && place !== 'activity')
const SEP = ' › '

/**
 * Where a message names a place or a section in it, as 「模型库」, 「模型库 › 下载队列」 or 「设置 › 网络」, with what is
 * between the brackets captured.
 */
const PATH = new RegExp(`「((?:${NAMED.map(([, name]) => name).join('|')})(?:${SEP}[^」]+)?)」`)

/**
 * Sections whose settings moved into the 引擎与平台 place, or that were renamed, which messages written before, a
 * plugin's too, still name. They open where the section is now and are shown under its name.
 */
const MOVED: Record<string, string> = { 引擎: 'engine', 运行环境: 'engine', 下载: 'downloads', 发现: 'sites' }

/**
 * The section a path between the brackets names: the one of the name after the place's, wherever it is now, or the
 * place's first when the path names only the place.
 */
function sectionOf(part: string, sections: Sections): SectionDef | undefined {
  const [head, ...rest] = part.split(SEP)
  const place = NAMED.find(([, name]) => name === head)?.[0]
  if (!place) return undefined
  const name = rest.join(SEP)
  if (!name) return sectionsAt({ place }, sections).current
  return sections.find((s) => s.name === name) ?? sections.find((s) => s.id === MOVED[name])
}

/**
 * Where `section` is, as a link says it: its place's name, followed by its own unless it is the one the place opens at.
 * A path written before the section moved, as 「设置 › 模型」 for what is now the 模型库, so reads as where it leads.
 */
function pathOf(section: SectionDef, sections: Sections): string {
  const { place } = placeAt(section.id)
  const name = PLACE_NAMES[place as Away]
  return place !== 'settings' && sectionsAt({ place }, sections).list[0]?.id === section.id ? name : `${name}${SEP}${section.name}`
}

/** The ids of the sections `text` leads to, as `SettingsText` links them. */
export const sectionsNamedIn = (text: string, sections: Sections): string[] =>
  text
    .split(PATH)
    .filter((_, i) => i % 2 === 1)
    .flatMap((part) => sectionOf(part, sections)?.id ?? [])

/**
 * `text` with each place or section it names as a link that opens the section, the app's or a plugin's, in the place
 * that holds it (`placeAt`), so the kernel's and the plugins' messages lead where they say without carrying links of
 * their own. A name no section has stays text. With `model`, the text is about that model, and the 模型库 opens searched
 * for it.
 */
export function SettingsText({ store, text, model }: { store: Store; text: string; model?: string | undefined }): ReactNode {
  const sections = useSections(store)
  // Split by a pattern with one group, what is between the brackets is every other part.
  const parts = text.split(PATH).map((part, i) => {
    if (i % 2 === 0) return part
    const found = sectionOf(part, sections)
    if (!found) return `「${part}」`
    const at = placeAt(found.id)
    const open = () => {
      // A page that shows something once, such as a token just made, is not left by a link in its own words either.
      if (stayed()) return
      jump(store, model !== undefined && found.id === 'models' ? { ...at, search: model } : at)
    }
    return createElement(Fragment, null, '「', createElement('button', { className: 'link', onClick: open }, pathOf(found, sections)), '」')
  })
  return createElement(Fragment, null, ...parts)
}
