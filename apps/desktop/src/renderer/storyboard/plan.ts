import type { StoryShot } from '@picreation/kernel/shared/story'

/** A shot as a script or a table has it, all in words; nobody set its length (`held`). */
export type Shot = Omit<StoryShot, 'id' | 'imageIds' | 'anchor' | 'held'>

const hasContent = (shot: Shot): boolean => Boolean(shot.action.trim() || shot.source.trim() || shot.sound.trim())

export const emptyShot = (number: string): Shot => ({
  number,
  action: '',
  people: '',
  scene: '',
  sound: '',
  duration: '',
  references: '',
  source: '',
})

const normalize = (value: string): string => value.trim().replace(/\\\\\|/g, '|')

const labels: Record<string, keyof Omit<Shot, 'number'>> = {
  source: 'source',
  原文: 'source',
  来源: 'source',
  action: 'action',
  画面: 'action',
  size: 'size',
  景别: 'size',
  camera: 'camera',
  运镜: 'camera',
  动作: 'action',
  people: 'people',
  人物: 'people',
  scene: 'scene',
  场景: 'scene',
  sound: 'sound',
  声音: 'sound',
  音效: 'sound',
  duration: 'duration',
  时长: 'duration',
  references: 'references',
  reference: 'references',
  参考图: 'references',
  参考: 'references',
}

const numberLabels = new Set(['shot', '镜号', '镜头', '分镜'])

function pipeCells(line: string): string[] {
  const edge = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  const cells: string[] = []
  let current = ''
  let escaped = false
  for (const character of edge) {
    if (escaped) {
      current += character === '|' ? character : `\\${character}`
      escaped = false
    } else if (character === '\\') escaped = true
    else if (character === '|') {
      cells.push(normalize(current))
      current = ''
    } else current += character
  }
  if (escaped) current += '\\'
  cells.push(normalize(current))
  return cells
}

const isDivider = (line: string): boolean => /^\s*\|?\s*:?-{3,}:?(?:\s*\|\s*:?-{3,}:?)+\s*\|?\s*$/.test(line)
const keyOf = (value: string): string => value.trim().toLowerCase()

interface TableRow {
  line: number
  cells: string[]
  markdown: boolean
}

function checkColumns(row: TableRow, expected: number): void {
  if (row.cells.length !== expected) throw new Error(`第 ${row.line} 行有 ${row.cells.length} 列，应为 ${expected} 列`)
}

function horizontalTable(rows: readonly TableRow[]): Shot[] | undefined {
  const start = rows.findIndex((row) => row.markdown && numberLabels.has(keyOf(row.cells[0] ?? '')))
  const header = rows[start]
  if (!header) return undefined
  const numbers = header.cells.slice(1)
  if (numbers.some((number) => labels[keyOf(number)])) return undefined
  if (!numbers.length || numbers.some((number) => !number)) throw new Error('分镜表缺少镜号')
  const shots = numbers.map(emptyShot)
  for (const row of rows.slice(start + 1)) {
    if (!row.markdown) continue
    const field = labels[keyOf(row.cells[0] ?? '')]
    if (!field) continue
    checkColumns(row, header.cells.length)
    shots.forEach((shot, index) => {
      shot[field] = row.cells[index + 1] ?? ''
    })
  }
  return shots
}

function verticalTable(rows: readonly TableRow[]): Shot[] | undefined {
  const start = rows.findIndex(
    ({ cells }) =>
      cells.some((cell) => numberLabels.has(keyOf(cell))) ||
      (cells.length > 1 &&
        cells.every((cell) => labels[keyOf(cell)]) &&
        cells.some((cell) => ['action', 'source', 'sound'].includes(labels[keyOf(cell)] ?? ''))),
  )
  const header = rows[start]
  if (!header) return undefined
  const fields = header.cells.map((cell) => (numberLabels.has(keyOf(cell)) ? 'number' : labels[keyOf(cell)]))
  const data = rows.slice(start + 1).filter((row) => row.cells.some(Boolean))
  if (!data.length) throw new Error('分镜表只有表头，请添加镜头')
  return data.map((row) => {
    checkColumns(row, fields.length)
    const shot = emptyShot('')
    fields.forEach((field, index) => {
      if (field) shot[field] = row.cells[index] ?? ''
    })
    if (fields.includes('number') && !shot.number) throw new Error(`第 ${row.line} 行缺少镜号`)
    return shot
  })
}

function manualShots(text: string): Shot[] {
  let scene = ''
  let people = ''
  let actionSinceScene = false
  const shots: Shot[] = []
  for (const raw of text.split(/\n\s*\n|\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const setting = /^(场景|scene)\s*[:：]\s*(.+)$/i.exec(line)
    if (setting) {
      if (actionSinceScene) people = ''
      scene = setting[2]?.trim() ?? ''
      actionSinceScene = false
      continue
    }
    const cast = /^(人物|people)\s*[:：]\s*(.+)$/i.exec(line)
    if (cast) {
      people = cast[2]?.trim() ?? ''
      continue
    }
    const speaker = /^([^：:]{1,24})\s*[:：]\s*(.+)$/.exec(line)
    const speakerName = speaker?.[1]?.trim() ?? ''
    const offscreen = /^(画外音|旁白|os|vo)$|[（(]\s*(录音|画外音|旁白|电话音|语音|广播|os|vo)\s*[）)]$/i.test(speakerName)
    const number = String(shots.length + 1)
    shots.push({
      ...emptyShot(number),
      action: line,
      people: speaker && !offscreen ? speakerName : people,
      scene,
      sound: speaker ? `${speakerName}：${speaker[2]?.trim() ?? ''}` : '',
      source: line,
    })
    actionSinceScene = true
  }
  if (!shots.length) throw new Error('请输入剧本或分镜表')
  return shots
}

/** Reads an editable external-Agent table or turns source lines into a conservative first pass. */
export function readShots(text: string): Shot[] {
  // Count lines before removing Markdown separators, titles and blank lines.
  const rows: TableRow[] = []
  for (const [index, line] of text.split(/\r\n?|\n/).entries()) {
    const markdown = /^\s*\|/.test(line)
    if (!markdown && !line.includes('\t')) continue
    const cells = markdown ? pipeCells(line) : line.split('\t').map(normalize)
    if (!isDivider(cells.join('|'))) rows.push({ line: index + 1, cells, markdown })
  }
  const shots = horizontalTable(rows) ?? verticalTable(rows)
  if (!shots) return manualShots(text)
  if (!shots.some(hasContent)) throw new Error('分镜表缺少画面、原文或声音')
  return shots
}

/** The request can be copied into an external coding Agent without authorizing any project change. */
export function agentRequest(script: string): string {
  return `请用 PiCreation 的 picreation-shot-list Skill 把下面剧本拆成可编辑分镜。不要生成媒体、修改项目或加入风格偏好。保留剧本中的对白、顺序和空白。用 Markdown 横向表返回，第一行是 Shot 和镜号，随后使用 Source、Action、People、Scene、Sound、Duration、References 行。References 只写可见物和参考图状态，不要猜测已有资产。\n\n剧本：\n${script.trim()}`
}

/** A scoped MCP handoff. It contains the chosen source only, never the rest of the script or local project details. */
export function agentSelectionRequest({
  episodeId,
  scene,
  anchor,
  source,
}: {
  episodeId: string
  scene: string
  anchor: { start: number; end: number }
  source: string
}): string {
  const args = JSON.stringify({ episodeId, scene, anchor })
  return `请通过 PiCreation MCP 仅处理以下选区。先调用 read_story（无参数）核对当前剧集，再用下面参数调用 read_story。核对返回的 source 与复制的原文完全一致；只使用选区内的完整镜头和返回的参考。随后仅调用 suggest_storyboard 回写候选。不要生成媒体，不要修改现有剧本或分镜。\n\nread_story 参数：\n\`\`\`json\n${args}\n\`\`\`\n\n已选原文：\n${source}`
}
