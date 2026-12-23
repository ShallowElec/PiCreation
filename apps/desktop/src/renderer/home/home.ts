/**
 * Pure state helpers for the independent Projects Home page: deciding whether a page load lands on the home page or
 * straight on the canvas, merging live state of the open project into `listProjects()` summaries, filtering, sorting,
 * picking real thumbnail addresses and saying when a project was last changed.
 */
import type { ProjectDocument } from '@picreation/core'
import { libraryThumbUrl, thumbUrl, type ProjectSummary } from '@picreation/kernel/shared/api'
import type { Scope } from '@picreation/kernel/shared/auth'
import type { PrincipalInfo } from '@picreation/kernel/shared/auth'
import { UNTITLED } from '@picreation/kernel/shared/calls/project'
import { filmSummary, miniatureOf } from '@picreation/kernel/shared/miniature'
import type { ThumbWidth } from '@picreation/kernel/shared/thumbs'
import type { State } from '../store'

const hasScope = (state: Pick<State, 'principal'>, scope: Scope): boolean => state.principal.scopes.includes(scope)

/** Whether `pathname` addresses a specific project page on a server (`/p/<16-hex>/`). */
const isExplicitProjectPath = (pathname: string): boolean => /\/p\/[0-9a-f]{16}\//.test(pathname)

interface StartOptions {
  pathname: string
  imported: boolean
  switched: boolean
}

/**
 * Whether a freshly connected page lands on the independent Projects Home page.
 *
 * Goes straight to the canvas for: restricted/view-only tokens (`!own` or `!edit`), server pages or explicit `/p/<id>/`
 * routes, freshly imported bundles or sample boards, and reloads triggered by switching, opening or creating a project.
 * Not where that was to delete the one before (`State.toRemove`), which the home page does, nor where another window did
 * it while this one showed the home page.
 * First-run setup is left to the canvas once an empty project is opened or created.
 */
export function shouldStartOnHome(
  state: Pick<State, 'principal' | 'server' | 'toRemove'>,
  { pathname, imported, switched }: StartOptions,
): boolean {
  if (!hasScope(state, 'own') || !hasScope(state, 'edit')) return false
  if (state.toRemove) return true
  if (state.server !== undefined || isExplicitProjectPath(pathname)) return false
  if (imported || switched) return false
  return true
}

/**
 * Merges the live open project's name, picture miniature and film into the summaries from `listProjects()`, and orders
 * recently opened projects first (open project first when unlisted), then by last modified time descending.
 */
export function mergeCurrentProject(
  summaries: readonly ProjectSummary[],
  project: State['project'],
  doc: ProjectDocument,
): ProjectSummary[] {
  const live = { ...miniatureOf(Object.values(doc.nodes)), ...filmSummary(doc.nodes) }
  let found = false
  const merged = summaries.map((item) => {
    if (item.dir !== project.dir) return item.open ? { ...item, open: false } : item
    found = true
    return {
      ...item,
      dir: project.dir,
      // Named in another window, it still goes by the name the app gave it here.
      name: UNTITLED.test(project.name) ? item.name : project.name,
      open: true,
      ...live,
    }
  })
  if (!found && project.dir) {
    merged.unshift({
      key: '',
      dir: project.dir,
      name: project.name,
      modified: 0,
      opened: 0,
      bytes: 0,
      format: 0,
      open: true,
      ...live,
    })
  }
  return merged.sort((a, b) => {
    if (a.open !== b.open) return a.open ? -1 : 1
    const ao = a.opened ?? Infinity
    const bo = b.opened ?? Infinity
    if (ao !== bo) return ao - bo
    return b.modified - a.modified
  })
}

/**
 * Whether `listed`, a project as the kernel lists it, is the open one, `project`, and nothing yet: in the projects
 * folder and there, the person's own and shared with no one, still under the name the app gave it, with nothing in its
 * document `doc` and no files. It is what 新建项目 would make, so that enters it, and it is not on the page.
 */
export const isBlank = (listed: ProjectSummary, project: State['project'], doc: ProjectDocument): boolean =>
  listed.dir === project.dir &&
  !listed.elsewhere &&
  !listed.missing &&
  listed.problem === undefined &&
  !listed.owner &&
  !listed.shared &&
  UNTITLED.test(listed.name) &&
  UNTITLED.test(project.name) &&
  listed.bytes === 0 &&
  Object.keys(doc.nodes).length === 0

export type ProjectScope = 'all' | 'mine' | 'shared'

export type HomeOrganization = {
  favorites: string[]
  archived: string[]
  groups: Record<string, string[]>
}

export type HomeScope = ProjectScope | 'favorites' | 'series' | 'archived' | `group:${string}`

const EMPTY_ORGANIZATION: HomeOrganization = { favorites: [], archived: [], groups: {} }

/** How long a group's name may be. */
export const GROUP_NAME_LENGTH = 40

/** A local-only key. It contains an account or device id and a server label, never project text or credentials. */
export function homeOrganizationKey(principal: Pick<PrincipalInfo, 'account' | 'id'>, server?: { name: string }): string {
  return `picreation.home.organization.${encodeURIComponent(server?.name ?? 'local')}.${encodeURIComponent(principal.account ?? principal.id)}`
}

/** A library key survives a renamed folder. Local projects without one use their complete path only on this device. */
export function homeProjectKey(project: Pick<ProjectSummary, 'key' | 'dir'>): string {
  return project.key ? `key:${project.key}` : `dir:${project.dir}`
}

function validOrganization(value: unknown): HomeOrganization {
  if (!value || typeof value !== 'object') return EMPTY_ORGANIZATION
  const record = value as Partial<HomeOrganization>
  const ids = (items: unknown): string[] =>
    Array.isArray(items) ? [...new Set(items.filter((item): item is string => typeof item === 'string' && item.length > 0))] : []
  const groups: Record<string, string[]> = {}
  if (record.groups && typeof record.groups === 'object')
    for (const [name, members] of Object.entries(record.groups)) {
      const clean = name.trim().slice(0, GROUP_NAME_LENGTH)
      if (clean) groups[clean] = ids(members)
    }
  return { favorites: ids(record.favorites), archived: ids(record.archived), groups }
}

function browserStorage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

/** Reads organization state from this person's browser only. Projects and shares never receive it. */
export function readHomeOrganization(key: string): HomeOrganization {
  try {
    const text = browserStorage()?.getItem(key)
    return text ? validOrganization(JSON.parse(text)) : EMPTY_ORGANIZATION
  } catch {
    return EMPTY_ORGANIZATION
  }
}

export function writeHomeOrganization(key: string, organization: HomeOrganization): void {
  try {
    browserStorage()?.setItem(key, JSON.stringify(validOrganization(organization)))
  } catch {
    // Local browser storage may be disabled. The open page retains its organization choices.
  }
}

const includes = (items: readonly string[], item: string) => items.includes(item)
const without = (items: readonly string[], item: string) => items.filter((entry) => entry !== item)

export function toggleFavorite(organization: HomeOrganization, key: string): HomeOrganization {
  return {
    ...organization,
    favorites: includes(organization.favorites, key) ? without(organization.favorites, key) : [...organization.favorites, key],
  }
}

export function toggleArchived(organization: HomeOrganization, key: string): HomeOrganization {
  return {
    ...organization,
    archived: includes(organization.archived, key) ? without(organization.archived, key) : [...organization.archived, key],
  }
}

/** Moves a project into the group `name`, made for it unless there is one of that name, in whatever case. */
export function addHomeGroup(organization: HomeOrganization, name: string, key: string): HomeOrganization {
  const clean = name.trim()
  if (!clean) return organization
  const there = Object.keys(organization.groups).find((group) => group.localeCompare(clean, 'zh-CN', { sensitivity: 'accent' }) === 0)
  if (there !== undefined) return setHomeGroup(organization, key, there)
  return setHomeGroup({ ...organization, groups: { ...organization.groups, [clean]: [] } }, key, clean)
}

export function removeHomeGroup(organization: HomeOrganization, name: string): HomeOrganization {
  if (!(name in organization.groups)) return organization
  const { [name]: _removed, ...groups } = organization.groups
  return { ...organization, groups }
}

/** A project belongs to at most one named group, so moving it is clear and reversible. */
export function setHomeGroup(organization: HomeOrganization, key: string, name?: string): HomeOrganization {
  const groups = Object.fromEntries(Object.entries(organization.groups).map(([group, members]) => [group, without(members, key)]))
  if (name && groups[name]) groups[name] = [...groups[name], key]
  return { ...organization, groups }
}

/** Gives the star, archive and group of the project kept as `from` to `to`, its key since its folder is another. */
export function moveHomeProject(organization: HomeOrganization, from: string, to: string): HomeOrganization {
  const follow = (keys: readonly string[]) => keys.map((key) => (key === from ? to : key))
  const group = homeGroups(organization).find((name) => includes(organization.groups[name] ?? [], from))
  const grouped = group === undefined ? organization : setHomeGroup(setHomeGroup(organization, from), to, group)
  return { ...grouped, favorites: follow(organization.favorites), archived: follow(organization.archived) }
}

/**
 * Takes the star, archive and group of `project`, deleted, off what is kept under `key`: a new project may get its
 * folder, which they go by. What it returns puts them back, for 撤销.
 */
export function dropHomeProject(key: string, project: Pick<ProjectSummary, 'key' | 'dir'>): () => void {
  const id = homeProjectKey(project)
  const had = readHomeOrganization(key)
  const group = homeGroups(had).find((name) => includes(had.groups[name] ?? [], id))
  writeHomeOrganization(key, {
    ...setHomeGroup(had, id),
    favorites: without(had.favorites, id),
    archived: without(had.archived, id),
  })
  return () => {
    const now = readHomeOrganization(key)
    const back = (before: readonly string[], after: string[]) => (includes(before, id) ? [...after, id] : after)
    writeHomeOrganization(key, {
      ...setHomeGroup(now, id, group),
      favorites: back(had.favorites, now.favorites),
      archived: back(had.archived, now.archived),
    })
  }
}

/** Filters ordinary project scope first, then this person's local favorite, archive or named-group view. */
export function filterOrganizedProjects(
  summaries: readonly ProjectSummary[],
  query: string,
  scope: HomeScope,
  organization: HomeOrganization,
): ProjectSummary[] {
  const baseScope: ProjectScope = scope === 'mine' || scope === 'shared' ? scope : 'all'
  return filterProjects(summaries, query, baseScope).filter((project) => {
    const key = homeProjectKey(project)
    const archived = includes(organization.archived, key)
    if (scope === 'archived') return archived
    if (scope === 'favorites') return !archived && includes(organization.favorites, key)
    if (scope === 'series') return !archived && project.episodes !== undefined
    if (scope.startsWith('group:')) return !archived && includes(organization.groups[scope.slice(6)] ?? [], key)
    return !archived
  })
}

/** The person's groups by name. */
export const homeGroups = (organization: HomeOrganization): string[] =>
  Object.keys(organization.groups).sort((left, right) => left.localeCompare(right, 'zh-CN'))

/** The filters after 全部, each only once it holds something. Without a project shared with them all are the person's own. */
export function homeFilters(projects: readonly ProjectSummary[], organization: HomeOrganization): { scope: HomeScope; label: string }[] {
  const filters: { scope: HomeScope; label: string }[] = [
    ...(projects.some((p) => p.owner)
      ? ([
          { scope: 'mine', label: '我的' },
          { scope: 'shared', label: '共享给我' },
        ] as const)
      : []),
    { scope: 'favorites', label: '收藏' },
    { scope: 'series', label: '系列' },
    { scope: 'archived', label: '归档' },
    ...homeGroups(organization).map((name) => ({ scope: `group:${name}` as const, label: name })),
  ]
  return filters.filter(({ scope }) => filterOrganizedProjects(projects, '', scope, organization).length > 0)
}

export const HOME_SORTS = [
  { sort: 'opened', label: '最近打开' },
  { sort: 'name', label: '名称' },
  { sort: 'created', label: '创建时间' },
] as const
export type HomeSort = (typeof HOME_SORTS)[number]['sort']

/**
 * `projects`, which come in the order they were last opened, in the order of `sort`: by name, or the newest first. In
 * each, those whose folder is gone come after the ones that can be opened.
 */
export function sortProjects(projects: readonly ProjectSummary[], sort: HomeSort): ProjectSummary[] {
  return projects.toSorted((a, b) => {
    const gone = Number(!!a.missing) - Number(!!b.missing)
    if (gone) return gone
    if (sort === 'name') return a.name.localeCompare(b.name, 'zh-CN', { numeric: true })
    return sort === 'created' ? (b.created ?? 0) - (a.created ?? 0) : 0
  })
}

/** Filters projects by scope and trimmed case-insensitive query against the project name or owner name. */
export function filterProjects(summaries: readonly ProjectSummary[], query: string, scope: ProjectScope): ProjectSummary[] {
  const q = query.trim().toLowerCase()
  return summaries.filter((p) => {
    if (scope === 'mine' && p.owner) return false
    if (scope === 'shared' && !p.owner) return false
    if (!q) return true
    return p.name.toLowerCase().includes(q) || (p.owner?.toLowerCase().includes(q) ?? false)
  })
}

/** The address of the picture on a project's card, `width` pixels wide; null for a project without one. */
export function coverThumbUrl(
  project: Pick<ProjectSummary, 'open' | 'key' | 'missing' | 'problem' | 'cover'>,
  width: ThumbWidth,
): string | null {
  if (project.missing || project.problem || !project.cover) return null
  return project.open ? thumbUrl(project.cover, width) : libraryThumbUrl(project.key, project.cover, width)
}

const TIME = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })

/** When something last changed, as a card says it: the time only today, the year only of another year. */
export function changedText(changed: number, now = new Date()): string {
  const at = new Date(changed)
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  if (at.toDateString() === now.toDateString()) return `今天 ${TIME.format(at)}`
  if (at.toDateString() === yesterday.toDateString()) return '昨天'
  const day = `${at.getMonth() + 1} 月 ${at.getDate()} 日`
  return at.getFullYear() === now.getFullYear() ? day : `${at.getFullYear()} 年 ${day}`
}
