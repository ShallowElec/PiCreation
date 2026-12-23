import { useMemo } from 'react'
import { readShots } from './plan'

function summaryOf(text: string): string[] {
  if (!text.trim()) return []
  try {
    const { shots, leftOut } = readShots(text)
    return [`${shots.length} 个镜头`, ...(leftOut.length ? [`不导入：${leftOut.join('、')}`] : [])]
  } catch (reason) {
    return [reason instanceof Error ? reason.message : '无法读取分镜表，请检查格式']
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
