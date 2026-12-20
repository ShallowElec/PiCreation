/**
 * The chips for what one result was made with differently from another: at most three, each with its icon and name,
 * its values then and now in the app's tip over it. The focus view puts them on the chosen older result, against the
 * current one, and only there, as only it carries its number: on every card of the stack they stood over one another.
 * Comparing puts them under each picture, against the first one compared, and 流程 on the older result a picture shows,
 * against its own recipe.
 */
import type { ReactNode } from 'react'
import type { ProjectDocument } from '@picreation/core'
import { offersFor, readImage, type Recipe, type Result } from '@picreation/kernel/shared/image'
import * as icon from '../icons'
import { modelTitle, vaeName } from '../labels'
import type { Store } from '../store'
import { diffChips, diffLine, diffName, differences, recipeFieldOf, resultDifferences, type DiffKind } from './differences'

const DIFF_ICON: Record<DiffKind, () => ReactNode> = {
  prompt: icon.Text,
  model: icon.Models,
  seed: icon.Dice,
  size: icon.Viewfinder,
  inputs: icon.Link,
  settings: icon.Settings,
}

/**
 * What `then` was made with differently from `now`, or, as a result of picture `of.id`, from that picture's own recipe
 * `of.recipe` (`resultDifferences`); nothing when they were made alike, or either not made here.
 */
export function DiffChips({
  store,
  doc,
  then,
  now,
  of,
}: {
  store: Store
  doc: ProjectDocument
  then?: Result
  now?: Result
  of?: { id: string; recipe: Recipe }
}) {
  // The models' names only label the tips, so they are read as they are, not followed: nothing draws again for them.
  const { backend, models, contributions } = store.state
  const recorded = [...(then?.made?.provenance?.models ?? []), ...(now?.made?.provenance?.models ?? [])]
  const names = {
    model: (r: Recipe) => modelTitle(backend, models.models, r),
    vae: (r: Recipe) => vaeName(offersFor(backend, r.model), models.models, recorded, r.vae),
    node: (n: string) => readImage(doc.nodes[n])?.name ?? '未命名',
    field: recipeFieldOf(backend.models, contributions.entries),
  }
  const diffs = of && then ? resultDifferences(doc, of.id, then, of.recipe, names) : differences(then, now, names)
  if (!diffs.length) return null
  const chips = diffChips(diffs)
  const named = new Set(chips.flatMap((c) => ('kind' in c ? [c.kind] : [])))
  const tip = (shown: (kind: DiffKind) => boolean) =>
    diffs
      .filter((d) => shown(d.kind))
      .map(diffLine)
      .join('；')
  return (
    <span className="focus-diffs" aria-label="不同之处">
      {chips.map((chip) => {
        if ('more' in chip)
          return (
            <span key="more" className="focus-diff" data-tip={tip((k) => !named.has(k))}>
              +{chip.more}
            </span>
          )
        const Icon = DIFF_ICON[chip.kind]
        return (
          <span key={chip.kind} className="focus-diff" data-tip={tip((k) => k === chip.kind)}>
            <Icon />
            {diffName[chip.kind]}
          </span>
        )
      })}
    </span>
  )
}
