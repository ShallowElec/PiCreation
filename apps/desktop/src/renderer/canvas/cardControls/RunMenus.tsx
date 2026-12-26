import { readImage, unfitWords, type Provenance, type Recipe } from '@picreation/kernel/shared/image'
import { useEffect, useState, type RefObject } from 'react'
import * as act from '../../actions'
import { bestTier, modelTitle, tierName, toTier } from '../../labels'
import { useStore, type Store } from '../../store'
import { RunMenu } from '../controls'
import { ReadinessChip, SwapModel } from '../RecipeBar'
import { declinedOf, lacksOf, offTierOf, startsOf } from './run'
import { useLacks } from './runCheck'

/**
 * Opens the 缺 N 项 menu of picture `id`'s run button, as the run key asks where a click on it would: on whichever of its
 * run buttons shows (`useNeeding`). The inspector unfolds, as for 运行于, since its foot holds the button while the card
 * is drawn smaller, and the one of several pictures selected.
 */
export function askNeeds(store: Store, id: string): void {
  store.set({ inspectorFolded: false, needsAsked: id })
}

/**
 * Whether the menu of the run button of pictures `ids` (one, or several selected) is open, its 缺 N 项, the way out of
 * a declined workflow (DeclinedMenu) or of a 质量 the model has none of (TierMenu), or the ways to start (StartMenu), and
 * how to open or close it. `holds` says this is the run button the selection shows, which alone opens as the run key
 * asks (`askNeeds`); every one hears the ask, so none is left over for a button shown later. The menu closes once
 * nothing keeps them from running that it mends, so undoing what met the last need does not open it again by itself.
 */
export function useNeeding(store: Store, ids: readonly string[], holds: boolean): readonly [boolean, (open: boolean) => void] {
  const [open, setOpen] = useState(false)
  const asked = useStore(store, (s) => s.needsAsked !== null && ids.includes(s.needsAsked))
  const lacks = useStore(
    store,
    (s) => open && ids.some((id) => lacksOf(s, id) > 0 || declinedOf(s, id) || offTierOf(s, id) || startsOf(s, id)),
  )
  useEffect(() => {
    if (!asked) return
    store.set({ needsAsked: null })
    if (holds) setOpen(true)
  }, [asked, holds, store])
  useEffect(() => {
    if (open && !lacks) setOpen(false)
  }, [open, lacks])
  return [lacks, setOpen]
}

/**
 * The 缺 N 项 menu of a card that shows no run button, one hovered or among several selected, where its 重试 opens it
 * (`shown`) as the run button's does on the one card selected; nothing once the recipe lacks nothing.
 */
export function LacksMenu({
  store,
  id,
  recipe,
  made,
  shown,
}: {
  store: Store
  id: string
  recipe: Recipe
  made: Provenance | undefined
  shown: readonly [boolean, (open: boolean) => void]
}) {
  const needs = useLacks(store, recipe, made)
  return (
    needs && (
      <ReadinessChip
        store={store}
        state={needs}
        shown={shown}
        pictures={() => [id]}
        onUse={() => needs.fill && act.setRecipe(store, id, needs.fill)}
      />
    )
  )
}

/**
 * What the run button of a picture whose workflow its server's owner declined (无权限) opens: each such workflow by its
 * name, with its one way out, the default model in its place (SwapModel) in pictures `ids`, or, for a new picture not
 * made yet, by `put`. The recipe changes only once that is picked.
 */
export function DeclinedMenu({
  store,
  anchor,
  shown,
  rows,
  put,
}: {
  store: Store
  anchor: RefObject<HTMLElement | null>
  shown: readonly [boolean, (open: boolean) => void]
  rows: readonly { model: string; ids: readonly string[] }[]
  put?: (model: string) => void
}) {
  const backend = useStore(store, (s) => s.backend)
  const library = useStore(store, (s) => s.models.models)
  return (
    <RunMenu anchor={anchor} shown={shown}>
      {(close) =>
        rows.map(({ model, ids }) => (
          <div key={model} className="need-row">
            <span>工作流「{modelTitle(backend, library, { model, refs: [] })}」</span>
            <SwapModel store={store} ids={ids} close={close} {...(put ? { put } : {})} />
          </div>
        ))
      }
    </RunMenu>
  )
}

/**
 * What the run button of pictures `ids` at a 质量 their model has none of opens: each model that lacks one, with the one
 * way out, the highest 质量 it has in every such picture of it, as one step to undo. The recipes change only once that
 * is picked.
 */
export function TierMenu({
  store,
  anchor,
  shown,
  ids,
}: {
  store: Store
  anchor: RefObject<HTMLElement | null>
  shown: readonly [boolean, (open: boolean) => void]
  ids: readonly string[]
}) {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const recipes = ids.flatMap((id) => {
    const recipe = readImage(doc.nodes[id])?.recipe
    return recipe ? [{ id, recipe }] : []
  })
  return (
    <RunMenu anchor={anchor} shown={shown}>
      {(close) =>
        // Several backends may list a model, each with tiers of its own: it runs on the first (`unsupported`).
        [...new Set(recipes.map(({ recipe }) => recipe.model))].flatMap((id) => {
          const model = backend.models.find((m) => m.id === id)
          const best = model && bestTier(model)
          if (!model || best === undefined) return []
          const off = recipes.filter(({ recipe }) => recipe.model === id)
          const words = new Set(off.map(({ recipe }) => tierName(recipe.tier, model)))
          return [
            <div key={model.id} className="need-row">
              <span>{unfitWords.tier(model.name, [...words].join('」「'))}</span>
              <button
                className="link"
                onClick={() => {
                  close()
                  act.setRecipes(
                    store,
                    off.map(({ id, recipe }) => ({ id, recipe: { ...recipe, tier: best } })),
                  )
                }}
              >
                {toTier(best, model)}
              </button>
            </div>,
          ]
        })
      }
    </RunMenu>
  )
}
