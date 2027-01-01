/** What an agent said, with the little Markdown models write: bold, code and tables. Everything else stays as it was said. */
import { ASSET_ID } from '@picreation/kernel/shared/mediaId'
import './receipt.css'

export const Words = ({ text }: { text: string }) => <div className="task-said">{blocks(text)}</div>

/** Only the record offers actions. A project file in the reply reads as its label; code, other URLs and HTML stay text. */
function inlineReply(text: string) {
  const words = text.replace(
    /`[^`\r\n]+`|(?<![!\\])\[([^[\]\r\n]+)\]\(picreation:\/\/asset\/([^\s()]+)\)/g,
    (raw, label?: string, asset?: string) => (label?.trim() && asset && ASSET_ID.test(asset) ? label : raw),
  )
  return words.split(/(\*\*[^*\r\n]+\*\*|`[^`\r\n]+`)/).map((part, i) => {
    if (i % 2 === 0) return part
    return part.startsWith('`') ? <code key={i}>{part.slice(1, -1)}</code> : <strong key={i}>{part.slice(2, -2)}</strong>
  })
}

const cells = (line: string) =>
  line
    .trim()
    .replace(/^\||(?<!\\)\|$/g, '')
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim().replaceAll('\\|', '|'))

/** Keep examples verbatim, including the fences, even when a reply ends in the middle of one. */
function blocks(text: string) {
  if (!text.includes('```') && !text.includes('~~~')) return prose(text)
  const parts = []
  let start = 0
  let fence = ''
  for (const match of text.matchAll(/^ {0,3}(`{3,}|~{3,})(.*)$/gm)) {
    const marker = match[1]!
    const info = match[2]!
    if (!fence) {
      if (marker.startsWith('`') && info.includes('`')) continue
      if (start < match.index) parts.push(prose(text.slice(start, match.index)))
      start = match.index
      fence = marker
    } else if (marker.startsWith(fence) && !info.trim()) {
      const end = match.index + match[0].length
      parts.push(text.slice(start, end))
      start = end
      fence = ''
    }
  }
  if (start < text.length) parts.push(fence ? text.slice(start) : prose(text.slice(start)))
  return parts
}

/** Only a matching heading, divider and data row make a table. Leave any other lines intact. */
function prose(text: string) {
  if (!text.includes('|') || !text.includes('---')) return inlineReply(text)
  const lines = text.split(/\r?\n/)
  const parts = []
  let start = 0
  for (let i = 1; i < lines.length - 1; i++) {
    if (!lines[i]!.includes('---')) continue
    const divider = cells(lines[i]!)
    if (divider.length < 2 || !divider.every((cell) => /^:?-{3,}:?$/.test(cell))) continue
    const heading = lines[i - 1]!
    const head = cells(heading)
    if (head.length !== divider.length) continue
    const framed = heading.trimStart().startsWith('|')
    const rows = []
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j]!
      if (framed && !line.trimStart().startsWith('|')) break
      const row = cells(line)
      if (row.length !== head.length) break
      rows.push(row)
    }
    if (!rows.length) continue
    if (start < i - 1) parts.push(inlineReply(lines.slice(start, i - 1).join('\n')))
    parts.push(
      <div className="task-table" key={i}>
        <table>
          <thead>
            <tr>
              {head.map((cell, column) => (
                <th key={column}>{inlineReply(cell)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => (
              <tr key={index}>
                {row.map((cell, column) => (
                  <td key={column}>{inlineReply(cell)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>,
    )
    start = i + rows.length + 1
    i = start
  }
  if (start < lines.length) parts.push(inlineReply(lines.slice(start).join('\n')))
  return parts
}
