export interface Shot {
  number: string
  action: string
  people: string
  scene: string
  sound: string
  duration: string
  references: string
  source: string
}

const emptyShot = (number: string): Shot => ({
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
  来源: 'source',
  action: 'action',
  画面: 'action',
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

function horizontalTable(lines: readonly string[]): Shot[] | undefined {
  const start = lines.findIndex((line) => /^\s*\|/.test(line) && numberLabels.has(keyOf(pipeCells(line)[0] ?? '')))
  if (start === -1) return undefined
  const table = lines.slice(start).filter((line) => /^\s*\|/.test(line) && !isDivider(line))
  const header = pipeCells(table[0] ?? '')
  const numbers = header.slice(1)
  if (numbers.some((number) => labels[keyOf(number)])) return undefined
  if (!numbers.length || numbers.some((number) => !number)) throw new Error('分镜表缺少镜号。')
  const shots = numbers.map(emptyShot)
  for (const [rowIndex, row] of table.slice(1).entries()) {
    const cells = pipeCells(row)
    const field = labels[keyOf(cells[0] ?? '')]
    if (!field) continue
    if (cells.length !== header.length) throw new Error(`分镜表第 ${rowIndex + 2} 行的列数和镜号行不一致。`)
    shots.forEach((shot, index) => {
      shot[field] = cells[index + 1] ?? ''
    })
  }
  if (!shots.some((shot) => shot.action || shot.source || shot.sound)) throw new Error('分镜表缺少画面、来源或声音内容。')
  return shots
}

function verticalTable(lines: readonly string[]): Shot[] | undefined {
  const candidates = lines
    .map((line) => (line.includes('\t') ? line.split('\t').map(normalize) : /^\s*\|/.test(line) ? pipeCells(line) : undefined))
    .filter((cells): cells is string[] => !!cells && cells.length > 1 && !isDivider(cells.join('|')))
  const headerIndex = candidates.findIndex((cells) => cells.some((cell) => numberLabels.has(keyOf(cell))))
  if (headerIndex === -1) return undefined
  const header = candidates[headerIndex] ?? []
  const fields = header.map((cell) => (numberLabels.has(keyOf(cell)) ? 'number' : labels[keyOf(cell)]))
  if (!fields.includes('number')) return undefined
  const rows = candidates.slice(headerIndex + 1).filter((cells) => cells.some(Boolean))
  if (!rows.length) throw new Error('分镜表只有表头，没有镜头内容。')
  const shots = rows.map((cells, index) => {
    if (cells.length !== header.length) throw new Error(`分镜表第 ${index + 2} 行的列数和表头不一致。`)
    const shot = emptyShot('')
    fields.forEach((field, index) => {
      if (field) shot[field] = cells[index] ?? ''
    })
    return shot
  })
  if (shots.some((shot) => !shot.number)) throw new Error('分镜表有缺少镜号的行。')
  if (!shots.some((shot) => shot.action || shot.source || shot.sound)) throw new Error('分镜表缺少画面、来源或声音内容。')
  return shots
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
    const offscreen = /^(画外音|旁白|os|vo)$/i.test(speakerName)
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
  if (!shots.length) throw new Error('请先输入一段剧本或分镜表。')
  return shots
}

/** Reads an editable external-Agent table or turns source lines into a conservative first pass. */
export function readShots(text: string): Shot[] {
  const lines = text.replace(/\r/g, '').split('\n')
  return horizontalTable(lines) ?? verticalTable(lines) ?? manualShots(text)
}

/** The request can be copied into an external coding Agent without authorizing any project change. */
export function agentRequest(script: string): string {
  return `请用 PiCreation 的 picreation-shot-list Skill 把下面剧本拆成可编辑分镜。不要生成媒体、修改项目或加入风格偏好。保留剧本中的对白、顺序和空白。用 Markdown 横向表返回，第一行是 Shot 和镜号，随后使用 Source、Action、People、Scene、Sound、Duration、References 行。References 只写可见物和参考图状态，不要猜测已有资产。\n\n剧本：\n${script.trim()}`
}
