import { useState } from 'react'
import * as icon from '../icons'
import type { FilmEditor } from './project'
import './project.css'

/**
 * What stands in the way of `editor`'s edits and only the person can settle: edits someone else's crossed, and what is
 * stored but cannot be read here, which nothing then writes over. A save that failed is the header's to tell.
 */
export function SaveProblem({ editor }: { editor: FilmEditor }) {
  const [confirm, setConfirm] = useState(false)
  const [read, setRead] = useState('')
  if (!editor.error || editor.status === 'failed' || editor.error === read) return null
  return (
    <div className="film-save-issue" role="alert">
      {editor.error}
      {editor.status === 'conflict' ? (
        <>
          <button
            type="button"
            onClick={() => {
              const url = URL.createObjectURL(new Blob([JSON.stringify(editor.film)], { type: 'application/json' }))
              const a = document.createElement('a')
              a.href = url
              a.download = '影片草稿.json'
              a.click()
              URL.revokeObjectURL(url)
            }}
          >
            保存副本
          </button>
          <button type="button" onClick={() => (confirm ? editor.reload() : setConfirm(true))}>
            {confirm ? '确认放弃本地修改' : '加载项目版本'}
          </button>
        </>
      ) : (
        <icon.CancelButton small label="关闭提示" onClick={() => setRead(editor.error)} />
      )}
    </div>
  )
}
