import './storyEditor.css'

/** What a page asks before it deletes or replaces something, over the page itself, which goes on being seen. */
export interface Question {
  text: string
  actionLabel: string
  danger?: boolean
  run: () => void
}

export function ConfirmBar({ question: { text, actionLabel, danger, run }, onClose }: { question: Question; onClose(): void }) {
  return (
    <div className="story-banner confirm" role="alert">
      <span>{text}</span>
      <div className="story-banner-actions">
        <button type="button" className="story-btn sm" onClick={onClose}>
          取消
        </button>
        <button
          type="button"
          className={danger ? 'story-btn sm danger' : 'story-btn sm primary'}
          onClick={() => {
            onClose()
            run()
          }}
        >
          {actionLabel}
        </button>
      </div>
    </div>
  )
}
