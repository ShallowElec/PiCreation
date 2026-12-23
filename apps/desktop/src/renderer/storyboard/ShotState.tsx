/** How a shot is getting on, as the card on the canvas that stands for it says, so that one state has one word. */
import type { RunState } from '@picreation/kernel/shared/api'
import { freshness } from '@picreation/kernel/shared/image'
import { shotAt } from '@picreation/kernel/shared/shotPlaces'
import { cardOfShot, cardsOf } from '@picreation/kernel/shared/shots'
import { useMemo } from 'react'
import { statusOf } from '../canvas/RecipeBar'
import { useStore, type State, type Store } from '../store'

/**
 * The run that tells of shot `shot`: one under way, or waiting, on any of its cards, else the one that failed on the card
 * that shows it or is to.
 */
function runOf({ doc, runs }: State, shot: string): RunState | undefined {
  if (!runs.size) return undefined
  const found = cardsOf(doc.nodes, shot).flatMap(({ id }) => runs.get(id) ?? [])
  const shows = (id: string) => id === shotAt(doc.nodes, shot)?.card || id === cardOfShot(doc, shot)
  return (
    found.find(({ state }) => state === 'running') ?? found.find(({ state }) => state === 'queued') ?? found.find(({ node }) => shows(node))
  )
}

/** The state of shot `shot`, why it is so in the tip; `rest`, or nothing, for one that is made and up to date or has no card. */
export function ShotState({ store, shot, className, rest }: { store: Store; shot: string; className: string; rest?: string }) {
  const doc = useStore(store, (s) => s.doc)
  const run = useStore(store, (s) => runOf(s, shot))
  const fresh = useMemo(() => {
    const card = cardOfShot(doc, shot)
    return card === undefined ? 'fresh' : freshness(doc, card)
  }, [doc, shot])
  const line = statusOf(run, fresh)
  if (!line) return rest === undefined ? null : <span className={className}>{rest}</span>
  const [word, why] = line.failed ? ['失败', line.text] : line.text.split('：')
  return (
    <span className={line.failed ? `${className} failed` : className} data-tip={why}>
      {line.progress === undefined ? word : `${word} ${Math.round(line.progress * 100)}%`}
    </span>
  )
}
