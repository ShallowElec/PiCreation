/** 生成 of a shot's details: what its picture is made with, where, and in which shape. */
import type { ProjectDocument } from '@picreation/core'
import type { Episode } from '@picreation/kernel/shared/film'
import { readImage } from '@picreation/kernel/shared/image'
import type { StoryShot } from '@picreation/kernel/shared/story'
import type { ReactNode } from 'react'
import * as act from '../actions'
import { choicesOf, ModelChip, NoPlace, PlaceChip, ShapeChip } from '../canvas/cardControls/RecipeChips'
import { Chip } from '../canvas/controls'
import { SeedItems } from '../canvas/RecipeBar'
import { useStore, type Store } from '../store'
import { pickAsOthers, pickFor, startCast } from './shotMakes'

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
  const picked = useStore(store, (s) => s.boardPicks[episode.id])?.shots[shot.id]
  const alone = !!picked
  const { recipe, runs, sockets, cast, known, noRefs, source, accepts, vary, conflict } = startCast(store, doc, episode, shot, card)
  const omitted = cast.filter(({ lacks }) => lacks === 'unsupported').map(({ name, sent }) => `${name}的${sent.length ? '其余' : ''}设定图`)
  const picture = card === undefined ? undefined : readImage(doc.nodes[card])
  const seedChoice = picture?.recipe ?? (vary && picked?.seed !== undefined ? { ...recipe, seed: picked.seed } : recipe)
  const { model, placed, sized } = choicesOf(backend, recipe)
  const draft = card === undefined ? { recipe: runs, sockets } : undefined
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
          <ModelChip store={store} edit={edit} recipe={picture?.recipe ?? recipe} shown={shown('model')} {...context} />
        </Line>
        {(noRefs || source) && (
          <span className="shot-reference-detail">
            {conflict
              ? `${conflict}，请换模型或移除手选参考图。`
              : `${source?.label ?? '此模型不支持参考图'}。${omitted.length ? `${omitted.join('、')}不会上传。` : ''}`}
          </span>
        )}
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
        {known && accepts.seed && recipe.output === 'image' && (
          <Line label="本镜种子">
            <Chip label={recipe.seed ?? '随机'} title={vary ? '再来一张会换用随机种子，以免画出同一张' : '只更改本镜的种子'}>
              {() => (
                <SeedItems
                  recipe={seedChoice}
                  lastSeed={picture?.results[picture.current]?.made?.seed}
                  set={card === undefined ? (patch) => pickFor(store, doc, episode, shot.id, patch, true) : edit.set}
                />
              )}
            </Chip>
          </Line>
        )}
      </fieldset>
    </section>
  )
}
