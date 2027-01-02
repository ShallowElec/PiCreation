import { fitChange, PROMPT, runnableModels, type ImageParams, type Input, type Recipe, type Socket } from '@picreation/kernel/shared/image'
import { useEffect, useRef, useState, type RefObject } from 'react'
import * as act from '../../actions'
import { translating, type PromptKey } from '../../actions/translation'
import { jump } from '../../places/places'
import { useStore, type Store } from '../../store'
import { toast } from '../../toast'
import { BLOCKED, blockedTip } from '../../ui/labels'
import { cardInputIssue, draftBlocker, engineWay, startsFrom } from '../CardControls'
import type { PlaceBlocker } from '../ModelPicker'
import type { SaidCost } from '../prices'
import { useNewCost } from './useCheck'

/** A picture that nobody has told whom it shows. */
const OF_NOTHING = {}

/**
 * A new picture's `recipe` while it is written, on its card (DraftCard) or on the empty canvas (Starters): the model it
 * is given once one can run, what keeps it from being made, and what its 生成 button does, which `runKey` holds while
 * it shows, so Ctrl+Enter does it too with the keys elsewhere. `create` makes the picture, and a copy with each of
 * `others`, at what the button says that they cost (`cost`, DraftGo), nothing while it says none; `inputs` are what feeds
 * it, by role, and `of` whose settings it goes by. `picked` says that the person had picked its model before it showed here.
 */
export function useNewPicture({
  store,
  target,
  recipe,
  picked,
  chooseModel,
  others = [],
  inputs,
  of = OF_NOTHING,
  creativeProblem,
  change,
  create,
  runKey,
}: {
  store: Store
  target: PromptKey
  recipe: Recipe
  picked?: boolean | undefined
  chooseModel?(): void
  others?: readonly act.ModelPick[]
  inputs: readonly { from: string; role: Socket }[]
  of?: Pick<ImageParams, 'shotId' | 'cast' | 'castOut'>
  creativeProblem?: string | undefined
  change(update: (recipe: Recipe) => Recipe): void
  create(cost: SaidCost | undefined): void
  runKey?: RefObject<(() => void) | null> | undefined
}) {
  const backend = useStore(store, (s) => s.backend)
  const envs = useStore(store, (s) => s.envs)
  /** Its 运行于 chooser, which a run that must first be told where opens. */
  const choosing = useState(false)
  const runnable = runnableModels(backend)
  // The model the picture was given, not picked. One written before any model could run, as in the first seconds after
  // launch, gets the one a new picture would start on once one can; a model the person picked stays, and so does one a
  // ref names, as a model dragged from the 模型库 that nothing here runs: the card says what it lacks.
  const given = useRef(picked ? undefined : recipe.model)
  const named = recipe.refs.some((r) => r.kind === 'model')
  const refill = runnable.length > 0 && recipe.model === given.current && !named && !runnable.some((m) => m.id === recipe.model)
  const latest = useRef(change)
  latest.current = change
  useEffect(() => {
    if (!refill) return
    const { model, tier } = act.newRecipe(store)
    given.current = model
    latest.current((r) => fitChange(r, { model, tier }, store.state.backend))
  }, [refill, store])
  // A model with no provider has no place blocker. A copy must wait for a deliberate replacement instead of running it.
  const missing = picked && !backend.models.some((m) => m.id === recipe.model)
  const blocked: PlaceBlocker | null =
    draftBlocker(backend, recipe, envs) ??
    (missing
      ? backend.starting
        ? { reason: '正在读取模型', label: '加载中', fix: 'wait' }
        : { reason: blockedTip('uninstalled', '找不到所选模型，请换个模型'), label: BLOCKED.uninstalled, fix: 'model' }
      : null)
  const sockets = inputs.map((i) => i.role)
  const sent = useStore(store, (s) => act.newCast(s, of, inputs, recipe).reduce((n, one) => n + one.adds.length, 0))
  for (let i = 0; i < sent; i++) sockets.push('reference')
  const issue = cardInputIssue(backend, recipe, sockets) ?? creativeProblem ?? null
  const cost = useNewCost(
    store,
    recipe,
    others,
    inputs.flatMap(({ from, role }): Omit<Input, 'asset'>[] => (role === PROMPT ? [] : [{ role, node: from }])),
    of,
    sockets,
  )
  const starts = startsFrom(backend, blocked)
  // Its run button's menu: the way out of a workflow its server's owner declined, where nothing changes the recipe until
  // 换成默认模型 there is picked, or the ways to start while nothing can run. It closes once neither is the fix.
  const [menuOpen, setMenu] = useState(false)
  const shut = menuOpen && !starts && blocked?.fix !== 'swap'
  useEffect(() => {
    if (shut) setMenu(false)
  }, [shut])
  const go = () => {
    if (!blocked) {
      if (issue) {
        toast(issue)
        return
      }
      if (!translating(store, [target])) create(cost?.said)
    } else if (blocked.fix === 'choose') choosing[1](true)
    else if (blocked.fix === 'model' && chooseModel) chooseModel()
    else if (blocked.fix === 'swap' || starts) setMenu(true)
    // A workflow that waits for its server's owner has nothing for the person to do.
    else if (blocked.fix !== 'wait') jump(store, engineWay(store.state.plugins.plugins, blocked).at)
  }
  useEffect(() => {
    if (!runKey) return
    runKey.current = go
    return () => void (runKey.current = null)
  })
  return {
    blocked,
    issue,
    starts,
    choosing,
    draft: { recipe, sockets },
    menu: [menuOpen, setMenu] as const,
    go,
    cost,
    /** Something can run and the recipe has its model, whether that one can run or not. */
    ready: runnable.length > 0 && !refill,
  }
}
