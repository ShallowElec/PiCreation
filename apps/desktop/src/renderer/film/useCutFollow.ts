import type { Cut } from '@picreation/kernel/shared/timeline'
import type { ClientView } from '@picreation/kernel/shared/view'
import { useLayoutEffect } from 'react'
import { reportCut } from '../canvas/viewReport'
import { chooseShot, useStore, type Store } from '../store'

type CutView = Omit<NonNullable<ClientView['cut']>, 'cutId'>

/** The seek survives navigation to another episode. Consume it once; ordinary edits must not reset the playhead. */
export function useCutFollow(store: Store, cut: Cut, seek: (frame: number) => void, view?: CutView): void {
  const target = useStore(store, (s) => s.agentSeek)
  const { episodeId, frame, selectedIds, range, box } = view ?? {}
  useLayoutEffect(() => {
    if (!target || store.state.agentSeek !== target) return
    if (episodeId && (target.episodeId !== episodeId || target.cutId !== cut.id)) return
    store.set({ agentSeek: null })
    // If editing access was lost, discard the seek rather than replaying it the next time access is granted.
    if (!episodeId) return
    const id = target.clip
    if (id !== undefined) {
      const clip = cut.clips.find((item) => item.id === id)
      if (clip || [cut.overlays, cut.sounds, cut.captions].some((items) => items?.some((item) => item.id === id)))
        chooseShot(store, clip?.shotId ?? null, id)
    }
    seek(target.frame)
  }, [store, cut, seek, target, episodeId])

  useLayoutEffect(() => {
    if (episodeId && frame !== undefined && selectedIds) reportCut(store, { episodeId, cutId: cut.id, frame, selectedIds, range, box }, cut)
    else reportCut(store, undefined)
  }, [store, episodeId, cut, frame, selectedIds, range, box])
  useLayoutEffect(() => () => reportCut(store, undefined), [store])
}
