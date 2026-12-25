import { useMemo } from 'react'
import { wordsOf } from '../../shared/failure'
import { readShots } from '@picreation/kernel/shared/shotTable'

function summaryOf(text: string): string[] {
  if (!text.trim()) return []
  try {
    const { shots, leftOut } = readShots(text)
    return [`${shots.length} 个镜头`, ...(leftOut.length ? [`不导入：${leftOut.join('、')}`] : [])]
  } catch (reason) {
    // The import itself, once pressed, says the same with what is behind it.
    return [wordsOf(reason, '无法读取分镜表，请检查格式').message]
  }
}

/** What an import would make of the pasted text, said before it replaces the shots there are. */
export function ImportSummary({ text }: { text: string }) {
  const parts = useMemo(() => summaryOf(text), [text])
  return (
    <p className="story-import-summary" role="status">
      {parts.map((part) => (
        <span key={part}>{part}</span>
      ))}
    </p>
  )
}
