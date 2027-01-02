/** How a shot is getting on, as the card on the canvas that stands for it says, so that one state has one word. */
import type { RunState } from '@picreation/kernel/shared/api'
import { freshness } from '@picreation/kernel/shared/image'
import { shotAt } from '@picreation/kernel/shared/shotPlaces'
import { cardOfShot, cardsOf } from '@picreation/kernel/shared/shots'
import { useMemo } from 'react'
import { statusOf } from '../canvas/RecipeBar'
import { useStore, type State, type Store } from '../store'

/**
 * The run that tells of shot `shot`: one under way, or waiting, on any of its cards, a voice made for it too, else one
 * that failed on the version being drawn, on such a voice or on the card that shows the shot or is to.
 */
export function runOf({ doc, runs }: State, shot: string, drawing?: string): RunState | undefined {
  if (!runs.size) return undefined
  const found = [...runs.values()].filter(({ node }) => doc.nodes[node]?.params['shotId'] === shot)
  if (!found.length) return undefined
  const pictures = cardsOf(doc.nodes, shot).map(({ id }) => id)
  const tells = (id: string) => id === shotAt(doc.nodes, shot)?.card || id === cardOfShot(doc, shot) || !pictures.includes(id)
  return (
    found.find(({ state }) => state === 'running') ??
    found.find(({ state }) => state === 'queued') ??
    found.find(({ node }) => node === drawing) ??
    found.find(({ node }) => tells(node))
  )
}

interface ShotStateProps {
  store: Store
  shot: string
  drawing?: string | undefined
  className: string
  /** What to say of a shot that is made and up to date or has no card; nothing without it. */
  rest?: string
  /** What the shot lacks, which it says instead while nothing runs or has failed. */
  lacks?: string | undefined
}

/** The state of shot `shot`, why it is so in the tip. */
export function ShotState({ store, shot, drawing, className, rest, lacks }: ShotStateProps) {
  const doc = useStore(store, (s) => s.doc)
  const run = useStore(store, (s) => runOf(s, shot, drawing))
  const fresh = useMemo(() => {
    const card = cardOfShot(doc, shot)
    return card === undefined ? 'fresh' : freshness(doc, card)
  }, [doc, shot])
  if (!run && lacks !== undefined) return <span className={`${className} warn`}>{lacks}</span>
  const line = statusOf(run, fresh)
  if (!line) return rest === undefined ? null : <span className={className}>{rest}</span>
  const [word, why] = line.failed ? ['失败', line.text] : line.text.split('：')
  return (
    <span className={line.failed ? `${className} failed` : className} data-tip={why}>
      {line.progress === undefined ? word : `${word} ${Math.round(line.progress * 100)}%`}
    </span>
  )
}
