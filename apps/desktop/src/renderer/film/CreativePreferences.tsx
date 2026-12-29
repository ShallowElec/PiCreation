import { useState } from 'react'
import type { CreativePreference } from '@picreation/kernel/shared/finish'
import type { Worded } from '@picreation/kernel/shared/reason'
import { wordsOf } from '../../shared/failure'
import { randomId } from '../bridge'
import { Said } from '../said'
import { Field } from './InspectorFields'
import type { FilmEditor } from './project'
import './inspector.css'

type Kind = CreativePreference['kind']
const names: Record<Kind, string> = { character: '角色', look: '画面风格', titles: '字幕与标题', sound: '声音', other: '其他' }
const kinds = Object.keys(names) as Kind[]
const limit = 1000

type Draft = { original?: CreativePreference; kind: Kind; text: string }

export function CreativePreferences({ editor, readOnly }: { editor: Pick<FilmEditor, 'film' | 'change'>; readOnly: boolean }) {
  const [draft, setDraft] = useState<Draft>()
  const [problem, setProblem] = useState<Worded>()
  const [saving, setSaving] = useState(false)
  const items = editor.film.preferences ?? []
  const groups = Object.groupBy(items, (item) => item.kind)
  const close = () => {
    setDraft(undefined)
    setProblem(undefined)
  }
  const save = async (remove = false) => {
    if (readOnly || !draft || saving) return
    const { original, kind } = draft
    const text = draft.text.trim()
    if (!remove && (!text || draft.text.length > limit)) return
    setSaving(true)
    try {
      const done = await editor.change(({ preferences = [], ...film }) => {
        if (!original) return { ...film, preferences: [...preferences, { id: randomId(), kind, text }] }
        const index = preferences.findIndex(({ id }) => id === original.id)
        const current = preferences[index]
        if (!current || current.kind !== original.kind || current.text !== original.text) {
          throw new Error('这条偏好已变更，请取消后重新选择')
        }
        const next = remove ? preferences.toSpliced(index, 1) : preferences.with(index, { id: original.id, kind, text })
        return next.length ? { ...film, preferences: next } : film
      })
      if (done) close()
      else setProblem({ message: '未能保存项目偏好，请检查编辑权限后重试' })
    } catch (reason) {
      setProblem(wordsOf(reason, '未能保存项目偏好，请重试'))
    } finally {
      setSaving(false)
    }
  }
  return (
    <section className="film-inspector-section film-preferences">
      <h3>项目偏好</h3>
      {!readOnly && draft && (
        <div className="film-inspector-section film-preference-editor">
          <Field label="分类">
            <select
              aria-label="偏好分类"
              value={draft.kind}
              disabled={saving}
              onChange={(event) => setDraft({ ...draft, kind: event.currentTarget.value as Kind })}
            >
              {kinds.map((kind) => (
                <option value={kind} key={kind}>
                  {names[kind]}
                </option>
              ))}
            </select>
          </Field>
          <textarea
            aria-label="偏好内容"
            autoFocus
            maxLength={limit}
            value={draft.text}
            disabled={saving}
            onChange={(event) => setDraft({ ...draft, text: event.currentTarget.value })}
            onKeyDown={(event) => {
              if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
              event.stopPropagation()
              close()
            }}
          />
          <div className="film-inspector-actions">
            <button type="button" disabled={saving || !draft.text.trim() || draft.text.length > limit} onClick={() => void save()}>
              {saving ? '保存中' : '保存偏好'}
            </button>
            <button type="button" disabled={saving} onClick={close}>
              取消
            </button>
            {draft.original && (
              <button type="button" className="film-inspector-danger" disabled={saving} onClick={() => void save(true)}>
                删除偏好
              </button>
            )}
            <small>
              {draft.text.length} / {limit}
            </small>
          </div>
          {problem && (
            <div role="alert" className="film-inspector-error">
              {problem.message}
              <Said text={problem.detail} />
            </div>
          )}
        </div>
      )}
      {!items.length && (readOnly || !draft) && <p className="film-inspector-note">还没有项目偏好</p>}
      {kinds.map((kind) => {
        const group = groups[kind]
        if (!group) return null
        return (
          <div key={kind}>
            <h4>{names[kind]}</h4>
            {group.map((item, index) => (
              <div className="film-inspector-actions film-preference" key={item.id}>
                <span>{item.text}</span>
                {!readOnly && !draft && (
                  <button
                    type="button"
                    aria-label={`编辑${names[kind]}偏好 ${index + 1}`}
                    onClick={() => setDraft({ original: item, kind, text: item.text })}
                  >
                    编辑
                  </button>
                )}
              </div>
            ))}
          </div>
        )
      })}
      {!readOnly && !draft && (
        <div className="film-inspector-actions">
          <button type="button" onClick={() => setDraft({ kind: 'character', text: '' })}>
            添加偏好
          </button>
        </div>
      )}
    </section>
  )
}
