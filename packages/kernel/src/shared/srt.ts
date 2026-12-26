/** SRT timing is in seconds here. Film cues originate on a frame grid, speech cues on a sample clock. */
function srtTime(value: number): string {
  const ms = Math.max(0, Math.round(value * 1_000))
  const hours = Math.floor(ms / 3_600_000)
  const minutes = Math.floor(ms / 60_000) % 60
  const seconds = Math.floor(ms / 1_000) % 60
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')},${String(ms % 1_000).padStart(3, '0')}`
}

export function srtBlock(index: number, start: number, end: number, text: string): string {
  return `${index + 1}\n${srtTime(start)} --> ${srtTime(end)}\n${text
    .replace(/\r/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()}\n`
}
