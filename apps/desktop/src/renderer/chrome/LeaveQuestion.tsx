import { useLayoutEffect, useRef } from 'react'
import { holdModal } from '../modal'
import { useLeaveQuestion } from '../unsaved'
import { CopyWords } from './CopyWords'

/**
 * The question before another project opens, or the page is loaded anew, while edits of this one are not saved: to give
 * them up, or to stay, which Escape does too. The page says what can be done about them (`SaveProblem`). Their words can
 * be copied, as staying saves nothing where someone deleted the project.
 */
export function LeaveQuestion() {
  const question = useLeaveQuestion()
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    if (!question) return
    dialog.current!.showModal()
    return holdModal('unsaved', { above: true })
  }, [question])
  if (!question) return null
  const { left, then, answer } = question
  return (
    <dialog
      ref={dialog}
      className="leave-question"
      role="alertdialog"
      aria-label="有修改没有保存"
      onCancel={(e) => {
        e.preventDefault()
        answer(false)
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
        <CopyWords className="btn" />
        <button type="button" className="btn" autoFocus onClick={() => answer(false)}>
          取消
        </button>
      </div>
    </dialog>
  )
}
