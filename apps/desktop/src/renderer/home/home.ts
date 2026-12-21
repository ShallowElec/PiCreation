/**
 * Pure state helpers for the independent Projects Home page: deciding whether a page load lands on the home page or
 * straight on the canvas, merging live state of the open project into `listProjects()` summaries, filtering and
 * picking real thumbnail addresses.
 */
import type { ProjectDocument } from '@picreation/core'
import { libraryThumbUrl, thumbUrl, type ProjectSummary } from '@picreation/kernel/shared/api'
import type { Scope } from '@picreation/kernel/shared/auth'
import { miniatureOf } from '@picreation/kernel/shared/miniature'
import type { ThumbWidth } from '@picreation/kernel/shared/thumbs'
import type { State } from '../store'

const hasScope = (state: Pick<State, 'principal'>, scope: Scope): boolean => state.principal.scopes.includes(scope)

/** Valid thumbnail width from `THUMB_WIDTHS` crisp enough for wide 16:9 home covers without pulling full originals. */
const COVER_WIDTH: ThumbWidth = 512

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
 * First-run setup is left to the canvas once an empty project is opened or created.
 */
export function shouldStartOnHome(state: Pick<State, 'principal' | 'server'>, { pathname, imported, switched }: StartOptions): boolean {
  if (!hasScope(state, 'own') || !hasScope(state, 'edit')) return false
  if (state.server !== undefined || isExplicitProjectPath(pathname)) return false
  if (imported || switched) return false
  return true
}

/**
 * Merges the live open project's name and picture miniature into the summaries from `listProjects()`, and orders
 * recently opened projects first (open project first when unlisted), then by last modified time descending.
 */
export function mergeCurrentProject(
  summaries: readonly ProjectSummary[],
  project: State['project'],
  doc: ProjectDocument,
): ProjectSummary[] {
  const live = miniatureOf(Object.values(doc.nodes))
  let found = false
  const merged = summaries.map((item) => {
    if (item.dir !== project.dir) return item.open ? { ...item, open: false } : item
    found = true
    return {
      ...item,
      dir: project.dir,
      name: project.name,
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

export type ProjectScope = 'all' | 'mine' | 'shared'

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

/** Returns the lead 16:9 thumbnail URL for a project card, or null when the project has no rendered thumbnails yet. */
export function coverThumbUrl(project: Pick<ProjectSummary, 'open' | 'key' | 'missing' | 'problem' | 'layout'>): string | null {
  if (project.missing || project.problem) return null
  const first = project.layout.find((item) => item.thumb !== null)?.thumb
  if (!first) return null
  return project.open ? thumbUrl(first, COVER_WIDTH) : libraryThumbUrl(project.key, first, COVER_WIDTH)
}

/** Balanced grid modifier for small project counts so wide screens avoid a single row above empty space. */
export function gridBalanceClass(count: number): 'few-12' | 'few-3' | 'few-4' | 'few-5' | 'many' {
  if (count <= 2) return 'few-12'
  if (count === 3) return 'few-3'
  if (count === 4) return 'few-4'
  if (count === 5) return 'few-5'
  return 'many'
}
