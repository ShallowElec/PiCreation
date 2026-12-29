import type { CutPreview } from './shared/cutDesk'
import type { Cut } from './shared/timeline'

export interface CutDraft extends CutPreview {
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
  commit(cut: Cut): number
  current(): Cut
  restore(cut: Cut, rev: number): number
}
