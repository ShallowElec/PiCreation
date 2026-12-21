/**
 * The empty canvas: on a page that may only look, one line that it is empty; on a page that can make pictures,
 * 从这里开始 over the four things a board most often starts with, which add as the add panel's rows of the same names
 * do; the add panel itself, opened under its button; the gestures that add without a button; and the sample board,
 * when the app came with one. Presses between them reach the canvas, so a double-click anywhere still makes a picture
 * there.
 */
import { useEffect, useState } from 'react'
import * as act from '../actions'
import { api } from '../bridge'
import { useOpenSample } from '../firstRun/sample'
import * as icon from '../icons'
import { useKeyOf } from '../registry'
import { holds, useStore, type Store } from '../store'
import { PANEL, TILES } from './AddPanel'
import { starterRows, type AddRow } from './addRows'
import type { Point } from './camera'

/** Whether the app came with a sample board, which does not change while it runs: asked once, again after a failure. */
let shipped: Promise<boolean> | undefined
const sampleShipped = () =>
  (shipped ??= api.firstRun().then(
    (info) => info.sampleBoard,
    (error: unknown) => {
      shipped = undefined
      throw error
    },
  ))

export function Starters({
  store,
  pick,
  add,
  story,
}: {
  store: Store
  pick(row: AddRow): void
  add(at: Point): void
  story(at: Point): void
}) {
  const backend = useStore(store, (s) => s.backend)
  const envs = useStore(store, (s) => s.envs)
  const doc = useStore(store, (s) => s.doc)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  // The sample board opens as a project of one's own, which an editor of someone else's projects may not make.
  const mayOwn = useStore(store, (s) => holds(s, 'own'))
  const keyOf = useKeyOf(store)
  const rows = starterRows({ backend, doc, envs })
  const imported = rows.find((row) => row.action.do === 'import')
  const [sample, setSample] = useState(false)
  const opener = useOpenSample()
  useEffect(() => {
    if (!mayOwn) return
    let live = true
    sampleShipped().then((has) => live && setSample(has), act.failed)
    return () => {
      live = false
    }
  }, [mayOwn])
  // A page that may only look has nothing to start; it says the canvas is empty, not broken.
  if (!mayEdit)
    return (
      <div className="starters" role="status">
        <p className="starters-empty">画布上还没有内容</p>
      </div>
    )
  return (
    <div className="starters" role="region" aria-label="从这里开始">
      <h2>从这里开始</h2>
      <div className="starter-cards">
        {rows.map((row) => {
          const Tile = TILES[row.tile]
          return (
            <button
              key={row.key}
              className={`starter tile-${row.tile}`}
              aria-disabled={!!row.disabled}
              aria-label={row.disabled ? `${row.name}：${row.disabled}` : row.name}
              onClick={() => !row.disabled && pick(row)}
            >
              <span className="add-tile">
                <Tile />
              </span>
              <span className="starter-text">
                <span className="starter-name">{row.name}</span>
                {row.disabled && <small>{row.disabled}</small>}
              </span>
            </button>
          )
        })}
      </div>
      <div className="starter-actions">
        <button
          className="starter-add"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect()
            add({ x: r.left + r.width / 2 - PANEL.w / 2, y: r.bottom + 8 })
          }}
        >
          <icon.Plus />
          添加
          <kbd>{keyOf('add')}</kbd>
        </button>
        <button
          className="starter-story"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect()
            story({ x: r.left + r.width / 2, y: r.top + r.height / 2 })
          }}
        >
          <icon.Frame />
          写剧本
        </button>
        <button className="starter-story" onClick={() => store.set({ workspace: 'board' })}>
          <icon.Frame />
          从分镜开始
        </button>
        <button className="starter-add" disabled={!imported} onClick={() => imported && pick(imported)}>
          <icon.Plus />
          导入图片或视频
        </button>
        <button className="starter-story" onClick={() => store.set({ workspace: 'edit' })}>
          <icon.Frame />
          开始剪辑
        </button>
      </div>
      <p className="starter-hint">剧本、分镜、素材和剪辑不需要模型。</p>
      {mayOwn && sample && (
        <button className="starter-sample" disabled={opener.opening} onClick={opener.open}>
          <icon.Sheet />
          打开示例项目
        </button>
      )}
    </div>
  )
}
