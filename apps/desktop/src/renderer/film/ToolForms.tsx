import { Activity, memo, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

/** One out of sight stays as it was left: it neither follows the playhead nor draws until it is back. */
const Form = memo(
  function Form({ shown, children }: { shown: boolean; children: ReactNode }) {
    return (
      <Activity mode={shown ? 'visible' : 'hidden'}>
        <div className="ai-form" hidden={!shown}>
          {children}
        </div>
      </Activity>
    )
  },
  (was, next) => !was.shown && !next.shown,
)

/** The forms of the tools opened so far, of which `tool`'s shows: what is typed in one is there on the way back to it. */
export function ToolForms<T extends string>({ tool, children }: { tool: T | undefined; children(tool: T): ReactNode }) {
  const [opened, open] = useState<readonly T[]>([])
  if (tool !== undefined && !opened.includes(tool)) open([...opened, tool])
  return opened.map((name) => (
    <Form key={name} shown={name === tool}>
      {children(name)}
    </Form>
  ))
}

interface FootProps {
  /** The panel's foot, which shows whichever tool is in hand. */
  slot: HTMLElement | null
  /** The tool the job was started at, when another one is in hand. */
  away: string | false | undefined
  /** What the job is at, while it runs. */
  work: ReactNode
  /** What it left to be looked at. */
  left: '待确认' | '已完成' | '未完成' | undefined
  cancel?: (() => void) | undefined
  onShow(): void
}

/** What a tool is at, also from another one: a job goes on there, and says when it waits for the person. */
export function ToolFoot({ slot, away, work, left, cancel, onShow }: FootProps) {
  if (!slot || !(work || (away && left))) return null
  return createPortal(
    <div className="ai-foot">
      {work || (
        <span role="status">
          「{away}」{left}
        </span>
      )}
      {away && (
        <button type="button" className="link" onClick={onShow}>
          查看
        </button>
      )}
      {cancel && (
        <button type="button" className="link" onClick={cancel}>
          取消
        </button>
      )}
    </div>,
    slot,
  )
}
