/** 生成 of a shot's details: what its picture is made with, where, and in which shape. */
import type { ProjectDocument } from '@picreation/core'
import type { Episode } from '@picreation/kernel/shared/film'
import { readImage } from '@picreation/kernel/shared/image'
import type { StoryShot } from '@picreation/kernel/shared/story'
import type { ReactNode } from 'react'
import * as act from '../actions'
import { choicesOf, ModelChip, NoPlace, PlaceChip, ShapeChip } from '../canvas/cardControls/RecipeChips'
import { useStore, type Store } from '../store'
import { pickAsOthers, pickFor, plannedOf, shotStart } from './shotMakes'

/** Which of the choosers a button elsewhere asked for. */
export type Choosing = 'model' | 'place' | null

const Line = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="shot-made-line">
    <span>{label}</span>
    {children}
  </div>
)

/**
 * A shot with a card shows that card's settings, and changes them there. One without shows what its card will start with:
 * a change goes for every shot of the episode that has no card yet, or with 仅此镜 for this one.
 */
export function ShotGeneration({
  store,
  doc,
  episode,
  shot,
  card,
  mayEdit,
  choosing,
  choose,
}: {
  store: Store
  doc: ProjectDocument
  episode: Episode
  shot: StoryShot
  card: string | undefined
  mayEdit: boolean
  choosing: Choosing
  choose(what: Choosing): void
}) {
  const backend = useStore(store, (s) => s.backend)
  // What a new card starts with is of these too.
  useStore(store, (s) => s.settings)
  const alone = useStore(store, (s) => !!s.boardPicks[episode.id]?.shots[shot.id])
  const recipe = card === undefined ? shotStart(store, doc, episode, shot.id) : readImage(doc.nodes[card])?.recipe
  if (!recipe) return null
  const { model, placed, sized } = choicesOf(backend, recipe)
  const draft = card === undefined ? plannedOf(store, doc, shot, recipe) : undefined
  const edit: act.RecipeEdit =
    card === undefined
      ? {
          set: (patch) => pickFor(store, doc, episode, shot.id, patch, alone),
          roles: () => draft?.sockets.flatMap((role) => (role === 'prompt' ? [] : [role])) ?? [],
        }
      : act.pictureEdit(store, card)
  const context = draft ? { draft } : { node: card }
  const shown = (what: Choosing) => [choosing === what, (open: boolean) => choose(open ? what : null)] as const
  return (
    <section className="detail-section" aria-label="生成">
      <div className="detail-sec-head">
        <h3 className="detail-group">生成</h3>
        {card === undefined && (
          <label className="vp-check">
            <input
              type="checkbox"
              aria-label="仅此镜"
              checked={alone}
              disabled={!mayEdit}
              onChange={() => (alone ? pickAsOthers(store, episode, shot.id) : pickFor(store, doc, episode, shot.id, {}, true))}
            />
            <span>仅此镜</span>
          </label>
        )}
      </div>
      <fieldset className="shot-made inspector-fields" disabled={!mayEdit}>
        <Line label="模型">
          <ModelChip store={store} edit={edit} recipe={recipe} shown={shown('model')} {...context} />
        </Line>
        <Line label="运行于">
          {placed ? (
            <PlaceChip store={store} recipe={recipe} choosing={shown('place')} {...context} />
          ) : (
            <NoPlace store={store} recipe={recipe} />
          )}
        </Line>
        {sized && (
          <Line label={recipe.output === 'video' ? '时长' : '比例'}>
            <ShapeChip edit={edit} recipe={recipe} model={model} />
          </Line>
        )}
      </fieldset>
    </section>
  )
}
