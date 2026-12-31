import { equal } from '@picreation/core'
import { chooseCut, cutChanges, restoreCut } from './shared/cutChanges'
import { privateText } from './shared/creationMedia'
import type { CutDesk, CutDeskHint, CutGroup, CutMark, CutPreview, CutVisit, DeskAction, DeskResult } from './shared/cutDesk'
import { because } from './shared/reason'
import { KernelError } from './shared/rpc'
import { goOn, newTakes } from './shared/takes'
import type { Cut } from './shared/timeline'

interface Draft extends CutPreview {
  episodeId: string
  cutId: string
  title: string
  reason: string
  rev: number
  atomic?: string
  /** Timeline-only changes that must be accepted and can be restored together. */
  coupled?: string
  /** An atomic operation whose exact diff the page already confirmed. */
  approved?: boolean
  made?: string[]
  /** Whether it holds something that a run was charged for. */
  paid?: boolean
  /** Says that it takes the place of the pictures that clips `ids` of `now` play. */
  replaces?(now: Cut, ids: ReadonlySet<string>): string
  commit(cut: Cut): number
  current(): Cut
}

interface Restorable {
  restore(cut: Cut, rev: number): number
}

/** Version tools commit a whole batch, including any copy or review records outside the timeline. */
export type CutDraft = Draft & (Restorable | { atomic: string; batch(): CutMark[] })

/** Never retain commit on a receipt: it captures the whole document the tool read. */
interface Entry {
  visit: CutVisit
  preview: CutPreview
  correction?: Pick<Draft, 'current'> & Restorable & { coupled?: string[] }
}

interface Pending {
  entry: Entry
  draft: CutDraft
  answer: PromiseWithResolvers<{ rev: number; applied: number; skipped: number; first: CutMark | undefined; reason: string }>
}

const VISITS = 32
const stale = (paid?: boolean) => new KernelError('conflict', `这一步或项目已变更，${goOn(paid, '请刷新后再试；过期的提议可以跳过')}`)

/** What else the change was worked out from is for `commit` to check, which lays it on pictures that came to the cut since. */
function check(draft: CutDraft) {
  if (draft.before.id !== draft.cutId || draft.after.id !== draft.cutId || !newTakes(draft.before, draft.current())) throw stale(draft.paid)
}

const pictureIn = (cut: Cut, id: string) => cut.clips.find((clip) => clip.id === id)?.source?.asset ?? ''

/** Whoever accepts a file in the place of a picture knows which picture that is: one can come while they look, or are elsewhere. */
function told({ before, current, made = [], replaces }: CutDraft, groups: CutGroup[], pictures: DeskAction['pictures'] = {}) {
  const now = current()
  const unknown = new Set<string>()
  for (const { item, track, kind } of groups.flatMap(({ marks }) => marks)) {
    if (track !== 'picture' || kind !== 'replace' || made.includes(item)) continue
    const picture = pictureIn(now, item)
    if (picture !== pictureIn(before, item) && picture !== pictures[item]) unknown.add(item)
  }
  const note = replaces?.(now, unknown)
  if (note) throw new KernelError('conflict', `${note}。请确认后再接受`)
}

/** The user keeps these items for this turn, even after their previews age out. A retried insertion gets a fresh id. */
function* targets({ episodeId, cutId }: Pick<CutDraft, 'episodeId' | 'cutId'>, group: CutGroup) {
  for (const mark of group.marks) {
    yield JSON.stringify([episodeId, cutId, mark.track === 'cut' ? 'field' : 'item', mark.item])
    if (mark.kind === 'add' && mark.after)
      yield JSON.stringify([episodeId, cutId, mark.track, mark.after.start, mark.after.frames, mark.name])
  }
}

/** Shared timeline conflicts use the same wording as the editor. A rejected choice stays available to revise or skip. */
function merge(change: () => Cut): Cut {
  try {
    return change()
  } catch (error) {
    if (error instanceof Error && error.constructor === Error) throw because('无法合并剪辑改动', error, 'conflict')
    throw error
  }
}

/** Private to a page's turn. Only the hint goes on the agent channel. */
export class CutEdits {
  readonly page: string
  readonly #entries: Entry[] = []
  #kept: Set<string> | undefined = new Set()
  #version = 0
  #pending: Pending | undefined

  constructor(page: string) {
    this.page = page
  }

  get hint(): CutDeskHint | undefined {
    return this.#entries.length ? { version: this.#version, pending: !!this.#pending } : undefined
  }

  desk(documentId: string, turn: string): CutDesk {
    return { documentId, turn, version: this.#version, visits: this.#entries.map(({ visit }) => visit) }
  }

  #entry(id: string, version: number) {
    const entry = this.#entries.find(({ visit }) => visit.id === id)
    if (!entry || version !== this.#version) throw stale()
    return entry
  }

  preview(id: string, version: number): CutPreview {
    return this.#entry(id, version).preview
  }

  /** Only immutable snapshots enter the private history; never save an actionable proposal. */
  settled(id?: string) {
    const entry = id === undefined ? this.#entries.at(-1) : this.#entry(id, this.#version)
    if (!entry || entry.visit.state === 'pending') throw stale()
    return { visit: entry.visit, preview: entry.preview }
  }

  edit(draft: CutDraft, review: boolean): number | Pending['answer']['promise'] {
    if (this.#pending || !this.#kept) throw stale()
    if ('batch' in draft && !review) return draft.commit(draft.after)
    check(draft)
    const { before, after, episodeId, cutId, atomic } = draft
    const title = privateText.test(draft.title) ? '调整剪辑' : draft.title
    const reason = draft.reason && !privateText.test(draft.reason) ? draft.reason : title
    if (atomic && draft.approved) review = false
    const parts = cutChanges(before, after)
    if ('batch' in draft) {
      const marks = draft.batch()
      if (marks.length) parts.push({ id: 'batch', label: title, marks })
      if (!parts.length) throw new KernelError('refused', '无法预览这批修改，请用 read_cut 重新读取，再用 edit_timeline 提交可审阅的改动')
    }
    if (!parts.length) {
      if (!atomic && equal(before, after)) return draft.rev
      throw new KernelError('refused', '这次改动无法分组，请重新读取剪辑')
    }
    const coupled = !atomic && draft.coupled
    const groups = coupled ? [{ id: 'coupled', label: title, marks: parts.flatMap((part) => part.marks), linked: coupled }] : parts
    if (this.#kept.size) {
      for (const group of groups)
        for (const target of targets(draft, group))
          if (this.#kept.has(target))
            throw new KernelError('refused', '用户已保留这一处的原版。请重新读取剪辑，不要再次改动它，继续处理其他部分。')
    }
    const changed = new Set([...(draft.made ?? []), ...groups.flatMap(({ marks }) => marks.map(({ item }) => item))])
    const visit: CutVisit = {
      id: String(this.#version + 1),
      episodeId,
      cutId,
      name: before.name,
      title,
      reason,
      rev: review ? draft.rev : draft.commit(after),
      state: review ? 'pending' : 'applied',
      groups,
      applied: review ? [] : groups.map((g) => g.id),
      ...(atomic && { atomic }),
      ...(review && draft.made?.length && { made: draft.made }),
      ...(review && draft.paid && { paid: true }),
      ...(review && {
        pictures: Object.fromEntries(before.clips.filter(({ id }) => changed.has(id)).map(({ id, source }) => [id, source?.asset ?? ''])),
      }),
    }
    const entry: Entry = {
      visit,
      preview: { before, after },
      ...(!atomic &&
        'restore' in draft && {
          correction: {
            current: draft.current,
            restore: draft.restore,
            ...(coupled && { coupled: parts.map((part) => part.id) }),
          },
        }),
    }
    this.#entries.push(entry)
    if (this.#entries.length > VISITS) this.#entries.shift()
    this.#version++
    if (!review) return visit.rev
    const answer: Pending['answer'] = Promise.withResolvers()
    this.#pending = { entry, draft, answer }
    return answer.promise
  }

  decide(action: DeskAction): DeskResult {
    const entry = this.#entry(action.visit, action.version)
    const { preview, correction } = entry
    const { made: _made, paid: _paid, pictures: _pictures, ...visit } = entry.visit
    const selected = new Set(action.groups)
    const accepting = action.action === 'accept'
    const applied = accepting ? action.groups : visit.applied.filter((id) => !selected.has(id))
    let rev = action.rev
    if (accepting) {
      const pending = this.#pending
      if (pending?.entry !== entry) throw stale()
      if (visit.groups.filter((group) => selected.has(group.id)).length !== applied.length) throw stale()
      if (applied.length) {
        const all = applied.length === visit.groups.length
        if (visit.atomic && !all) throw new KernelError('refused', '这一步需要整组采用或跳过')
        check(pending.draft)
        told(
          pending.draft,
          visit.groups.filter((group) => selected.has(group.id)),
          action.pictures,
        )
        const cut = all ? preview.after : merge(() => chooseCut(preview.before, preview.after, applied))
        rev = pending.draft.commit(cut)
      }
      this.#pending = undefined
      const first = visit.groups.find((group) => selected.has(group.id))?.marks[0]
      pending.answer.resolve({ rev, applied: applied.length, skipped: visit.groups.length - applied.length, first, reason: visit.reason })
    } else {
      if (visit.atomic) throw new KernelError('refused', '这一步还修改了剪辑以外的内容，不能单独还原')
      if (!correction || !selected.size || visit.applied.length - applied.length !== action.groups.length) throw stale()
      const current = correction.current()
      const cut = merge(() => restoreCut(preview.before, preview.after, correction.coupled ?? action.groups, current))
      rev = correction.restore(cut, rev)
    }
    if (this.#kept) {
      for (const group of visit.groups)
        if (selected.has(group.id) !== accepting) for (const target of targets(visit, group)) this.#kept.add(target)
    }
    if (!applied.length) delete entry.correction
    entry.visit = { ...visit, state: accepting && !applied.length ? 'skipped' : 'applied', rev, applied }
    this.#version++
    return { rev, applied }
  }

  close(): void {
    this.#kept = undefined
    if (!this.#pending) return
    const { entry, answer } = this.#pending
    this.#pending = undefined
    delete entry.correction
    const { made: _made, paid: _paid, pictures: _pictures, ...visit } = entry.visit
    entry.visit = { ...visit, state: 'skipped' }
    this.#version++
    answer.reject(new KernelError('refused', '本轮已停止，未采用这一步'))
  }
}
