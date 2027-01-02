import { namesOf, says } from './shotWords'
import type { StoryShot } from './story'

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

const normalize = (value: string): string =>
  value
    .replace(/\\\\\|/g, '|')
    .replace(/\s*<br\s*\/?>\s*/gi, '\n')
    .trim()

const words = (list: string): string[] => list.split(' ')
/**
 * What storyboards call their columns, spelled as `keyOf` leaves it. Of two columns for one field, such as 场次 and 场景,
 * the one named first here is taken.
 */
const names = {
  number: words('镜号 镜头号 镜头序号 镜次 序号 镜头 分镜 shotnumber shotno shot# # shot'),
  source: words('原文 来源 source'),
  action: words('画面 画面内容 画面描述 镜头内容 镜头描述 内容 描述 动作 action description shotdescription visual visuals subject'),
  size: words('景别 镜头景别 size shotsize framing shottype'),
  camera: words('运镜 镜头运动 机位运动 摄影机 拍摄技巧 技巧 摄法 movement cameramovement move cameramove camera'),
  people: words('人物 角色 出场人物 出场角色 演员 people characters character cast talent actors'),
  scene: words('场景 场景地点 地点 场地 location setting scene 场次 场号'),
  对白: words('台词 对白 对话 文案 口播 dialogue dialog'),
  旁白: words('旁白 解说 解说词 narration voiceover vo'),
  画外音: words('画外音'),
  sound: words('声音 声音内容 音效 音响 音响效果 音乐 配乐 背景音乐 bgm sound audio soundeffects sfx music'),
  duration: words('时长 秒数 长度 时间 duration length seconds time'),
  references: words('参考图 参考 references reference'),
}
/** The fields of what is said, each called as the speaker of a line that names nobody. */
const voices = ['对白', '旁白', '画外音'] as const
const spokenNames = voices.flatMap((voice) => names[voice])
const knownNames = new Set(Object.values(names).flat())
const contentNames = new Set([names.number, names.source, names.action, names.sound, spokenNames].flat())

/** Voices of nobody who could be pictured. */
const CROWD = words('电话 众人 所有人 os narrator')
/** What a line of a script begins with that is no person, besides the fields of a table (`knownNames`). */
const NOT_PEOPLE = new Set([
  ...CROWD,
  ...words(
    '内景 外景 日 夜 字幕 转场 闪回 标题 片名 主题 梗概 导演 编剧 作者 备注 注意 说明 道具 服装 人物小传 开场 结尾' +
      ' 大远景 远景 全景 中景 中近景 近景 特写 大特写',
  ),
])
/** How a scene's heading and a cut begin: 第一场, 场景一, INT. HOUSE, FADE IN. */
const headings = /^(?:第|场景|镜头|(?:int|ext|scene|act|episode|title|fade|cut)\b)/iu

/**
 * The people `script` marks as the speakers of its lines (林夏：…), each once: those with words after the colon, there or on
 * the next line. A sentence before a colon is none, nor are a time (晚上10:30) and an address.
 */
export function speakersIn(script: string): string[] {
  const lines = script.split(/\r?\n/).map((line) => line.trim())
  const found = lines.flatMap((line, i) => {
    const [, before = '', after = ''] = /^([^：:]{1,24})[:：](.*)$/u.exec(line) ?? []
    if (!(after.trim() || lines[i + 1]) || after.startsWith('//') || (/\d$/.test(before) && /^\d/.test(after))) return []
    const name = before.replace(notes, '').trim()
    const isName = /^\p{L}[\p{L}\p{N}·.' ]{0,15}$/u.test(name) && !/(?:说|道|问|喊|答|叫|想|着)$/u.test(name)
    return isName && !isNobody(name) ? [name] : []
  })
  return [...new Set(found)]
}

/** Whether what a line begins with, before its colon, is a heading, a field or a voice of nobody. */
const isNobody = (name: string): boolean => headings.test(name) || knownNames.has(keyOf(name)) || NOT_PEOPLE.has(keyOf(name))

const notes = /[（(【[].*?[）)】\]]/gsu
/** 时长（秒）, Shot Size and shot_size without what each table writes its own way. */
const keyOf = (heading: string): string =>
  heading
    .toLowerCase()
    .replace(notes, '')
    .replace(/[^\p{L}\p{N}#]/gu, '')

/** Which of the names a heading such as 时长（秒） or 台词 / 旁白 goes by. */
function nameOf(heading: string): string | undefined {
  const [first, ...others] = heading
    .split(/[/／]/u)
    .map(keyOf)
    .filter((name) => knownNames.has(name))
  // 台词 / 声音 holds both, so a cell without a speaker may well be the rain.
  return first && spokenNames.includes(first) ? (others.find((name) => names.sound.includes(name)) ?? first) : first
}

/** 林晚：船要开了。 */
const spokenLine = /^([^：:]{1,24})\s*[:：]\s*(.+)$/u

function pipeCells(line: string, offsets?: number[]): string[] {
  const edge = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  let cursor = 0
  if (offsets) {
    cursor = offsets[0]! + line.indexOf('|') + 1
    offsets.length = 0
    offsets.push(cursor)
  }
  const cells: string[] = []
  let current = ''
  let escaped = false
  for (const character of edge) {
    if (offsets) cursor += character.length
    if (escaped) {
      current += character === '|' ? character : `\\${character}`
      escaped = false
    } else if (character === '\\') escaped = true
    else if (character === '|') {
      offsets?.push(cursor)
      cells.push(normalize(current))
      current = ''
    } else current += character
  }
  if (escaped) current += '\\'
  offsets?.push(cursor + 1)
  cells.push(normalize(current))
  return cells
}

const isDivider = (line: string): boolean => /^\s*\|?\s*:?-{3,}:?(?:\s*\|\s*:?-{3,}:?)+\s*\|?\s*$/.test(line)

interface TableRow {
  line: number
  cells: string[]
}

/** What a table says of each shot under one heading, whichever way the table runs. */
interface Column {
  heading: string
  name: string | undefined
  cells: string[]
}

interface ShotTable {
  shots: Shot[]
  /** Only for a table used as the manuscript: each exact source cell, or the original row when it has no source. */
  sourceCells?: (NonNullable<StoryShot['anchor']> | null)[]
  /** Headings of what the table says and a shot has no place for. */
  leftOut: string[]
}

/** 5, 5 秒, 0:05, 1 分 30 秒 and 3-6秒, but not 夜 or 第二天. */
const isLength = (cell: string): boolean => /^(?:[\d\s.:：~～–—至到ms'"′″-]|约|左右|分钟?|秒钟?|min|sec)+$/iu.test(cell) && /\d/.test(cell)

/** 时间 heads the length of each shot in one table and the time of day in another. */
function columnOf(heading: string, cells: string[]): Column {
  const name = nameOf(heading)
  const other = (name === '时间' || name === 'time') && !cells.filter(says).every(isLength)
  return { heading, name: other ? undefined : name, cells }
}
const columnsFor = (columns: readonly Column[], field: keyof typeof names): Column[] =>
  names[field].flatMap((name) => columns.filter((column) => column.name === name))

function checkColumns(row: TableRow, expected: number): void {
  if (row.cells.length !== expected) throw new Error(`第 ${row.line} 行有 ${row.cells.length} 列，应为 ${expected} 列`)
}

const isNumber = (heading: string): boolean => names.number.includes(nameOf(heading) ?? '')
/** The row a table begins with. A title such as 分镜 may stand alone above it. */
const isHeader = ({ cells: [first = '', ...others] }: TableRow): boolean => {
  const known = [first, ...others].flatMap((cell) => nameOf(cell) ?? [])
  return (isNumber(first) && others.some(Boolean)) || (known.length > 1 && known.some((name) => contentNames.has(name)))
}

/** The shots stand side by side, their numbers in the first row. */
function columnsAcross(header: TableRow, rows: readonly TableRow[]): Column[] {
  const numbers = header.cells.slice(1)
  if (!numbers.length || numbers.includes('')) throw new Error('分镜表缺少镜号')
  return [header, ...rows].map((row) => {
    const column = columnOf(
      row.cells[0] || `第 ${row.line} 行`,
      numbers.map((_, shot) => row.cells[shot + 1] ?? ''),
    )
    if (column.name) checkColumns(row, header.cells.length)
    return column
  })
}

function columnsDown(header: TableRow, rows: readonly TableRow[]): Column[] {
  for (const row of rows) checkColumns(row, header.cells.length)
  const columns = header.cells.map((heading, at) =>
    columnOf(
      heading || `第 ${at + 1} 列`,
      rows.map((row) => row.cells[at]!),
    ),
  )
  const unnumbered = columnsFor(columns, 'number')[0]?.cells.indexOf('') ?? -1
  if (unnumbered !== -1) throw new Error(`第 ${rows[unnumbered]!.line} 行缺少镜号`)
  return columns
}

function shotsOf(columns: readonly Column[]): ShotTable {
  const single = (['number', 'source', 'size', 'camera', 'people', 'scene', 'duration', 'references'] as const).flatMap((field) =>
    columnsFor(columns, field)
      .slice(0, 1)
      .map((column) => ({ field, column })),
  )
  const seen = columnsFor(columns, 'action')
  const spoken = voices.flatMap((voice) => columnsFor(columns, voice).map((column) => ({ voice, column })))
  const heard = columnsFor(columns, 'sound')
  const shots = columns[0]!.cells.map((_, at) => {
    const cells = (from: Column[]) => from.map((column) => column.cells[at]!).filter(says)
    const shot = emptyShot('')
    for (const { field, column } of single) shot[field] = column.cells[at]!
    shot.action = cells(seen).join('\n')
    const [person, ...others] = namesOf(shot.people)
    const speaker = (!others.length && person?.replace(notes, '').trim()) || '对白'
    const lines = spoken.flatMap(({ voice, column }) =>
      column.cells[at]!.split('\n')
        .map((line) => line.trim())
        .filter(says)
        .map((line) => (spokenLine.test(line) ? line : `${voice === '对白' ? speaker : voice}：${line}`)),
    )
    shot.sound = [...lines, ...cells(heard)].join('\n')
    return shot
  })
  const used = new Set([...[...single, ...spoken].map(({ column }) => column), ...seen, ...heard])
  const leftOut = columns.filter((column) => !used.has(column) && column.cells.some(says)).map(({ heading }) => heading)
  return { shots, leftOut }
}

function manualShots(text: string, literal = false): Shot[] {
  let scene = ''
  let people = ''
  let actionSinceScene = false
  const shots: Shot[] = []
  for (const raw of text.split(literal ? /\r\n?|\n/ : /\n\s*\n|\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const setting = !literal && /^(场景|scene)\s*[:：]\s*(.+)$/i.exec(line)
    if (setting) {
      if (actionSinceScene) people = ''
      scene = setting[2]?.trim() ?? ''
      actionSinceScene = false
      continue
    }
    const cast = !literal && /^(角色|人物|people)\s*[:：]\s*(.+)$/i.exec(line)
    if (cast) {
      people = cast[2]?.trim() ?? ''
      continue
    }
    const speaker = spokenLine.exec(line)
    const speakerName = speaker?.[1]?.trim() ?? ''
    const offscreen = /^(画外音|旁白|os|vo)$|[（(]\s*(录音|画外音|旁白|电话音|语音|广播|os|vo)\s*[）)]$/i.test(speakerName)
    const isVoice = offscreen || [...CROWD, ...spokenNames].includes(keyOf(speakerName))
    const speaks = speaker && (isVoice || !isNobody(speakerName))
    const said = speaker?.[2]?.trim() ?? ''
    const isCue = names.sound.includes(keyOf(speakerName))
    const number = String(shots.length + 1)
    shots.push({
      ...emptyShot(number),
      action: line,
      people: speaks && !isVoice ? speakerName : people,
      scene,
      sound: isCue ? said : speaks ? `${speakerName}：${said}` : '',
      source: line,
    })
    actionSinceScene = true
  }
  if (!shots.length) throw new Error('请输入剧本或分镜表')
  return shots
}

/** A spreadsheet copies a cell of several lines in quotes, with the quotes inside it doubled. */
const quoted = /(?<=^|\t)"((?:[^"\n\t]|"")*\n(?:[^"\t]|"")*)"(?=\t|$)/gm
const joinQuoted = (text: string): string => text.replace(quoted, (_, cell: string) => cell.replaceAll('""', '"').replaceAll('\n', '<br>'))

/** Keep UTF-16 offsets while hiding only the line endings inside quoted cells. Pipe rows replace these tab boundaries. */
function cellOffsets(text: string) {
  const rows: { start: number; end: number; cells: number[] }[] = []
  let start = 0
  let cells = [start]
  const flat = text.replace(quoted, (cell) => cell.replace(/[\r\n]/g, ' '))
  for (const separator of flat.matchAll(/\r\n?|\n|\t/g)) {
    cells.push(separator.index + 1)
    if (separator[0] !== '\t') {
      rows.push({ start, end: separator.index, cells })
      start = separator.index + separator[0].length
      cells = [start]
    }
  }
  cells.push(text.length + 1)
  rows.push({ start, end: text.length, cells })
  return rows
}

function sourceIn(text: string, offsets: number[], column: number, source: string) {
  const from = offsets[column]!
  const within = text.slice(from, offsets[column + 1]! - 1).indexOf(source)
  if (within < 0) return null
  const start = from + within
  return { start, end: start + source.length }
}

/** Reads an editable external-Agent table or turns source lines into a conservative first pass. */
export function readShots(text: string, format: 'auto' | 'lines' | 'script' = 'auto'): ShotTable {
  // One shot per line includes table headings, scene names and cast lists in the manuscript.
  if (format === 'lines') return { shots: manualShots(text, true), leftOut: [] }
  // Count lines before removing Markdown separators, titles and blank lines.
  const rows: TableRow[] = []
  const offsets = format === 'script' && /[\t|]/.test(text) ? cellOffsets(text) : undefined
  for (const [index, line] of joinQuoted(text.replace(/\r\n?/g, '\n')).split('\n').entries()) {
    const markdown = /^\s*\|/.test(line)
    if (!markdown && !line.includes('\t')) continue
    const cells = markdown ? pipeCells(line, offsets?.[index]?.cells) : line.split('\t').map(normalize)
    if (cells.some(Boolean) && !isDivider(cells.join('|'))) rows.push({ line: index + 1, cells })
  }
  const header = rows.find(isHeader) ?? rows.find(({ cells }) => cells.some(isNumber))
  if (!header) return { shots: manualShots(text), leftOut: [] }
  const heading = header.cells[0]!
  const across = isNumber(heading) && !header.cells.slice(1).some(nameOf)
  // An Agent gives a long sequence in several tables, one below the other.
  const starts = rows.flatMap((row, index) => (row === header || (heading && row.cells[0] === heading) ? [index] : []))
  const sourceCells: NonNullable<ShotTable['sourceCells']> = []
  const read = starts.flatMap((start, index) => {
    const body = rows.slice(start + 1, starts[index + 1])
    if (!body.length) return []
    const columns = (across ? columnsAcross : columnsDown)(rows[start]!, body)
    const table = shotsOf(columns)
    if (offsets) {
      const column = columns.indexOf(columnsFor(columns, 'source')[0]!)
      for (const [i, shot] of table.shots.entries()) {
        const row = across ? body[column - 1] : body[i]
        const origin = row && offsets[row.line - 1]
        if (origin && shot.source) sourceCells.push(sourceIn(text, origin.cells, across ? i + 1 : column, shot.source))
        else if (origin && !across) {
          // A description can be rewritten after splitting. Its row in the manuscript remains the quotation.
          const { start, end } = origin
          shot.source = text.slice(start, end)
          sourceCells.push({ start, end })
        } else sourceCells.push(null)
      }
    }
    return table
  })
  if (!read.length) throw new Error('分镜表只有表头，请添加镜头')
  const shots = read.flatMap((table) => table.shots)
  if (!shots.some(hasContent)) throw new Error('分镜表缺少画面、原文或声音')
  return { shots, leftOut: [...new Set(read.flatMap((table) => table.leftOut))], ...(offsets && { sourceCells }) }
}

export function storyShot(id: string, fields: Partial<Shot> = {}): StoryShot {
  return { ...emptyShot(''), ...fields, id, imageIds: [] }
}
