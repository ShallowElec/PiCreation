import { thumbUrl } from '@picreation/kernel/shared/api'
import type { Entity, OpenFilm } from '@picreation/kernel/shared/film'
import { fitChange, type Recipe } from '@picreation/kernel/shared/image'
import type { Worded } from '@picreation/kernel/shared/reason'
import type { FilmSource } from '@picreation/kernel/shared/timeline'
import { useId, useState, type ChangeEvent } from 'react'
import { failureOf } from '../../shared/failure'
import * as act from '../actions'
import { api } from '../bridge'
import { DraftGo } from '../canvas/CardControls'
import { useNewPicture } from '../canvas/hooks/useNewPicture'
import { Said } from '../said'
import { holds, useStore, type Store } from '../store'
import { canvasMedia, lacksPicture } from './settingPictures'
import './library.css'

/**
 * The three ways to give setting `entity` a picture, where it is missed: one of the canvas or the film's materials, a file,
 * or one made from its 说明, which then stands first among those of the canvas. `give` takes the one chosen.
 */
export function SettingPicture({
  store,
  film,
  entity,
  give,
}: {
  store: Store
  film: OpenFilm
  entity: Entity
  give(source: FilmSource): void
}) {
  useStore(store, (s) => s.doc)
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const [open, setOpen] = useState(() => lacksPicture(entity))
  const [problem, setProblem] = useState<Worded | null>(null)
  const [importing, setImporting] = useState(false)
  const [made, setMade] = useState<string | null>(null)
  const list = useId()
  const current = entity.revisions.find(({ id }) => id === entity.current)
  const own = new Set(current?.references.map(({ asset }) => asset))
  const seen = new Set(own)
  const choices = [...canvasMedia(store), ...film.materials.map(({ source }) => source)]
    .filter(({ kind, asset }) => kind === 'image' && !seen.has(asset) && seen.add(asset))
    .toSorted((a, b) => Number(b.nodeId === made && made !== null) - Number(a.nodeId === made && made !== null))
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
        {mayRun && <FromNotes key={entity.current} store={store} entity={entity} made={made} setMade={setMade} />}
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

/** 生成 of a picture of `entity` from its 说明, as a card of the canvas. */
function FromNotes({ store, entity, made, setMade }: { store: Store; entity: Entity; made: string | null; setMade(id: string): void }) {
  const { notes = '', avoid = '' } = entity.revisions.find(({ id }) => id === entity.current) ?? {}
  const [base, setBase] = useState(() => act.newRecipe(store))
  const recipe: Recipe = { ...base, prompt: `${entity.name}：${notes.trim()}`, negative: avoid }
  const wordless = !notes.trim()
  const running = useStore(store, (s) => {
    const run = made === null ? undefined : s.runs.get(made)
    return run?.state === 'queued' || run?.state === 'running'
  })
  const { blocked, issue, menu, go, cost } = useNewPicture({
    store,
    recipe,
    inputs: [],
    change: setBase,
    create: (cost) => void act.makePicture(store, recipe, cost).then((id) => id && setMade(id)),
  })
  if (running) return <span role="status">正在生成</span>
  return (
    <span className="setting-picture-make" data-tip={wordless ? '先填写说明' : '用说明生成'}>
      <DraftGo
        store={store}
        recipe={recipe}
        cost={cost}
        blocked={blocked}
        issue={issue}
        wordless={wordless && !blocked && !issue}
        go={go}
        menu={menu}
        put={(model) => setBase((now) => fitChange(now, { model }, store.state.backend))}
      />
    </span>
  )
}
