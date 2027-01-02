import type { ProjectDocument } from '@picreation/core'
import type { ShotRuns } from '@picreation/kernel/shared/followCut'
import { lengthText, type ShotLength } from '@picreation/kernel/shared/shotLength'
import type { Version } from '@picreation/kernel/shared/shots'
import { shotDisplayNumber } from '@picreation/kernel/shared/storyboard'
import type { Store } from '../store'
import type { StoryDraft, StoryShot } from './draft'
import type { ShotRefStatus } from './shotPresentation'

export interface BoardSource {
  plan: StoryDraft
  filter: 'all' | 'missing' | 'linked'
  detailShotId: string | null
  linked(shotId: string): string | undefined
  refOf(shot: StoryShot): ShotRefStatus
  lengthOf(shot: StoryShot): ShotLength & ShotRuns
}

export interface BoardAccess {
  store: Store
  doc: ProjectDocument
  mayEdit: boolean
  editable: boolean
}

export interface ShotActions {
  onSelectDetail(shotId: string): void
  onAddShot(afterIndex?: number): string | undefined
  onMoveShot(index: number, direction: -1 | 1): void
  onReorderShot(from: number, to: number): void
  onSplitShot(id: string, at: number): void
  onMergeShot(id: string): void
  onSetLength(id: string, text: string, source?: 'strip'): void
  onUse(shotId: string, version: Version): void
  /** Until shot.use has been applied to the page's document, even when its card already shows another result. */
  usingVersion: { shot: string; version: Version; done: Promise<boolean> } | null
  saveForVideo(): Promise<boolean>
  onUpdateShot(id: string, patch: Partial<StoryShot>): void
  onRemoveShot(shot: StoryShot, index: number): void
  onLocateCanvas(nodeId: string): void
  onLocateScript(shotId: string): void
}

export interface BoardRow {
  shot: StoryShot
  /** Position in the episode, even when some shots are hidden. */
  index: number
  num: string
  linkedId: string | undefined
  refStatus: ShotRefStatus
  length: ShotLength & ShotRuns
}

export function passes(row: BoardRow, filter: BoardSource['filter']) {
  if (filter === 'missing') return row.refStatus.needsAttention
  if (filter === 'linked') return Boolean(row.linkedId)
  return true
}

/** The summary and film strip cover the episode. Only the wall and step buttons follow the filter. */
export function boardRows({ plan, filter, detailShotId, linked, refOf, lengthOf }: BoardSource) {
  let linkedCount = 0
  let missingCount = 0
  let seconds = 0
  let detail: BoardRow | undefined
  const rows = plan.shots.map((shot, index) => {
    const linkedId = linked(shot.id)
    const refStatus = refOf(shot)
    const length = lengthOf(shot)
    if (linkedId) linkedCount++
    if (refStatus.needsAttention) missingCount++
    seconds += length.seconds
    const row = { shot, index, num: shotDisplayNumber(shot, index), linkedId, refStatus, length }
    if (shot.id === detailShotId) detail = row
    return row
  })
  const visible = filter === 'all' ? rows : rows.filter((row) => passes(row, filter))
  return { rows, visible, detail, linkedCount, missingCount, total: lengthText(seconds) }
}
