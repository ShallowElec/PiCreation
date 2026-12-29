/** Both monitors include the frame under the playhead at O. The stored end is exclusive. */
export interface Marks {
  start?: number
  end?: number
}

export function markAt(marks: Marks, edge: 'start' | 'end', frame: number, length: number): Marks {
  if (!length) return {}
  const at = Math.min(frame, length - 1)
  if (edge === 'start') return marks.end !== undefined && marks.end <= at ? { start: at } : { ...marks, start: at }
  return marks.start !== undefined && marks.start > at ? { end: at + 1 } : { ...marks, end: at + 1 }
}

export function markedRange({ start = 0, end = Infinity }: Marks, length: number) {
  return { start: Math.min(start, Math.max(0, length - 1)), end: Math.min(length, end) }
}
