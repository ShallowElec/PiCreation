/** What a task did to the project's cards, counted the same for the conversation and for the name of its undo step. */
import { equal } from '@picreation/core'
import type { ActivityChange, ActivityValue } from './activity'
import { filmPlace } from './film'

/** `changes` with those of the lines into one role as one, from all it was fed by to all it is. */
function byRole(changes: readonly ActivityChange[]): ActivityChange[] {
  const roles = Map.groupBy(changes, ({ line, field }) => (line === undefined ? undefined : field))
  return changes.flatMap((change): ActivityChange[] => {
    if (change.line === undefined) return [change]
    const all = roles.get(change.field)!
    const side = (when: 'before' | 'after') =>
      all.flatMap(({ [when]: value }) => (value && 'text' in value ? [value.text || '未命名'] : [])).join('、')
    const [was, is] = [side('before'), side('after')]
    // A line it drew and took away again leaves nothing on either side.
    if (all[0] !== change || (!was && !is)) return []
    return [
      {
        ...(change.node !== undefined && { node: change.node }),
        field: change.field,
        ...(was && { before: { text: was } }),
        ...(is && { after: { text: is } }),
      },
    ]
  })
}

/** Whether a change leaves things as they were. A text cut short may differ in what is not here, and one without values did change. */
const isNothing = ({ before, after }: ActivityChange) =>
  !!before && !!after && equal(before, after) && !('text' in before && before.length !== undefined)

export const isPicture = (value: ActivityValue | undefined): value is { asset: string } => !!value && 'asset' in value

/** What the `joined` changes of one record came to. */
export interface Standing {
  /** What is other than it was, but for the picture and whether the card came or went. */
  changes: ActivityChange[]
  came?: 'new' | 'deleted'
  /** The card came or shows something else, which is a picture. */
  still?: true
  /** What it showed before and shows since, where that changed. */
  picture?: { before?: ActivityValue; after?: ActivityValue }
}

/** What `all`, the `joined` changes of one record, came to; undefined for one made and deleted again. */
export function standingOf(all: readonly ActivityChange[]): Standing | undefined {
  const card = all.find(({ field }) => field === 'card')
  const shown = all.find(({ field }) => field === 'picture')
  if (card && !card.before && !card.after) return undefined
  const before = isPicture(card?.before) ? card.before : shown?.before
  const after = card && !card.after ? undefined : (shown?.after ?? [card?.after].find(isPicture))
  // Of a sound only that there was one is kept, so two of them look the same.
  const isOther = !equal(before, after) || (!!before && !isPicture(before))
  const came = !card || (card.before && card.after) ? undefined : card.after ? 'new' : 'deleted'
  const output = all.find(({ field }) => field === 'recipe.output')?.after
  const isStill = output && 'text' in output ? output.text === 'image' : card?.still
  return {
    changes: byRole(all.filter((change) => change !== card && change !== shown && !isNothing(change))),
    ...(came && { came }),
    ...((came === 'new' ? isStill : shown?.still) && { still: true as const }),
    ...(isOther && { picture: { ...(before && { before }), ...(after && { after }) } }),
  }
}

/** One record as it is counted; `unlisted` where it changed in a way nobody kept, `redrawn` where a run made a picture on it. */
export type Counted = Pick<Standing, 'changes' | 'came' | 'still' | 'picture'> & {
  id: string
  unlisted?: true
  redrawn?: boolean | undefined
  /** Only its edit steps made that. */
  edited?: boolean
}

/** Whether a run put a new picture in the place of one the card had. */
export const isRedrawn = ({ came, picture, redrawn, edited }: Omit<Counted, 'id'>): boolean =>
  !came && !!redrawn && !edited && !!picture?.before && !!picture.after

/**
 * What was done to `records` in words, each with its count: 「加了 3 张图」, or 张卡片 where not all that came are pictures, 「删了 1 张卡片」,
 * 「重画了 1 张图」, or 「重新生成了 1 项」 where not all drawn anew are pictures, and 「改了 2 处」. A record of the film comes and goes with its
 * first and last edit, which is a change to whoever made it.
 */
export function countWords(records: readonly Counted[]): [count: number, words: string][] {
  const came = ({ id, came }: Counted) => (filmPlace(id) ? undefined : came)
  const added = records.filter((r) => came(r) === 'new')
  const deleted = records.filter((r) => came(r) === 'deleted').length
  const redrawn = records.filter(isRedrawn)
  const changed = records.filter((r) => !came(r) && (r.came || r.changes.length || r.unlisted || (r.picture && !r.redrawn))).length
  return [
    [added.length, `加了 ${added.length} ${added.every(({ still }) => still) ? '张图' : '张卡片'}`] as [number, string],
    [deleted, `删了 ${deleted} 张卡片`] as [number, string],
    [redrawn.length, redrawn.every(({ still }) => still) ? `重画了 ${redrawn.length} 张图` : `重新生成了 ${redrawn.length} 项`] as [
      number,
      string,
    ],
    [changed, `改了 ${changed} 处`] as [number, string],
  ].filter(([count]) => count > 0)
}
