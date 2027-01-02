import type { Entity, OpenFilm } from '@picreation/kernel/shared/film'
import { lacksPicture, revised, withCurrent, withLatest } from '@picreation/kernel/shared/settingPictures'
import { useState } from 'react'
import { randomId } from '../bridge'
import { OlderElsewhere } from '../film/OlderElsewhere'
import { changeFilm } from '../film/project'
import { SettingNotes, SettingPicture } from '../film/SettingPicture'
import { givePicture } from '../film/settingPictures'
import type { Store } from '../store'
import { Status } from '../ui/labels'
import type { BoardRow } from './boardRows'

/** Each setting appears once, even when several shots need its picture or a newer version. */
function episodeIssues(rows: readonly BoardRow[]) {
  const missing = new Map<string, Entity>()
  const older = new Map<string, Entity>()
  for (const { refStatus } of rows) {
    for (const entity of refStatus.missing) missing.set(entity.id, entity)
    for (const entity of refStatus.older) older.set(entity.id, entity)
  }
  return { missing: [...missing.values()], older: [...older.values()] }
}

/** A pictured setting is frozen. Keep the previous version for every other shot, including unfinished ones. */
function EditDescription({ store, entity, shot }: { store: Store; entity: Entity; shot: string }) {
  const [typed, type] = useState<string>()
  const save = (notes: string) => {
    const id = randomId()
    void changeFilm(store, (now) => {
      const entities = now.entities.map((item) => (item.id === entity.id ? revised(item, { notes }, id) : item))
      return withLatest({ ...now, entities }, entity.id, { shot })
    }).then((saved) => {
      if (saved) type((text) => (text === notes ? undefined : text))
    })
  }
  return (
    <div className="detail-field">
      <span>{entity.name}的说明</span>
      <SettingNotes entity={entity} as="input" frozen typed={typed} type={type} write={save} save={save}>
        <small>只更新此镜</small>
      </SettingNotes>
    </div>
  )
}

export function BoardReferences(props: { store: Store; film: OpenFilm } & ({ row: BoardRow } | { rows: readonly BoardRow[] })) {
  const { store, film } = props
  const only = 'row' in props ? props.row.shot.id : undefined
  const { missing, older } = 'row' in props ? props.row.refStatus : episodeIssues(props.rows)
  const named = only === undefined || missing.length > 1
  return (
    <>
      {'row' in props && props.row.refStatus.detail && (
        <>
          <p className="shot-reference-detail">{props.row.refStatus.detail}</p>
          {props.row.refStatus.editable.map((entity) => (
            <EditDescription key={entity.id} store={store} entity={entity} shot={props.row.shot.id} />
          ))}
        </>
      )}
      {missing.map((entity) => (
        <div key={entity.id} className="board-lacking">
          {named && <b>{entity.name}</b>}
          {named && <Status tone="warn">缺图</Status>}
          {lacksPicture(entity) ? (
            <SettingPicture writes store={store} film={film} entity={entity} give={(source) => void givePicture(store, entity, source)} />
          ) : (
            <button type="button" className="story-btn xs" onClick={() => void changeFilm(store, (now) => withCurrent(now, entity.id))}>
              更新版本
            </button>
          )}
        </div>
      ))}
      {older.map((entity) => (
        <div key={entity.id} className="board-lacking">
          <b>{entity.name}</b>
          <Status tone="warn">旧版</Status>
          <button
            type="button"
            className="story-btn xs"
            aria-label={`更新「${entity.name}」`}
            onClick={() =>
              void changeFilm(store, (now) =>
                withLatest(now, entity.id, only === undefined ? { episodes: [film.activeEpisode] } : { shot: only }),
              )
            }
          >
            {only === undefined ? '全部更新' : '更新版本'}
          </button>
          {only === undefined && (
            <OlderElsewhere film={film} entity={entity} change={(next) => changeFilm(store, next)} className="story-btn xs" />
          )}
        </div>
      ))}
    </>
  )
}
