import { equal } from '@picreation/core'
import type { CutDesk, CutGroup, CutMark, CutVisit } from '@picreation/kernel/shared/cutDesk'
import type { Cut } from '@picreation/kernel/shared/timeline'
import type { ClientView } from '@picreation/kernel/shared/view'
import { useCallback, useSyncExternalStore } from 'react'
import { timecode } from '../film/assemble'
import type { Store } from '../store'

type Selection = NonNullable<ClientView['cut']>
export interface Scope {
  documentId: string
  episodeId: string
  cut: Cut
  /** The frame on show, to the second while the film plays; `momentOf` tells it exactly. */
  at: number
  box: Selection['box']
  range: Selection['range']
  selectedIds: string[]
}

const scopes = new WeakMap<Store, Scope>()
const moments = new WeakMap<Store, number>()
const listeners = new WeakMap<Store, Set<() => void>>()

/** The prompt follows marks and seconds, not every playback tick. A box, unlike a range, belongs to one displayed frame. */
export function reportScope(store: Store, view: ClientView['cut'], cut: Cut | undefined): void {
  if (cut && view) {
    const { documentId } = store.state
    const { episodeId, box, range, selectedIds, frame } = view
    moments.set(store, frame)
    const at = box || !store.state.filmPlays ? frame : frame - (frame % cut.fps)
    const was = scopes.get(store)
    if (
      was?.cut === cut &&
      was.documentId === documentId &&
      was.episodeId === episodeId &&
      was.at === at &&
      equal(was.box, box) &&
      equal(was.range, range) &&
      equal(was.selectedIds, selectedIds)
    )
      return
    scopes.set(store, { documentId, episodeId, cut, at, box, range, selectedIds })
  } else if (!scopes.delete(store)) return
  listeners.get(store)?.forEach((notify) => notify())
}

export const momentOf = (store: Store): number | undefined => moments.get(store)

export function usePromptScope(store: Store, open: boolean) {
  const subscribe = useCallback(
    (notify: () => void) => {
      const watching = listeners.get(store) ?? new Set<() => void>()
      listeners.set(store, watching)
      watching.add(notify)
      return () => void watching.delete(notify)
    },
    [store],
  )
  return useSyncExternalStore(subscribe, () => (open ? scopes.get(store) : undefined))
}

/** The same marks on the same cut, wherever the film has played on to. */
export function scopeStillHere(store: Store, scope: Scope): boolean {
  const { workspace, documentId, opened } = store.state
  const { episodeId, cut } = scope
  const now = scopes.get(store)
  return (
    !!now &&
    workspace === 'edit' &&
    documentId === scope.documentId &&
    (opened.episode ?? episodeId) === episodeId &&
    (opened.cuts[episodeId] ?? cut.id) === cut.id &&
    equal({ ...scope, at: 0 }, { ...now, at: 0 }) &&
    (!scope.box || scope.at === now.at)
  )
}

/** Match a complete instruction, not a mention, negation or question about the original. */
export const refersToClip = /^(?:请)?(?:把|将)?(刚才|刚刚)?(?:这个|那个|这|那|当前的?|选中的?)?(?:镜头|片段)/
const original = /^(?:还是)?(?:(?:保留|改回|用回|恢复到?|还原成?|换回)原版|原版(?:更|比较)?好)吧?$/
const carryOn = /(?:其他|其它|其余|别的)(?:地方|镜头|部分|的)?都?(?:照常|照旧)?继续[剪做改]?(?:吧|就好)?$/

const clarify = (message: string, visit?: CutVisit) => ({ message, visit })

export type Restore = Extract<ReturnType<typeof restoreFor>, { desk: CutDesk }>

/** A recognized correction never falls back to a new paid prompt, including when its target needs clarification. */
export function restoreFor(words: string, scope: Scope | undefined, desk: CutDesk | undefined) {
  if (!words.includes('原版')) return
  const request = words.replace(/[\s，,。.!！；;、]/g, '').replace(carryOn, '')
  const match = refersToClip.exec(request)
  if (!match || !original.test(request.slice(match[0].length))) return
  if (!scope) return clarify('请先在剪辑中选中要恢复的镜头')
  const { episodeId, cut, selectedIds } = scope
  if (selectedIds.length > 1) return clarify(`选中了 ${selectedIds.length} 项，请只选中要恢复的镜头`)
  const [selected] = selectedIds
  if (!selected && !match[1]) return clarify('请在时间线上选中要恢复的镜头')
  if (!desk) return clarify('当前没有可恢复的剪辑改动')
  const picture = (m: CutMark) => (m.track === 'picture' || m.track === 'overlay') && (!selected || m.item === selected)
  for (let i = desk.visits.length - 1; i >= 0; i--) {
    const visit = desk.visits[i]!
    if (visit.episodeId !== episodeId || visit.cutId !== cut.id || visit.state === 'skipped') continue
    const pending = visit.state === 'pending'
    let group: CutGroup | undefined
    for (const candidate of visit.groups) {
      if (!candidate.marks.some(picture) || (!pending && !visit.applied.includes(candidate.id))) continue
      if (group) return clarify('有多处改动符合，请在剪辑改动里选择要恢复的那一项', visit)
      group = candidate
    }
    if (!group) continue
    const mark = group.marks.find(picture)!
    if (!selected && group.marks.some((other) => other !== mark && picture(other)))
      return clarify('最近一组包含多个镜头，请在剪辑改动中确认要恢复的范围', visit)
    const at = mark.after?.start ?? mark.before?.start
    const target = `「${mark.name}」${at === undefined ? '' : ` · ${timecode(at, cut.fps)}`}`
    if (pending) return clarify(`${target} 还未应用，请在待确认改动中取消勾选`, visit)
    const why = visit.atomic || group.linked
    if (why || group.marks.length !== 1) return clarify(`${target} 无法单独恢复：${why || '关联了其他改动'}。请先查看整组`, visit)
    if (mark.kind === 'add') return clarify(`${target} 是新增镜头，没有原版，请在剪辑改动中确认是否移除`, visit)
    const clip = cut.clips.find((c) => c.id === mark.item) ?? cut.overlays?.find((c) => c.id === mark.item)
    if (!clip || clip.group) return clarify(`${target} 已移除或编组，请在剪辑改动中确认`, visit)
    if (cut.locked.includes('picture') || clip.protected) return clarify(`${target} 已受保护，请先检查镜头保护和轨道锁定`, visit)
    return { desk, scope, visit, group, target }
  }
  return clarify('当前版本没有与之匹配的已应用改动，请在时间线上选择小派改过的镜头')
}
