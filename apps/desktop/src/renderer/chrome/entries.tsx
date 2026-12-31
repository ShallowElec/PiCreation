/**
 * What the sidebar holds (Sidebar.tsx): the project page, each place beside the canvas and an update waiting to be
 * installed, in one order everywhere, with what about each must not be missed: downloads under way or failed, the log's
 * new errors, a plugin an agent wrote that needs repair, requests that wait for a server's owner, a server that cannot be
 * reached. In a project, where the sidebar is closed, ☰ says the same (`useMenuNews`).
 */
import type { ReactNode } from 'react'
import { contributionId, type AppCommand } from '@picreation/kernel/shared/appContributions'
import { runnableModels } from '@picreation/kernel/shared/image'
import * as act from '../actions'
import { visibleAsks } from '../ask/asks'
import { client } from '../bridge'
import * as icon from '../icons'
import { goTo } from '../pages'
import { openPlace, PLACE_NAMES, placeAt, type Away } from '../places/places'
import { useKeyOf, useMenu } from '../registry'
import { backToLocal, servers, shell } from '../shell'
import { holds, useStore, type Store } from '../store'
import { homeOf } from './homes'
import { useServerTrouble } from './servers/Servers'
import { ENGINE_LOGS } from './settings/Engine'

export interface Entry {
  key: string
  name: string
  icon: ReactNode
  /** What about it the person should know, after its name. */
  news?: string | undefined
  mark?: string | undefined
  /** The mark says something failed. */
  bad?: boolean
  /** ☰ leaves it to the entry: the canvas says it too, where it matters. */
  quiet?: boolean
  /** Its name with the key that opens it. */
  tip?: string | undefined
  current: boolean
  open(): void
}

/** Settings come last; what is not named here, before them. */
const ORDER = ['home', 'models', 'engines', 'plugins', 'activity', 'members', 'servers']
const rank = ({ key }: Entry) => (key === 'settings' ? ORDER.length + 1 : ORDER.includes(key) ? ORDER.indexOf(key) : ORDER.length)

const ICONS: Record<Away, ReactNode> = {
  models: <icon.Models />,
  engines: <icon.Engine />,
  plugins: <icon.Plugin />,
  activity: <icon.Activity />,
  members: <icon.People />,
  servers: <icon.Machine />,
  settings: <icon.Settings />,
}

type News = Pick<Entry, 'news' | 'mark' | 'bad' | 'quiet'> & { at?: () => void }

/** What each place has to say, and where it opens then, if not where it was left. */
function usePlaceNews(store: Store): Partial<Record<Away, News | false>> {
  const downloads = useStore(store, (s) => s.downloads.downloads)
  const downloading = downloads.filter((d) => d.state === 'queued' || d.state === 'running' || d.state === 'verifying').length
  const stalled = downloads.some((d) => d.state === 'failed')
  // While the backends are starting none is known to be unable to run; while the canvas shows the ways to start, they say so.
  const noBackend = useStore(store, (s) => !s.backend.starting && !s.firstRun && !runnableModels(s.backend).length)
  const errors = useStore(store, (s) => s.unseenLogs)
  const repair = useStore(store, (s) => s.plugins.plugins.some((p) => p.repair))
  // Downloads and dropped workflows members asked for, which only the owner may decide.
  const waiting = useStore(store, (s) => (holds(s, 'admin') ? (s.serverState?.view?.waiting ?? 0) : 0))
  const lostServer = useServerTrouble(store)
  return {
    models: (downloading > 0 || stalled) && {
      news: downloading ? `${downloading} 项下载中` : '有下载失败',
      mark: downloading ? String(downloading) : '!',
      bad: stalled,
      at: () => store.set({ place: placeAt('downloads') }),
    },
    engines: errors
      ? {
          news: `${errors} 个新错误`,
          mark: errors > 99 ? '99+' : String(errors),
          at: () => store.set({ place: ENGINE_LOGS }),
        }
      : noBackend && { news: '没有可用的引擎或平台', mark: '!', quiet: true },
    plugins: repair && { news: '有插件需要处理', mark: '!' },
    members: waiting > 0 && { news: `${waiting} 个请求等待批准`, mark: String(waiting) },
    servers: !!lostServer && { news: '无法连接上次的服务器', mark: '!', bad: true },
  }
}

export function useEntries(store: Store): Entry[] {
  const place = useStore(store, (s) => s.place.place)
  const home = useStore(store, (s) => s.home)
  const mayOwn = useStore(store, (s) => holds(s, 'own'))
  const onServer = useStore(store, (s) => s.server !== undefined)
  const updates = useStore(store, (s) => s.updates)
  const news = usePlaceNews(store)
  const homeKey = useKeyOf(store)('library')
  const entries = useMenu(store, 'star.row').flatMap((command): Entry[] => {
    const id = contributionId(command)
    if (homeOf(id) !== 'places') return []
    const key = id as Away & AppCommand
    // A server's owner's alone, and the desktop app's alone, whose window can move between this machine and servers.
    if ((key === 'members' && !onServer) || (key === 'servers' && !servers && !backToLocal)) return []
    const { at, ...said } = news[key] || {}
    return [
      {
        key,
        name: PLACE_NAMES[key],
        icon: ICONS[key],
        ...said,
        current: place === key,
        open: at ?? (() => openPlace(store, key)),
      },
    ]
  })
  if (mayOwn)
    entries.push({
      key: 'home',
      name: '首页',
      icon: <icon.Home />,
      tip: homeKey ? `首页 ${homeKey}` : undefined,
      current: home && place === 'canvas',
      open: () => {
        if (home && place === 'canvas') document.querySelector('.home-scroll')?.scrollTo({ top: 0 })
        else goTo(store, { home: true })
      },
    })
  if (updates.state === 'ready' && shell)
    entries.push({
      key: 'update',
      name: updates.rollback ? '回退' : '更新',
      icon: <icon.Again />,
      news: `${updates.rollback ? '重启并回退到' : '重启并更新到'} ${updates.version}`,
      mark: '新',
      current: false,
      open: () => void shell?.installUpdate().catch(act.failed),
    })
  return entries.sort((a, b) => rank(a) - rank(b))
}

/** What ☰ says while the sidebar is closed: a question that waits for an answer first, then what its entries say. */
export function useMenuNews(store: Store): { said: string[]; bad: boolean } {
  const asking = useStore(store, (s) => visibleAsks(s.asks, client).length > 0)
  const telling = useEntries(store).filter((entry) => entry.news && !entry.quiet)
  return {
    said: [...(asking ? ['有询问等待回答'] : []), ...telling.map(({ name, news }) => `${name}：${news}`)],
    bad: telling.some((entry) => entry.bad),
  }
}
