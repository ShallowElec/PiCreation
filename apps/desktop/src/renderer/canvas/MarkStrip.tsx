/**
 * How to mark the part of the picture a tool works on, along the top of its page: there only with a tool that takes a
 * part. With one that works on the whole picture as well it is one quiet button, 选区, which opens the ways to mark and,
 * pressed again, folds them and keeps the mark. A tool that works on each mark at once has no mark to add to, turn round
 * or clear. While the picture runs it waits, dimmed.
 */
import type { ReactNode } from 'react'
import { readImage } from '@picreation/kernel/shared/image'
import { SettingsText } from '../chrome/settings/sections'
import { Area, Lasso, Minus, ObjectSelect, Pencil, Plus } from '../icons'
import { useKeyOf } from '../registry'
import { Said } from '../said'
import { holds, useStore, type Store } from '../store'
import { stored, useUnstored } from '../unsaved'
import { taskBlocker, toolIn, useToolNeeds } from './EditLayer'
import { maskIn } from './editPage'
import { FirstUse } from './FirstUse'
import type { EditPage } from './hooks/useEditPage'
import { BRUSH, chooseMaskMode, dropSearch, eraseMask, invertMask, sizeBrush, useMaskTool, type MaskMode } from './MaskTool'
import { OBJECT_TASK, OBJECT_TASKS, runTaskOn, SmallToolPlace, useTaskPlatform } from './objectPlace'

const WAYS: { mode: MaskMode; name: string; command: 'maskBrush' | 'maskLasso' | 'maskObject'; icon: ReactNode }[] = [
  { mode: 'brush', name: '画笔', command: 'maskBrush', icon: <Pencil /> },
  { mode: 'lasso', name: '套索', command: 'maskLasso', icon: <Lasso /> },
  { mode: 'object', name: '选择对象', command: 'maskObject', icon: <ObjectSelect /> },
]

export function MarkStrip({ store, page }: { store: Store; page: EditPage }) {
  const { mode, size, erase, status } = useMaskTool()
  const keyOf = useKeyOf(store)
  const cannotSelect = useStore(store, (s) => taskBlocker(OBJECT_TASK, s.backend, holds(s, 'admin')))
  const platform = useTaskPlatform(store, OBJECT_TASK)
  const { link, c, file } = page
  const { both } = useToolNeeds(store, page, link?.step.settings ?? {})
  // The panel says what was not stored and stores it again; turned round meanwhile, the mask would lack it.
  const lost = useUnstored(file) !== undefined
  const tool = toolIn(c)
  if (page.at.marks === 'none' || !link || !tool || !c) return null
  const mask = maskIn(c, link.step.settings)
  const picture = link.in
  const inverted = async () => {
    // An object found while the mask is turned round would be put on the one before.
    dropSearch()
    if (!picture || !(await stored(file))) return
    // As the step is by now: a stroke that was still being stored is in it.
    const now = readImage(store.state.doc.nodes[page.node])?.steps.find((s) => s.id === link.step.id) ?? link.step
    const mask = maskIn(c, now.settings)
    page.set.now({ [tool.key]: await invertMask(mask, picture.width, picture.height) }, { [tool.key]: mask })
  }
  const open = page.at.marks === 'ways'
  const brushSize = `${Math.round(size * 100)}%`
  return (
    <div className="edit-marks" role="toolbar" aria-label="选区" inert={open && page.at.pointer === 'arrow'}>
      {!('required' in c.data.settings[tool.key]!) && (
        <button
          aria-label="选区"
          aria-expanded={open}
          data-tip="只改选中的部分"
          className={open ? 'on' : undefined}
          onClick={() => page.do.mark(!open)}
        >
          <Area />
          <span>选区</span>
        </button>
      )}
      {open && (
        <>
          <div className="marks-below">
            {status && (
              <div className="mark-status" role={status.bad ? 'alert' : 'status'}>
                <span>
                  <SettingsText store={store} text={status.text} />
                </span>
                {status.again && (
                  <button className="link" onClick={status.again}>
                    重试
                  </button>
                )}
                <Said text={status.detail} />
              </div>
            )}
            {mode === 'object' && !platform?.chosen && !both && (
              <FirstUse
                store={store}
                tasks={OBJECT_TASKS}
                name="选择对象"
                elsewhere={platform && { ...platform, onUse: () => runTaskOn(store, OBJECT_TASK, platform.place) }}
                onCancel={() => chooseMaskMode('brush')}
              />
            )}
          </div>
          {WAYS.map((w) => {
            const off = w.mode === 'object' ? cannotSelect : undefined
            const on = mode === w.mode && !off
            return (
              <button
                key={w.mode}
                className={on ? 'on' : undefined}
                aria-label={w.name}
                aria-pressed={on}
                aria-disabled={off === undefined ? undefined : 'true'}
                data-tip={off ?? `${w.name} ${keyOf(w.command)}`}
                aria-description={off}
                onClick={() => page.do.markWith(w.mode)}
              >
                {w.icon}
                <span>{w.name}</span>
              </button>
            )
          })}
          {!page.once && (
            <>
              <i />
              <button
                className={`square${erase ? '' : ' on'}`}
                aria-label="添加"
                aria-pressed={!erase}
                data-tip="添加"
                onClick={() => eraseMask(false)}
              >
                <Plus />
              </button>
              <button
                className={`square${erase ? ' on' : ''}`}
                aria-label="减去"
                aria-pressed={erase}
                data-tip="减去（或按住 Alt）"
                onClick={() => eraseMask(true)}
              >
                <Minus />
              </button>
            </>
          )}
          {mode === 'brush' && (
            <>
              {/* Beside the slider alone, ＋ and − would read as its ends. */}
              <i />
              <label className="edit-size" data-tip={`大小 ${keyOf('brushSmaller')} ${keyOf('brushLarger')}`}>
                <input
                  type="range"
                  aria-label="大小"
                  aria-valuetext={brushSize}
                  min={BRUSH.min}
                  max={BRUSH.max}
                  step={BRUSH.step}
                  value={size}
                  onChange={(e) => sizeBrush(Number(e.target.value))}
                />
                <span aria-hidden="true">{brushSize}</span>
              </label>
            </>
          )}
          {!page.once && (
            <>
              <i />
              <button className="word" disabled={mask === null || lost} onClick={() => page.set.once(inverted(), inverted)}>
                反选
              </button>
              <button className="word" disabled={mask === null} onClick={() => page.set.now({ [tool.key]: null })}>
                清除
              </button>
            </>
          )}
          {mode === 'object' && platform?.chosen && (
            <>
              <i />
              <SmallToolPlace store={store} tasks={OBJECT_TASKS} platform={platform} away />
            </>
          )}
        </>
      )}
    </div>
  )
}
