/** What the page calls the parts of a film's records and of cards, and what is in them, for telling a person what waits. */
import { equal, isItems, isPlainObject } from '@picreation/core'
import type { BackendInfo } from '@picreation/kernel/shared/api'
import { filmId, filmName, filmPlace, filmTypeNames, readFilm } from '@picreation/kernel/shared/film'
import { RECIPE_TITLES } from '@picreation/kernel/shared/image'
import { MEDIA_ID } from '@picreation/kernel/shared/mediaId'
import { spaced } from '@picreation/kernel/shared/reason'
import type { TextMode } from '@picreation/kernel/shared/text'
import { cardOf, unnamed } from '../actions/cards'
import { joinName } from '../canvas/wires'
import { tierName } from '../labels'
import { paramsOf, type Asked, type Held, type Nodes } from './edits'

const PARTS: Record<string, string> = {
  script: '剧本',
  title: '场景名称',
  number: '镜号',
  action: '画面',
  source: '原文',
  people: '角色',
  scene: '场景',
  sound: '声音',
  duration: '时长',
  references: '参考说明',
  imageIds: '参考图',
  size: '景别',
  camera: '运镜',
  name: '名称',
  fps: '帧率',
  width: '宽度',
  height: '高度',
  inFrame: '源入',
  from: '源入',
  trims: '源入',
  frames: '时长',
  start: '开始',
  speed: '速度',
  fit: '适配',
  zoom: '缩放',
  panX: '横移',
  panY: '纵移',
  volume: '音量',
  transition: '转场',
  transitionFrames: '转场帧',
  fadeIn: '淡入',
  fadeOut: '淡出',
  track: '轨道',
  lane: '层',
  group: '编组',
  transform: '画面变换',
  effects: '效果',
  effectPresets: '效果预设',
  adjustments: '调整图层',
  blend: '混合模式',
  retime: '变速',
  mask: '遮罩',
  animation: '文字动画',
  keyframes: '关键帧',
  scale: '缩放',
  rotation: '旋转',
  opacity: '不透明度',
  x: '水平位置',
  y: '垂直位置',
  captionStyle: '字幕样式',
  style: '文字样式',
  font: '字体',
  color: '文字颜色',
  outline: '描边颜色',
  stroke: '描边宽度',
  background: '文字背景',
  linkedClip: '关联画面',
  transcript: '转写',
  text: '文字',
  language: '语言',
  captionSize: '字幕大小',
  captionHeight: '字幕高度',
  locked: '轨道锁定',
  muted: '轨道静音',
  solo: '轨道独奏',
  sync: '轨道同步',
  notes: '说明',
  avoid: '避免项',
  tags: '标签',
}
/** The same of a card, but for its recipe (`RECIPE_TITLES`). */
const CARD_PARTS: Record<string, string> = { name: '名称', text: '文字', textMode: '连接方式', steps: '编辑步骤', w: '宽度', h: '高度' }
const ITEMS: Record<string, string> = {
  shots: '镜头',
  clips: '片段',
  overlays: '叠加画面',
  sounds: '声音',
  captions: '字幕',
  revisions: '版本',
}
const VALUES: Record<string, string> = {
  contain: '适配',
  cover: '裁切',
  cut: '切',
  fade: '淡入淡出',
  dissolve: '叠化',
  push: '左推',
  pull: '右拉',
  wipe: '擦除',
  zoom: '缩放',
  blur: '模糊',
  flash: '闪白',
  match: '匹配切换',
  sans: '无衬线',
  serif: '衬线',
  mono: '等宽',
  none: '无',
  picture: '画面',
  captions: '字幕',
  dialogue: '对白',
  ambience: '环境',
  effects: '音效',
  music: '音乐',
}
/** The fields a person writes in, among those that hold text; the others hold a choice or an id. */
const WORDS = new Set(
  'script title name number action source people scene sound duration references size camera notes avoid text transcript prompt negative instruction'.split(
    ' ',
  ),
)
/** What the app keeps of a story, made of what stands in it too. */
const COPIES = new Set(['story-version', 'suggestion', 'story-request'])
const FRAMES = new Set(['frames', 'start', 'inFrame', 'from', 'transitionFrames', 'fadeIn', 'fadeOut'])
const SHARES = new Set(['volume', 'zoom', 'scale', 'opacity'])

/** A record as a message names it, with its episode only where there are several; of a card's part, the card. */
export function recordName(nodes: Nodes, id: string): string {
  const card = cardOf(id)
  if (card) return `「${String(paramsOf(nodes, card)?.['name'] ?? '卡片')}」`
  const name = filmName(nodes, id)
  const { episode, type } = filmPlace(id)!
  return episode && type !== 'episode' && readFilm(nodes).film.episodes.length === 1 ? name.replace(/^「[^」]*」的/, '') : name
}

const wordOf = (value: unknown): string => {
  if (!isPlainObject(value)) return ''
  const { name, text, action, source } = value
  const word = [name, text, action].find((one): one is string => typeof one === 'string' && !!one.trim())
  return word?.trim().slice(0, 20) ?? wordOf(source)
}

/** What an item is called: by its own words, or a clip of a shot of `episode`, which has none, as that shot. */
const itemWord = (nodes: Nodes, episode: string, value: unknown): string => {
  const shot = isPlainObject(value) ? value['shotId'] : undefined
  if (typeof shot !== 'string') return wordOf(value)
  return wordOf(value) || filmName(nodes, filmId('shot', episode, shot)).replace(/^(「[^」]*」)?的/, '')
}

const itemsOf = (nodes: Nodes, id: string, list: string) => {
  const items = paramsOf(nodes, id)?.[list]
  return isItems(items) ? items : []
}

/** The part of a card at `path`: 提示词, 模型, 编辑步骤. */
function cardPart([part = '', key = '', ...inner]: readonly string[]): string {
  if (part !== 'recipe') return CARD_PARTS[part] ?? '设置'
  const title = (RECIPE_TITLES as Record<string, string | { title: string; fields: Record<string, string> }>)[key]
  return typeof title === 'string' ? title : (title?.fields[inner.at(-1) ?? ''] ?? title?.title ?? '参数')
}

/** The part of the film or of a card a clash is about, as a message names it: 镜头 3 的画面, 剪辑「预告片」的片段「海面」的时长. */
export const clashName = (nodes: Nodes, { id, clash }: Asked): string => placeName(nodes, id, clash.path, clash.mine ?? clash.theirs)

/** The place `path` of the record `id`, with `value` there. */
function placeName(nodes: Nodes, id: string, path: readonly string[], value?: unknown): string {
  const record = recordName(nodes, id)
  const place = filmPlace(id)
  if (!place) return `${record}的${cardPart(path)}`
  const { type, episode } = place
  const [list = '', item, ...inner] = path
  if (!list) return type === 'story' ? record.replace('剧本', filmTypeNames.story) : record
  // Where a clip begins in each video of its shot is kept by the video's file.
  const field = inner[0] === 'trims' ? 'trims' : (inner.at(-1) ?? item ?? list)
  const part = field === 'size' && type === 'cut' ? '字号' : (PARTS[field] ?? '设置')
  if (!(list in ITEMS)) return type === 'story' ? record.replace('剧本', part) : `${record}的${part}`
  if (!item) return type === 'story' ? record.replace('剧本', '镜头顺序') : `${record}的${ITEMS[list]}顺序`
  const word = itemWord(nodes, episode!, itemsOf(nodes, id, list).find((one) => one.id === item) ?? value)
  const whole = type === 'story' ? recordName(nodes, filmId('shot', episode!, item)) : `${record}的${ITEMS[list]}${word && `「${word}」`}`
  return inner.length ? `${whole}${/\d$/.test(whole) ? ' ' : ''}的${part}` : whole
}

/** What one of the two has there, as a message says it. */
export function clashValue(nodes: Nodes, { id, clash }: Asked, whose: 'mine' | 'theirs', backend: Pick<BackendInfo, 'models'>): string {
  const { path } = clash
  const field = path.at(-1) ?? ''
  const value = clash[whose]
  const place = filmPlace(id)
  if (!place) return cardValue(path, clash.base, value, backend)
  const { episode } = place
  if (value === undefined) return path.length % 2 === 0 ? '已删除' : '无'
  if (path.length === 1 && field in ITEMS) {
    const [was, items] = [clash.base as string[], itemsOf(nodes, id, field)]
    return (value as string[])
      .map((one) =>
        field === 'shots'
          ? was.indexOf(one) + 1
          : itemWord(
              nodes,
              episode!,
              items.find((item) => item.id === one),
            ),
      )
      .join('、')
  }
  const say = (one: unknown): string => {
    if (typeof one === 'string') return VALUES[one] ?? one.trim()
    if (typeof one === 'number')
      return FRAMES.has(field) || path.includes('trims') ? `${one} 帧` : SHARES.has(field) ? `${Math.round(one * 100)}%` : String(one)
    return typeof one === 'boolean' ? (one ? '开' : '关') : wordOf(one)
  }
  if (field === 'imageIds') return `${(value as unknown[]).length} 张`
  if (field === 'keyframes' && Array.isArray(value)) return `${value.length} 个关键帧`
  if (field === 'group') return '已编组'
  // A place on a clip is the clip and the frame of it.
  if (field === 'start' && Array.isArray(value)) return say(value[1])
  return (Array.isArray(value) ? value.map(say).filter(Boolean).join('、') : say(value)) || (isPlainObject(value) ? '已修改' : '空')
}

function cardValue(path: readonly string[], base: unknown, value: unknown, { models }: Pick<BackendInfo, 'models'>): string {
  const field = path.at(-1) ?? ''
  if (value === undefined) return path[0] === 'steps' && path.length === 2 ? '已删除' : '无'
  if (field === 'steps' && path.length === 1) return (value as string[]).map((id) => (base as string[]).indexOf(id) + 1).join('、')
  if (field === 'seed' && value === null) return '随机'
  if (typeof value === 'boolean') return value ? '开' : '关'
  if (typeof value === 'number') return String(value)
  // A step as a whole, or what a tool is set to, is known best by the words in it.
  if (isPlainObject(value) && isPlainObject(value['settings'])) {
    const words = Object.entries(value['settings']).find(([key, one]) => WORDS.has(key) && typeof one === 'string' && one.trim())
    if (words) return (words[1] as string).trim()
  }
  // A mask is known by nothing but its file.
  if (typeof value !== 'string' || MEDIA_ID.test(value)) return value === null ? '无' : '已修改'
  const names: Record<string, () => string> = {
    model: () => models.find(({ id }) => id === value)?.name ?? value,
    tier: () => tierName(value),
    textMode: () => joinName[value as TextMode],
  }
  return (names[field]?.() ?? value.trim()) || '空'
}

/** The words an edit wrote that turned the record `id` from `base` into `mine`: each text whole, under the place it is in. */
export function writtenIn(nodes: Nodes, id: string, base: Held, mine: Held): string[] {
  if (COPIES.has(filmPlace(id)?.type ?? '')) return []
  const words = (path: readonly string[], was: unknown, is: unknown): string[] => {
    if (equal(was, is)) return []
    if (typeof is === 'string') return WORDS.has(path.at(-1)!) && is.trim() ? [`${placeName(nodes, id, path)}\n${is}`] : []
    if (isItems(is)) return is.flatMap((item) => words([...path, item.id], isItems(was) && was.find((one) => one.id === item.id), item))
    if (!isPlainObject(is)) return []
    return Object.entries(is).flatMap(([key, value]) => words([...path, key], isPlainObject(was) ? was[key] : undefined, value))
  }
  // The name a picture has of its prompt is nothing anyone wrote.
  return words([], unnamed(base), unnamed(mine))
}

/**
 * What an edit deletes besides, and that it drops what somebody `changed` in a cut, for the question before it:
 * 「，同时删除 3 段声音和 2 条字幕」. Nothing when neither is so.
 */
export function alsoDeleted(count: Partial<Record<Deleted, number>>, changed = false): string {
  const { cards = 0, clips = 0, inserted = 0, overlays = 0, titles = 0, sounds = 0, captions = 0 } = count
  const gone = Object.entries({
    张卡片: cards,
    个剪辑片段: clips,
    段插入的画面: inserted,
    段叠加画面: overlays,
    个调整图层: count.adjustments ?? 0,
    条标题: titles,
    段声音: sounds,
    条字幕: captions,
  })
  const said = gone.flatMap(([what, count]) => (count ? `${count} ${what}` : []))
  const deleted = said.length ? `删除 ${said.join('、').replace(/、([^、]+)$/, '和 $1')}` : []
  const lost = [changed ? '放弃剪辑中的修改' : [], deleted].flat()
  return lost.length ? `，同时${lost.join('，')}` : ''
}
type Deleted = 'cards' | 'clips' | 'inserted' | 'overlays' | 'adjustments' | 'titles' | 'sounds' | 'captions'

/** The other side of `asked` as whose it is, 「Gemini 的」, where that is one whose name `nameOf` knows by the record. */
export function theirsOf(nameOf: (id: string) => string | undefined, asked: readonly Asked[]): string {
  const [name, ...others] = new Set(asked.map(({ id }) => nameOf(id)))
  return name === undefined || others.length ? '对方的' : `${spaced(name)}的`
}

/** 「用 Gemini 的」. */
export const takeTheirs = (nameOf: Parameters<typeof theirsOf>[0], asked: readonly Asked[]): string =>
  `用${theirsOf(nameOf, asked).replace(/^\w/, ' $&')}`
