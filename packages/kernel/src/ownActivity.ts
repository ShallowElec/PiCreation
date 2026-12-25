/**
 * What was changed of each person's settings, keys and logins, by whom, for 活动: a file of the same kind as a project's
 * (`activity.ts`), among the person's own things, which only they see. Of a key it says that it was replaced or removed.
 */
import { randomUUID } from 'node:crypto'
import { equal } from '@picreation/core'
import { Activity, isUnmade, type ActivityOptions } from './activity'
import { settingValue } from './activityChanges'
import { accountOf, actorOf, namedAccount } from './auth'
import { lockOnceFree } from './secrets'
import type { ActivityChange, ActivityPage, ActivityView } from './shared/activity'
import type { Principal } from './shared/auth'

/** How long after a change of a setting another of the same is still that one, as while a slider is dragged. */
const SAME_MS = 10_000
/** How many of the newest entries are looked through for that one. */
const LOOKED = 8

/** What pages keep among the preferences that nobody sets: what was seen, how a list stood, where projects were. */
const UNSAID: ReadonlySet<string> = new Set([
  'pluginsNoticed',
  'navNoticed',
  'modelsView',
  'modelsSort',
  'modelsTab',
  'advanced',
  'exportFolder',
  'recentAdds',
  'formerProjects',
])
/** The preferences that hold several settings, each of which is told of alone. */
const GROUPS: ReadonlySet<string> = new Set(['agent', 'keys', 'taskModels'])

type Values = Readonly<Record<string, unknown>>

export interface OwnActivityOptions extends Pick<ActivityOptions, 'cut' | 'warn'> {
  /** Where the activity of `account` is; null where they have no folder of their own. */
  file(account: string): string | null
  /** Hears each entry of `account`'s as it is added or changed, and none as their file fails to be written or is again. */
  heard(account: string, entry: ActivityView | undefined, unsaved: boolean): void
  /** Whether other kernels write the same files, as on a server, so each look reads them anew. */
  shared: boolean
}

export class OwnActivity {
  readonly #options: OwnActivityOptions
  readonly #open = new Map<string, Promise<Activity | null>>()

  constructor(options: OwnActivityOptions) {
    this.#options = options
  }

  /** The changes `patch` makes of `before`, by the names of their settings, with `prefix` before each. */
  changes(before: Values, patch: Values, prefix = ''): ActivityChange[] {
    return Object.entries(patch).flatMap(([key, after]) => {
      if (after === undefined || (!prefix && UNSAID.has(key)) || equal(before[key], after)) return []
      const field = `${prefix}${key}`
      if (!prefix && GROUPS.has(key)) {
        const [was, is] = [(before[key] ?? {}) as Values, after as Values]
        // All of them but one task's place are sent each time, so one that is no longer there was taken back.
        const gone = key === 'taskModels' ? {} : Object.fromEntries(Object.keys(was).flatMap((k) => (k in is ? [] : [[k, null]])))
        return this.changes(was, { ...gone, ...is }, `${field}.`)
      }
      return [this.change(field, before[key], after)]
    })
  }

  change(field: string, before: unknown, after: unknown, title?: string): ActivityChange {
    const [was, is] = [settingValue(before, this.#options.cut), settingValue(after, this.#options.cut)]
    return { field, ...(title === undefined ? {} : { title }), ...(was ? { before: was } : {}), ...(is ? { after: is } : {}) }
  }

  /**
   * Records `changes` of the settings of `principal`'s person, made as them; of several of one setting in a row it says
   * the first value and the last, and nothing where those are the same. `title` says what was done, where that is not
   * plain from the change. The setting is saved by now, so what keeps it from being recorded is the log's to say.
   */
  async record(principal: Principal | undefined, changes: readonly ActivityChange[], title?: string): Promise<void> {
    try {
      await this.#record(principal, changes, title)
    } catch (error) {
      this.#options.warn(`could not record a change of settings: ${String(error)}`)
    }
  }

  async #record(principal: Principal | undefined, changes: readonly ActivityChange[], title: string | undefined): Promise<void> {
    if (!changes.length) return
    const account = accountOf(principal)
    const activity = await this.of(account)
    if (!activity) return
    const [at, actor] = [Date.now(), actorOf(principal)]
    const turn = principal?.acting?.turn
    for (const change of changes) {
      const same = activity
        .newest(LOOKED)
        .find(
          (e) =>
            e.kind === 'setting' &&
            e.actor === actor &&
            e.turn === turn &&
            e.changes?.[0]?.field === change.field &&
            at - e.at - (e.ms ?? 0) < SAME_MS,
        )
      const was = same?.changes?.[0]
      if (same && was && !change.secret) {
        const { after: _after, ...first } = was
        const back = !!first.before && 'value' in first.before && equal(first.before, change.after)
        activity.amend(same.id, {
          ms: at - same.at,
          changes: back ? [] : [{ ...first, ...(change.after ? { after: change.after } : {}) }],
        })
        continue
      }
      activity.add({
        id: randomUUID(),
        at,
        kind: 'setting',
        actor,
        ...(turn === undefined ? {} : { turn }),
        ...(principal?.account === undefined ? {} : { account, name: namedAccount(principal).name }),
        title: title ?? (change.secret ? (change.secret === 'removed' ? '移除密钥' : '更换密钥') : '修改设置'),
        changes: [change],
        outcome: 'done',
      })
    }
  }

  async list(account: string, { limit, before }: { limit: number; before?: string | undefined }): Promise<ActivityPage> {
    if (this.#options.shared) {
      await (await this.#open.get(account))?.saved()
      this.#open.delete(account)
    }
    const activity = await this.of(account)
    const { entries, more } = activity?.list(limit, before) ?? { entries: [], more: false }
    return { entries: entries.filter((e) => !isUnmade(e)), more, turns: {}, unsaved: activity?.unsaved ?? false }
  }

  /** Waits for what was recorded to be written. */
  async saved(): Promise<void> {
    await Promise.all([...this.#open.values()].map(async (open) => (await open)?.saved()))
  }

  /** The record of `account`, which also has the calls their agents made while no project was open; null where they have no folder. */
  of(account: string): Promise<Activity | null> {
    const { cut, warn, heard, shared } = this.#options
    const known = this.#open.get(account)
    if (known) return known
    const file = this.#options.file(account)
    const open =
      file === null
        ? Promise.resolve(null)
        : Activity.open(file, {
            cut,
            warn,
            mode: 0o600,
            settings: true,
            ...(shared ? { lock: () => lockOnceFree(`${file}.lock`) } : {}),
          }).then((activity) => {
            activity.listen((entry) => heard(account, entry, activity.unsaved))
            return activity
          })
    this.#open.set(account, open)
    return open
  }
}
