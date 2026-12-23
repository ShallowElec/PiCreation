/**
 * Whether a picture can be made here, which an empty canvas and a run button's menu ask before anything else: with
 * something that can, the canvas asks for the picture's words and settings; with nothing, for one of the ways to start.
 */
import type { BackendInfo } from '@picreation/kernel/shared/api'
import { runnableModels } from '@picreation/kernel/shared/image'
import { useRef } from 'react'
import { useStore, type Store } from '../store'

/**
 * Whether something can make a picture now, `before` being the answer last given; undefined until the backends have
 * started. Where nothing could, a platform counts only once it was asked about its key, so the ways to start do not
 * give way to a key it is about to refuse; one that could not be reached counts, as nothing says the key is wrong.
 */
export function ableNow(info: BackendInfo, before: boolean | undefined): boolean | undefined {
  const runs = runnableModels(info)
  if (runs.length === 0) return info.starting ? before : false
  if (before !== false) return true
  const told = new Set(info.backends.filter((b) => !b.cloud || b.key).map((b) => b.id))
  return runs.some((m) => told.has(m.backend))
}

export function useAble(store: Store): boolean | undefined {
  const info = useStore(store, (s) => s.backend)
  const said = useRef<boolean | undefined>(undefined)
  return (said.current = ableNow(info, said.current))
}
