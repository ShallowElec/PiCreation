/** The entries 活动 has read: the open project's and the person's own settings', kept up as more is done. */
import type { ActivityNews, ActivityPage, ActivityView } from '@picreation/kernel/shared/activity'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { failed } from '../actions'
import { api } from '../bridge'
import { PAUSE_MS, type Task } from './tasks'
import { holds, useStore, type Store } from '../store'

/** How many entries are read at a time. */
const PAGE = 200
type From = 'project' | 'own'
/** A page as read; `early` while only news of it came. */
type Kept = ActivityPage & { early?: true }
const NONE: Kept = { entries: [], more: false, turns: {}, unsaved: false, early: true }

/** `kept` with `read`, a page of it: each entry once, as it was read last, the newest first. */
function joined(kept: readonly ActivityView[], read: readonly ActivityView[]): ActivityView[] {
  const news = new Map(read.map((e) => [e.id, e]))
  const known = new Set(kept.map((e) => e.id))
  return [...kept.map((e) => news.get(e.id) ?? e), ...read.filter((e) => !known.has(e.id))].sort((a, b) => b.at - a.at)
}

export interface Read {
  /** Both records' entries, the newest first, back to where both were read to; undefined until the first came. */
  entries: ActivityView[] | undefined
  /** The project's, for what undoing takes back. */
  project: ActivityView[]
  /** Those of the person's own record, the only ones that say truly what a setting was. */
  own: ReadonlySet<ActivityView>
  turns: ActivityPage['turns']
  unsaved: boolean
  /** Reads again what could not be read at first, so that some entries are missing; undefined when nothing is. */
  again: (() => void) | undefined
  /** Reads older ones; undefined when there are none. */
  older: (() => void) | undefined
}

export function useActivity(store: Store): Read {
  const own = useStore(store, (s) => holds(s, 'own'))
  // What a turn spent comes with its page, so the newest is read again as anything is paid.
  const spent = useStore(store, (s) => s.spent)
  const llmSpent = useStore(store, (s) => s.llmSpent)
  const online = useStore(store, (s) => s.online)
  const [read, setRead] = useState<Partial<Record<From, Kept>>>({})
  /** The records whose first page could not be read. */
  const [missed, setMissed] = useState<ReadonlySet<From>>(new Set())

  const got = useRef(new Set<From>())

  const load = useCallback(async (from: From, before?: string) => {
    const query = { limit: PAGE, ...(before === undefined ? {} : { before }) }
    const page = await (from === 'project' ? api.activity(query) : api.ownActivity(query))
    got.current.add(from)
    setMissed((now) => new Set([...now].filter((f) => f !== from)))
    setRead((now) => {
      const had = now[from]
      const met = before !== undefined || !page.more || page.entries.some((e) => had?.entries.some((k) => k.id === e.id))
      // So much was done while the page was not connected that what it had read lies further back: that is read again.
      const kept = had?.early || met ? had : undefined
      // The newest page read again says nothing of what lies before the pages read already.
      const more = kept && !kept.early && before === undefined ? kept.more : page.more
      return {
        ...now,
        [from]: { ...page, more, entries: joined(kept?.entries ?? [], page.entries), turns: { ...kept?.turns, ...page.turns } },
      }
    })
  }, [])

  const newest = useCallback(() => {
    for (const from of own ? (['project', 'own'] as const) : (['project'] as const))
      load(from).catch((error: unknown) => {
        if (!got.current.has(from)) return setMissed((now) => new Set(now).add(from))
        failed(error)
      })
  }, [load, own])

  useEffect(() => {
    if (online) newest()
  }, [newest, online, spent, llmSpent])

  useEffect(
    () =>
      api.on('activity', ({ own, entry, unsaved }: ActivityNews) =>
        setRead((now) => {
          const from = own ? 'own' : 'project'
          const kept = now[from] ?? NONE
          return {
            ...now,
            [from]: { ...kept, unsaved: unsaved ?? kept.unsaved, entries: entry ? joined(kept.entries, [entry]) : kept.entries },
          }
        }),
      ),
    [],
  )

  return useMemo(() => {
    const pages = (own ? (['project', 'own'] as const) : (['project'] as const)).map((from) => ({ from, page: read[from] }))
    const again = pages.some(({ from }) => missed.has(from)) ? newest : undefined
    if (pages.some(({ from, page }) => (!page || page.early) && !missed.has(from)))
      return { entries: undefined, project: [], own: new Set(), turns: {}, unsaved: false, again, older: undefined }
    // An entry older than where one record was read to would show without that record's beside it, so it waits.
    const ends = pages.flatMap(({ from, page }) => {
      const last = page?.more ? page.entries.at(-1) : undefined
      return last ? [{ from, last }] : []
    })
    const next = ends.sort((a, b) => b.last.at - a.last.at)[0]
    const entries = pages
      .flatMap(({ page }) => page?.entries ?? [])
      .filter((e) => (!next || e.at >= next.last.at) && !(e.kind === 'setting' && !e.changes?.length))
      .sort((a, b) => b.at - a.at)
    return {
      entries,
      project: read.project?.entries ?? [],
      own: new Set(read.own?.entries),
      turns: read.project?.turns ?? {},
      unsaved: pages.some(({ page }) => page?.unsaved),
      again,
      older: next && (() => void load(next.from, next.last.id).catch(failed)),
    }
  }, [read, missed, own, load, newest])
}

/**
 * Reads on until all of `task` is there, as what it came to is worked out from all it did, and answers whether it is. No
 * entry says that it is its task's first, so it reads to where nothing of it was done for as long as ends a task.
 */
export function useWhole({ entries, older }: Read, task: Task | undefined): boolean {
  const [first, last] = [task?.entries[0], entries?.at(-1)]
  const isWhole = !older || !first || !last || last.at < first.at - PAUSE_MS
  useEffect(() => {
    if (!isWhole) older?.()
  }, [isWhole, older])
  return !!entries && isWhole
}
