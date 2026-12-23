/** The original-picture body and action of the one-picture page. */
import { thumbUrl } from '@picreation/kernel/shared/api'
import { readImage, stillOf } from '@picreation/kernel/shared/image'
import * as act from '../actions'
import { holds, useStore, type Store } from '../store'
import { askNeeds, choosePlace, ModelChip, PromptField, runOrFix } from './CardControls'
import type { EditPage } from './hooks/useEditPage'

/** The original picture's prompt, model and result choices. */
export function BaseBody({ store, page }: { store: Store; page: EditPage }) {
  const p = page.doc
  const result = p.results[p.current]
  const still = result && stillOf(result)
  return (
    <section className="edit-panel-base">
      {still && <img src={thumbUrl(still, 512)} alt="当前图片" draggable={false} />}
      {!result && <p className="quiet">图片还没有结果</p>}
      {p.recipe ? (
        <>
          <PromptField store={store} id={page.node} recipe={p.recipe} run={() => void runBase(store, page.node)} />
          <div className="edit-panel-model">
            <span>模型</span>
            <ModelChip store={store} edit={act.pictureEdit(store, page.node)} recipe={p.recipe} />
          </div>
        </>
      ) : (
        <p className="quiet">导入图片 · {result ? `${result.width} × ${result.height}` : '没有文件'}</p>
      )}
    </section>
  )
}

/** The original picture's primary action. It commits the live prompt draft before taking the regular run-or-fix path. */
export function BaseAction({ store, page }: { store: Store; page: EditPage }) {
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  if (!page.doc.recipe)
    return (
      <button className="edit-panel-action" data-edit-action disabled={!mayEdit} onClick={() => void act.replacePicture(store, page.node)}>
        替换
      </button>
    )
  return (
    <button className="edit-panel-action" data-edit-action disabled={!mayRun} onClick={() => void runBase(store, page.node)}>
      重新生成
    </button>
  )
}

async function runBase(store: Store, id: string): Promise<void> {
  const p = readImage(store.state.doc.nodes[id])
  if (!p?.recipe) return
  const draft = store.state.promptDraft
  const prompt = draft?.id === id ? draft.text : act.latestPrompt(store, id)
  if (prompt !== p.recipe.prompt) await act.setRecipe(store, id, { prompt })
  await store.caughtUp()
  runOrFix(
    store,
    id,
    { run: (node) => void act.run(store, [node]), askPrompt: (node) => store.set({ writePrompt: node }) },
    { choose: () => choosePlace(store, id), lacking: () => askNeeds(store, id) },
  )
}
