import { thumbUrl } from '@picreation/kernel/shared/api'
import type { Entity, OpenFilm } from '@picreation/kernel/shared/film'
import { draftSampling, fitChange, readImage, type Recipe } from '@picreation/kernel/shared/image'
import { readsNoChinese, withEnglish } from '@picreation/kernel/shared/promptLanguage'
import { withAvoided } from '@picreation/kernel/shared/shotWords'
import type { Worded } from '@picreation/kernel/shared/reason'
import type { FilmSource } from '@picreation/kernel/shared/timeline'
import { useId, useState, type ChangeEvent, type ReactNode } from 'react'
import { failureOf } from '../../shared/failure'
import * as act from '../actions'
import { api, randomId } from '../bridge'
import { cancelLabel, DraftGo, isStopping } from '../canvas/CardControls'
import { EnglishPrompt } from '../canvas/EnglishPrompt'
import { useNewPicture } from '../canvas/hooks/useNewPicture'
import { waiting, waitText } from '../canvas/RecipeBar'
import { Said } from '../said'
import { holds, useStore, type Store } from '../store'
import { changeFilm } from './project'
import { isFrozen, lacksPicture, withNotes } from '@picreation/kernel/shared/settingPictures'
import { canvasMedia, madeHere, makeFor } from './settingPictures'
import './library.css'

/**
 * The three ways to give setting `entity` a picture, where it is missed: one of the canvas or the film's materials, a file,
 * or one made from its 说明, which is its main one by itself where it has none, and stands first among those of the canvas.
 * `give` takes the one chosen. `writes` has the 说明 written here too, where nothing else on the page does.
 */
export function SettingPicture({
  store,
  film,
  entity,
  give,
  writes,
}: {
  store: Store
  film: OpenFilm
  entity: Entity
  give(source: FilmSource): void
  writes?: boolean
}) {
  useStore(store, (s) => s.doc)
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const [open, setOpen] = useState(() => lacksPicture(entity))
  const [problem, setProblem] = useState<Worded | null>(null)
  const [importing, setImporting] = useState(false)
  const [typed, setTyped] = useState<string>()
  /** Has what was written be the 说明 of a new version. */
  const keep = async (visit?: string): Promise<boolean> => {
    if (!isUnsaved(entity, typed)) return true
    const kept = await changeFilm(store, (now) => withNotes(now, entity.id, typed, randomId()), visit === undefined ? {} : { visit })
    if (kept) setTyped((now) => (now === typed ? undefined : now))
    return kept
  }
  const made = madeHere(store, entity.id)
  // One that shows somebody else is not a picture of this one.
  const taken = new Set(
    film.entities.flatMap(({ id, revisions }) =>
      id === entity.id ? [] : revisions.flatMap((r) => r.references.map(({ asset }) => asset)),
    ),
  )
  const list = useId()
  const current = entity.revisions.find(({ id }) => id === entity.current)
  const own = new Set(current?.references.map(({ asset }) => asset))
  const seen = new Set(own)
  const choices = [...canvasMedia(store), ...film.materials.map(({ source }) => source)]
    .filter(
      ({ kind, asset, nodeId = '' }) =>
        kind === 'image' && !taken.has(asset) && !made.others.has(nodeId) && !seen.has(asset) && seen.add(asset),
    )
    .toSorted((a, b) => Number(made.own.has(b.nodeId ?? '')) - Number(made.own.has(a.nodeId ?? '')))
  const upload = async (event: ChangeEvent<HTMLInputElement>) => {
    const [file] = event.target.files ?? []
    event.target.value = ''
    if (!file) return
    setProblem(null)
    setImporting(true)
    try {
      const asset = await api.importImage(new Uint8Array(await file.arrayBuffer()))
      give({ asset, kind: 'image', name: file.name.replace(/\.[^.]+$/, '') || entity.name })
    } catch (reason) {
      setProblem(failureOf('导入失败', reason))
    } finally {
      setImporting(false)
    }
  }
  return (
    <div className="setting-picture" role="group" aria-label={`${entity.name} 参考图`}>
      {writes && (
        <SettingNotes
          entity={entity}
          as="input"
          frozen={isFrozen(film, store.state.doc.nodes, entity)}
          typed={typed}
          type={setTyped}
          write={(notes) => void changeFilm(store, (now) => withNotes(now, entity.id, notes))}
          save={() => void keep()}
        />
      )}
      <div className="setting-picture-ways">
        <button
          type="button"
          aria-expanded={open && choices.length > 0}
          aria-controls={list}
          disabled={!choices.length}
          onClick={() => setOpen(!open)}
        >
          选择图片
        </button>
        <label className={importing ? 'busy' : undefined}>
          {importing ? '正在导入' : '上传'}
          <input
            type="file"
            accept="image/*"
            aria-label={`上传「${entity.name}」的参考图`}
            disabled={importing}
            onChange={(event) => void upload(event)}
          />
        </label>
        {mayRun && <FromNotes store={store} entity={entity} {...(isUnsaved(entity, typed) && { typed, keep })} />}
      </div>
      {open && choices.length > 0 && (
        <div className="setting-picture-choices" id={list}>
          {choices.map((source) => (
            <button
              key={source.asset}
              type="button"
              aria-label={`添加图片：${source.name}`}
              data-tip={source.name}
              onClick={() => {
                setOpen(false)
                give(source)
              }}
            >
              <img src={thumbUrl(source.asset)} alt="" loading="lazy" />
            </button>
          ))}
        </div>
      )}
      {problem && (
        <div className="setting-picture-problem" role="alert">
          {problem.message}
          <Said text={problem.detail} />
        </div>
      )}
    </div>
  )
}

/** Whether `typed` is a 说明 of `entity` that is not saved yet. */
export const isUnsaved = (entity: Entity, typed: string | undefined): typed is string =>
  typed !== undefined && typed !== entity.revisions.find(({ id }) => id === entity.current)?.notes

/**
 * The field of `entity`'s 说明. Of a version that stays as it is (`frozen`), what is written waits as `typed` until
 * 保存新版本 makes it the next one's; it stays in the field whichever version the setting goes on to meanwhile.
 */
export function SettingNotes({
  entity,
  as: Field,
  frozen,
  typed,
  type,
  write,
  save,
  children,
}: {
  entity: Entity
  as: 'input' | 'textarea'
  frozen: boolean
  typed: string | undefined
  /** Takes what is written, or undefined once that is what is saved. */
  type(notes: string | undefined): void
  write(notes: string): void
  save(notes: string): void
  children?: ReactNode
}) {
  const { notes = '' } = entity.revisions.find(({ id }) => id === entity.current) ?? {}
  const waits = isUnsaved(entity, typed)
  const text = waits ? typed : notes
  return (
    <>
      <Field
        className={Field === 'input' ? 'setting-picture-notes' : undefined}
        aria-label={`${entity.name} 说明`}
        placeholder="说明"
        value={text}
        onChange={({ target }: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
          if (frozen || waits) type(target.value === notes ? undefined : target.value)
          else write(target.value)
        }}
      />
      {(waits || (frozen && Field === 'textarea')) && (
        <div className="film-library-frozen">
          {children}
          <button type="button" onClick={() => save(text)}>
            保存新版本
          </button>
        </div>
      )}
    </>
  )
}

/** 生成 of a picture of `entity` from its 说明, as a card of the canvas. */
function FromNotes({
  store,
  entity,
  typed,
  keep,
}: {
  store: Store
  entity: Entity
  /** Written but not saved yet: `keep` saves it before the picture is made of it. */
  typed?: string
  keep?: (visit: string) => Promise<boolean>
}) {
  const { notes: saved = '', avoid = '' } = entity.revisions.find(({ id }) => id === entity.current) ?? {}
  const notes = typed ?? saved
  const [base, setBase] = useState(() => act.newRecipe(store))
  const change = (update: (recipe: Recipe) => Recipe) => setBase((now) => draftSampling(now, update(now), store.state.backend))
  const own = { ...base, prompt: `${entity.name}：${notes.trim()}`, negative: withAvoided(base.negative, [{ avoid }]) }
  // Saving the notes as another version changes its id, not the words already sent to 小派.
  const target = JSON.stringify(['setting', entity.id, own.model, own.prompt, own.negative])
  const words = useStore(store, (s) => s.settingEnglish.get(target))
  const unread = useStore(store, (s) => readsNoChinese(s.backend.models.find((model) => model.id === base.model)))
  const recipe = unread && words ? withEnglish(own, own, words) : own
  const wordless = !notes.trim()
  // One ordered before the page was loaded anew, or on another page, is known by its words.
  const run = useStore(store, (s) =>
    [...s.runs.values()].find(
      ({ node, state }) =>
        ['queued', 'running'].includes(state) &&
        (madeHere(store, entity.id).own.has(node) || readImage(s.doc.nodes[node])?.recipe?.prompt === recipe.prompt),
    ),
  )
  const ordering = useStore(store, (s) => s.starting.has(entity.id))
  const { blocked, issue, menu, go, cost } = useNewPicture({
    store,
    target,
    recipe,
    inputs: [],
    change,
    create: (cost) => void makeFor(store, entity, recipe, cost, keep),
  })
  if (run || ordering)
    return (
      <>
        <span role="status">{waiting(run) ? waitText(run) : '生成中'}</span>
        {run && (
          <button type="button" disabled={isStopping(run)} onClick={() => act.stopRun(store, run.node)}>
            {cancelLabel(run)}
          </button>
        )}
      </>
    )
  return (
    <>
      <span className="setting-picture-make">
        <DraftGo
          store={store}
          recipe={recipe}
          cost={cost}
          blocked={blocked}
          issue={issue}
          wordless={wordless && !blocked && !issue && '先填写说明'}
          go={go}
          menu={menu}
          keyless
          put={(model) => change((now) => fitChange(now, { model }, store.state.backend))}
        />
      </span>
      {!wordless && (
        <EnglishPrompt
          store={store}
          runs={recipe}
          target={{
            key: target,
            put: (words) => {
              const settingEnglish = new Map(store.state.settingEnglish)
              settingEnglish.set(target, withEnglish(recipe, recipe, words).english!)
              store.set({ settingEnglish })
            },
            drop: () => {
              const settingEnglish = new Map(store.state.settingEnglish)
              settingEnglish.delete(target)
              store.set({ settingEnglish })
            },
          }}
        />
      )}
    </>
  )
}
