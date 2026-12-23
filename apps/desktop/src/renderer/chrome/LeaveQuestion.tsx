import { useLayoutEffect, useRef } from 'react'
import { holdModal } from '../modal'
import { CANVAS } from '../places/places'
import type { Store } from '../store'
import { useLeaveQuestion } from '../unsaved'

/**
 * The question before another project opens, or the page is loaded anew, while edits of this one are not saved: to give
 * them up, or to go back to them, which Escape does too. There the page says what can be done about them (`SaveProblem`).
 */
export function LeaveQuestion({ store }: { store: Store }) {
  const question = useLeaveQuestion()
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    if (!question) return
    dialog.current!.showModal()
    return holdModal('unsaved', { above: true })
  }, [question])
  if (!question) return null
  const { left, then, answer } = question
  const goBack = () => {
    store.set({ home: false, library: false, place: CANVAS })
    answer(false)
  }
  return (
    <dialog
      ref={dialog}
      className="leave-question"
      role="alertdialog"
      aria-label="有修改没有保存"
      onCancel={(e) => {
        e.preventDefault()
        goBack()
      }}
    >
      <h2>有修改没有保存</h2>
      {left.map((what) => (
        <p key={what}>{what}</p>
      ))}
      <div>
        <button type="button" className="btn" onClick={() => answer(true)}>
          放弃并{then}
        </button>
        <button type="button" className="btn primary" autoFocus onClick={goBack}>
          回到项目
        </button>
      </div>
    </dialog>
  )
}
