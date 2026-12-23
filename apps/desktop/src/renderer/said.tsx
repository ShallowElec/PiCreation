/**
 * What the engine, the platform or the system itself said of a failure (`Worded`'s `detail`), behind 「详情」 wherever the
 * failure shows: on the card, in the inspector's 状态, in the queue and in the places. It opens in place, as it is what a
 * person sends to who can help, and nearly always English, so the sentence above it stays the one to read.
 */
import { useState } from 'react'
import { wordsOf } from '../shared/failure'
import { Copy, IconButton } from './icons'
import { toast } from './toast'

export function Said({ text }: { text: string | undefined }) {
  const [open, setOpen] = useState(false)
  if (!text) return null
  const copy = () =>
    void navigator.clipboard.writeText(text).then(
      () => toast('已复制详情'),
      (error: unknown) => toast(wordsOf(error).message),
    )
  return (
    <div className="said">
      <button type="button" className="chip" aria-expanded={open} onClick={() => setOpen(!open)}>
        详情
      </button>
      {open && (
        // The card's band has a tip of its own, which would cover these words.
        <div className="said-box" data-tip="">
          <pre className="said-text" role="region" aria-label="详情原文" tabIndex={0}>
            {text}
          </pre>
          <IconButton label="复制" small onClick={copy}>
            <Copy />
          </IconButton>
        </div>
      )}
    </div>
  )
}
