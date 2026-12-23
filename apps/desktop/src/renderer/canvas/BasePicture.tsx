/**
 * 原图 in the panel of a picture's page: with what it was made, to make it again, or, for a picture brought in, its file,
 * to put another in its place.
 */
import { freshness, promptOf, readImage, type ImageParams, type Recipe } from '@picreation/kernel/shared/image'
import * as act from '../actions'
import { Picture } from '../icons'
import { holds, useStore, type Store } from '../store'
import { Stat } from '../ui/labels'
import { askNeeds, choosePlace, RunButton, runOrFix, useNeeding, useRunGo } from './CardControls'
import { Bright, BusyAction, PagePanel, Progress } from './EditFoot'
import { mediaOf } from './EditLayer'
import { Reason, useRunReason } from './EditReason'
import type { EditPage } from './hooks/useEditPage'
import { OlderSettings, RecipeSections } from './Inspector'
import { PictureResults } from './PictureResults'
import { useDetailBodies } from './RecipeDetails'
import { Estimate, runsFree, useServerRate } from './RecipeBar'
import { isBusy, lastStepChecks, placesOf } from './stepState'

/** Why the last run of the picture itself failed; that of an edit step is said where the step is. */
const failureOf = ({ run }: EditPage): string | undefined => (run?.state === 'failed' && run.kind === 'generate' ? run.message : undefined)

export function OriginalPanel({ store, page, recipe }: { store: Store; page: EditPage; recipe: Recipe }) {
  const { node, doc: p, run } = page
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const mayRun = useStore(store, (s) => holds(s, 'run')) && mayEdit
  const own = useDetailBodies(store, node)
  const placing = useStore(store, (s) => s.choosingPlace === node)
  const fresh = useStore(store, (s) => freshness(s.doc, node))
  const free = useStore(store, (s) => runsFree(s.backend, [recipe.model]))
  const rate = useServerRate(store, [recipe.model])
  const needing = useNeeding(store, [node], true)
  const made = p.results[p.current]?.made
  const said = useRunGo(store, node, recipe, made?.provenance, run, fresh, [])
  const ran = useRunReason(store, page, failureOf(page))
  const busy = isBusy(run)
  const stop = said.blocked?.reason ?? said.input ?? said.refusal?.tip
  const reason = busy || stop === undefined ? ran : <Reason store={store} text={stop} />
  const go = () => void generate(store, node)
  // One name before and after a run, as every bright button has, but for a job that was lost, which it waits for; what
  // it takes stands beside it, as the others have it.
  const button = { ...said, label: said.lost ? said.label : p.results.length ? '重新生成' : '生成', estimate: null }
  return (
    <PagePanel
      store={store}
      page={page}
      name="原图"
      {...((mayRun || busy || reason) && {
        foot: (
          <>
            {reason}
            {busy ? <Progress store={store} page={page} /> : mayRun && <Estimate estimate={said.estimated} free={free} rate={rate} />}
          </>
        ),
        action:
          mayRun &&
          (busy ? (
            <BusyAction store={store} page={page} />
          ) : (
            <span className="edit-generate" data-edit-action>
              <RunButton store={store} id={node} run={run} go={go} needing={needing} said={button} />
            </span>
          )),
      })}
    >
      <PictureResults page={page} mayEdit={mayEdit} />
      {p.current < p.results.length - 1 && (
        <OlderSettings key={p.results[p.current]?.asset} store={store} id={node} p={p} recipe={recipe} mayEdit={mayEdit} />
      )}
      {own && (
        <RecipeSections
          store={store}
          id={node}
          recipe={recipe}
          lastSeed={made?.seed}
          bodies={own.bodies}
          vae={own.vae}
          lackedVae={own.lackedVae}
          choosing={[placing, (open) => store.set({ choosingPlace: open ? node : null })]}
          go={mayRun ? go : undefined}
          locked={!mayEdit}
        />
      )}
    </PagePanel>
  )
}

/** Makes picture `id` again with the words as they are in the field, or goes to what keeps it from running. */
async function generate(store: Store, id: string): Promise<void> {
  const p = readImage(store.state.doc.nodes[id])
  if (!p?.recipe) return
  const { doc, contributions, promptDraft: draft } = store.state
  // The price of its steps that the person pressed: one that comes during the waits below was never shown to them.
  const steps = placesOf(lastStepChecks(contributions.entries, id, true)?.checks.values() ?? [])
  const shown = Object.keys(steps).length ? { shown: { [id]: steps } } : undefined
  const prompt = draft?.id === id ? draft.text : act.latestPrompt(store, id)
  // A card of a shot goes on following it: its words are sent as the picture's own only once they say something else.
  if (prompt !== promptOf(doc, id, p.recipe).text) await act.setRecipe(store, id, { prompt })
  await store.caughtUp()
  runOrFix(
    store,
    id,
    { run: (node) => void act.started(store, [node], shown), askPrompt: (node) => store.set({ writePrompt: node }) },
    { choose: () => choosePlace(store, id), lacking: () => askNeeds(store, id) },
  )
}

export function ImportedPanel({ store, page }: { store: Store; page: EditPage }) {
  const { node, doc } = page
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const reason = useRunReason(store, page, failureOf(page))
  const file: ImageParams['results'][number] | undefined = doc.results[doc.current]
  // Only a picture has another file to put in its place (`image.replace`).
  const replaces = mayEdit && mediaOf(doc) === 'image'
  const busy = isBusy(page.run)
  return (
    <PagePanel
      store={store}
      page={page}
      name="原图"
      {...((replaces || busy || reason) && {
        foot: (
          <>
            {reason}
            {busy && <Progress store={store} page={page} />}
          </>
        ),
        action: busy ? (
          mayEdit && <BusyAction store={store} page={page} />
        ) : replaces ? (
          <Bright store={store} icon={<Picture />} label="替换" onPress={() => void act.replacePicture(store, node)} />
        ) : undefined,
      })}
    >
      <PictureResults page={page} mayEdit={mayEdit} />
      <div className="inspector-stats">
        <Stat label="文件">{doc.name || '未命名'}</Stat>
        {file && (
          <Stat label="尺寸" mono>
            {file.width} × {file.height}
          </Stat>
        )}
        <Stat label="来源">导入</Stat>
      </div>
    </PagePanel>
  )
}
