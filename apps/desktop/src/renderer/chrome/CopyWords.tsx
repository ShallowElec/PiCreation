import * as act from '../actions'
import { toast } from '../toast'
import { useUnsavedWords } from '../unsaved'

/** Copies what the person typed that is not saved, where there is any. */
export function CopyWords({ className }: { className: string }) {
  const words = useUnsavedWords()
  if (!words) return null
  const copy = () => void navigator.clipboard.writeText(words).then(() => toast('已复制文字'), act.failed)
  return (
    <button type="button" className={className} onClick={copy}>
      复制文字
    </button>
  )
}
