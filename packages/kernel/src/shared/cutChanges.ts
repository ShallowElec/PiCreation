import { equal, merge } from '@picreation/core'
import type { CutGroup, CutMark } from './cutDesk'
import { changedLock, lockText } from './editCut'
import { rippleChapters } from './filmClocks'
import { neutralGrade, protectedChange } from './finish'
import { identity, type Keyframe } from './motion'
import {
  audible,
  endOf,
  filmLength,
  laidOut,
  playedCut,
  type Caption,
  type Cut,
  type FilmClip,
  type FilmSource,
  type SoundClip,
} from './timeline'

const lists = ['clips', 'overlays', 'sounds', 'captions'] as const
const frameSettings = ['chapters', 'adjustments', 'templateLinks', 'effectPresets'] as const
const frameData = [...lists, ...frameSettings, 'board'] as const
type List = (typeof lists)[number]
type Setting = Exclude<keyof Cut, List | 'id' | 'edited' | 'follows' | 'board'>
const settings: Record<Setting, string> = {
  name: '剪辑名称',
  fps: '帧率',
  width: '画幅宽度',
  height: '画幅高度',
  language: '语言',
  direction: '导演意图',
  memory: '创作记忆',
  cast: '角色配音',
  chapters: '章节与标记',
  templateLinks: '模板关联',
  adjustments: '调整图层',
  effectPresets: '效果预设',
  captionStyle: '字幕样式',
  captionSize: '字幕字号',
  captionHeight: '字幕底边高度',
  locked: '锁定轨道',
  muted: '静音轨道',
  solo: '独听轨道',
  sync: '同步轨道',
}
const tracks = { picture: '画面', captions: '字幕', dialogue: '对白', music: '配乐', ambience: '环境声', effects: '音效' }
const transitions = {
  cut: '硬切',
  fade: '淡黑',
  dissolve: '叠化',
  push: '推入',
  pull: '拉出',
  wipe: '划像',
  zoom: '变焦',
  blur: '模糊',
  flash: '闪白',
  match: '匹配剪辑',
}
const effects = {
  blur: '模糊',
  sharpen: '锐化',
  mosaic: '马赛克',
  vignette: '暗角',
  grain: '颗粒',
  flipX: '水平翻转',
  flipY: '垂直翻转',
  mask: '遮罩',
  tones: '明暗',
  lut: '滤镜',
  key: '抠像',
}

// Only the display range comes from the player. Copying a played item back would lose anchors, trims and hidden material.
type Item = { id: string; frames: number } & Partial<FilmClip & SoundClip & Omit<Caption, 'start'>>
type Span = NonNullable<CutMark['before']>
interface Row {
  track: Exclude<CutMark['track'], 'cut'>
  item: Item
  index: number
  span?: Span
}

function rows(cut: Cut) {
  const map = new Map<string, Row>()
  if (cut.sounds.some(({ start }) => typeof start !== 'number')) {
    const clips = new Set(cut.clips.map(({ id }) => id))
    for (const { start } of cut.sounds) if (typeof start !== 'number' && !clips.has(start[0])) throw new Error('找不到声音关联的镜头')
  }
  const laid = laidOut(cut)
  const insert = (track: Row['track'], item: Item, index: number, drawn?: Span) => {
    if (map.has(item.id)) throw new Error('时间线片段重复，请刷新剪辑')
    map.set(item.id, { track, item, index, span: drawn && { start: drawn.start, frames: drawn.frames } })
  }
  cut.clips.forEach((item, i) => insert('picture', item, i, laid.clips.get(item.id)))
  cut.overlays?.forEach((item, i) => insert('overlay', item, i, item))
  cut.sounds.forEach((item, i) => insert('sound', item, i, laid.sounds.get(item.id)?.drawn))
  cut.captions.forEach((item, i) => insert('captions', item, i, laid.captions.get(item.id)?.drawn))
  return map
}

/** Compare ranks only among surviving items: an insertion is not a reorder of the whole track. */
function reordered(before: Cut, after: Cut) {
  const moved = new Set<string>()
  for (const list of lists) {
    if (before[list] === after[list]) continue
    const a = before[list] ?? []
    const b = after[list] ?? []
    if (a.length === b.length && a.every(({ id }, index) => id === b[index]!.id)) continue
    const was = new Set(a.map(({ id }) => id))
    const now = new Set(b.map(({ id }) => id))
    const shared = a.filter(({ id }) => now.has(id))
    let rank = 0
    for (const { id } of b) if (was.has(id) && shared[rank++]!.id !== id) moved.add(id)
  }
  return moved
}

const brief = (text: string | undefined, fallback = '无') => {
  const clean = text?.replace(/\s+/gu, ' ').trim()
  if (!clean || /(?:^|\s)(?:file:|[A-Za-z]:[\\/]|\/)|[a-f\d]{64}/iu.test(clean)) return fallback
  return clean.length > 32 ? `${clean.slice(0, 31)}…` : clean
}
const assetName = (source?: FilmSource) =>
  source ? brief(source.name === source.asset ? '' : source.name, { image: '图片', video: '视频', audio: '音频' }[source.kind]) : '无素材'
const percent = (n: number) => `${Math.round(n * 10000) / 100}%`
const pair = (label: string, from: string | number, to: string | number) => `${label} ${from} → ${to}`
const on = (value?: boolean) => (value ? '开' : '关')

function itemName({ item, track, index }: Row) {
  if (track === 'captions') return `${item.lane ? '标题' : '字幕'}「${brief(item.text, `第 ${index + 1} 条`)}」`
  if (item.track) return `${tracks[item.track]} · ${item.source ? assetName(item.source) : '镜头原声'}`
  return brief(item.name, `${track === 'overlay' ? '叠加画面' : '镜头'} ${index + 1}`)
}

/** What a person calls the items of `cut` among `ids`. */
export function cutItemNames(cut: Cut, ids: ReadonlySet<string>): string[] {
  const named = (track: Row['track'], items: readonly Item[] = []) =>
    items.flatMap((item, index) => (ids.has(item.id) ? itemName({ item, track, index }) : []))
  return [
    ...named('picture', cut.clips),
    ...named('overlay', cut.overlays),
    ...named('sound', cut.sounds),
    ...named(
      'captions',
      cut.captions.map(({ start: _, ...caption }) => caption),
    ),
  ]
}

function keys(keys?: Keyframe[]) {
  if (!keys?.length) return '无'
  const at = (key: Keyframe) => {
    const values: string[] = []
    if (key.scale !== undefined) values.push(`缩放${percent(key.scale)}`)
    if (key.x !== undefined) values.push(`横移${percent(key.x)}`)
    if (key.y !== undefined) values.push(`纵移${percent(key.y)}`)
    if (key.rotation !== undefined) values.push(`旋转${key.rotation}°`)
    if (key.opacity !== undefined) values.push(`不透明度${percent(key.opacity)}`)
    if (key.volume !== undefined) values.push(`音量${percent(key.volume)}`)
    return `第${key.frame}帧${values.join('、')}`
  }
  if (keys.length === 1) return at(keys[0]!)
  let quietest = Infinity
  for (const key of keys) if (key.volume !== undefined) quietest = Math.min(quietest, key.volume)
  const dip = quietest < Math.min(keys[0]!.volume ?? 0, keys.at(-1)!.volume ?? 0) ? `，最低音量${percent(quietest)}` : ''
  return `${at(keys[0]!)} 至 ${at(keys.at(-1)!)}（共 ${keys.length} 个${dip}）`
}

function detail(a: Row, b: Row, order: boolean, shifted: boolean) {
  const x = a.item,
    y = b.item
  const parts: string[] = []
  const show = (label: string, from: string | number, to: string | number) => {
    if (from !== to) parts.push(pair(label, from, to))
  }
  const compare = (label: string, key: keyof Item, describe: (item: Item) => string) => {
    if (equal(x[key], y[key])) return
    const was = describe(x),
      next = describe(y)
    parts.push(was === next ? `重设${label}（${next}）` : pair(label, was, next))
  }
  if (order) show('顺序', `第 ${a.index + 1} 位`, `第 ${b.index + 1} 位`)
  if (shifted || order || !equal(x.start, y.start)) {
    if (a.span && b.span) show('起点', `${a.span.start} 帧`, `${b.span.start} 帧`)
    else if (!!a.span !== !!b.span) parts.push(b.span ? '恢复显示' : '移出播放范围')
    if (!equal(x.start, y.start) && a.span?.start === b.span?.start) parts.push('重新对齐跟随位置')
  }
  if (x.frames !== y.frames || shifted) show('时长', `${a.span?.frames ?? x.frames} 帧`, `${b.span?.frames ?? y.frames} 帧`)
  if (!equal(x.source, y.source)) {
    const from = assetName(x.source),
      to = assetName(y.source)
    parts.push(from === to ? `替换同名素材「${to}」` : pair('素材', from, to))
  }
  show('名称', brief(x.name), brief(y.name))
  show('文字', brief(x.text), brief(y.text))
  show('转写', brief(x.transcript), brief(y.transcript))
  show('入点', `${x.inFrame ?? 0} 帧`, `${y.inFrame ?? 0} 帧`)
  show('速度', `${x.speed ?? 1}×`, `${y.speed ?? 1}×`)
  show('音量', percent(x.volume ?? 1), percent(y.volume ?? 1))
  show('淡入', `${x.fadeIn ?? 0} 帧`, `${y.fadeIn ?? 0} 帧`)
  show('淡出', `${x.fadeOut ?? 0} 帧`, `${y.fadeOut ?? 0} 帧`)
  if (x.track && y.track) show('音轨', tracks[x.track], tracks[y.track])
  show('轨道层级', x.lane ?? '默认', y.lane ?? '默认')
  if (x.transition && y.transition)
    show('转场', `${transitions[x.transition]} ${x.transitionFrames} 帧`, `${transitions[y.transition]} ${y.transitionFrames} 帧`)
  if (x.fit && y.fit) show('构图', x.fit === 'contain' ? '完整显示' : '铺满画面', y.fit === 'contain' ? '完整显示' : '铺满画面')
  show('缩放', percent(x.zoom ?? 1), percent(y.zoom ?? 1))
  show('水平取景', percent(x.panX ?? 0), percent(y.panX ?? 0))
  show('垂直取景', percent(x.panY ?? 0), percent(y.panY ?? 0))
  if (!equal(x.transform, y.transform)) {
    const left = x.transform ?? identity,
      right = y.transform ?? identity
    show('画面缩放', percent(left.scale), percent(right.scale))
    show('横移', percent(left.x), percent(right.x))
    show('纵移', percent(left.y), percent(right.y))
    show('旋转', `${left.rotation}°`, `${right.rotation}°`)
    show('不透明度', percent(left.opacity), percent(right.opacity))
  }
  if (!equal(x.grade, y.grade)) {
    const left = x.grade ?? neutralGrade,
      right = y.grade ?? neutralGrade
    show('曝光', left.exposure, right.exposure)
    show('色温', left.temperature, right.temperature)
    show('对比度', percent(left.contrast), percent(right.contrast))
    show('饱和度', percent(left.saturation), percent(right.saturation))
  }
  compare('关键帧', 'keyframes', (item) => keys(item.keyframes))
  compare(
    '特效与遮罩',
    'effects',
    (item) =>
      item.effects?.map((e) => `${effects[e.type]}${e.disabled ? '（停用）' : 'amount' in e ? percent(e.amount) : ''}`).join('、') || '无',
  )
  compare('声音处理', 'master', ({ master }) =>
    master ? `增益${percent(master.gain)}、降噪${on(master.denoise)}、增强${on(master.enhance)}、避让${on(!!master.duck?.length)}` : '无',
  )
  compare('空间声像', 'spatial', ({ spatial }) => (spatial ? `左右${percent(spatial.pan)}、距离${percent(spatial.distance)}` : '无'))
  compare('时间重映射', 'retime', ({ retime }) =>
    retime
      ? [
          retime.freeze && '定格',
          retime.reverse && '倒放',
          retime.preservePitch && '保持音高',
          retime.curve?.map((key) => `${key.speed}×`).join(' → '),
        ]
          .filter(Boolean)
          .join('、') || '重设入点'
      : '正常播放',
  )
  compare('字幕样式', 'style', ({ style }) =>
    style
      ? [
          style.size && `${style.size}%`,
          style.color,
          style.x !== undefined && `横向${style.x}%`,
          style.y !== undefined && `纵向${style.y}%`,
        ]
          .filter(Boolean)
          .join('、') || '自定义'
      : '默认',
  )
  compare('文字动画', 'animation', ({ animation }) =>
    animation ? { highlight: '逐字高亮', fade: '淡入', rise: '上移', pop: '弹出', credits: '滚动字幕' }[animation.type] : '无',
  )
  compare('文字跟踪', 'positions', (item) => `${item.positions?.length ?? 0} 个位置`)
  compare('逐字对齐', 'timings', (item) => `${item.timings?.length ?? 0} 段`)
  if (x.review !== y.review) parts.push(y.review ? '标为待复核' : '取消待复核标记')
  if (x.excluded !== y.excluded) parts.push(y.excluded ? '从成片中排除' : '重新加入成片')
  if (x.follows !== y.follows) parts.push(y.follows ? '跟随分镜版本' : '固定当前版本')
  if (x.protected !== y.protected) parts.push(y.protected ? '保护镜头' : '解除镜头保护')
  if (x.group !== y.group) parts.push(y.group ? '加入编组' : '解除编组')
  if (x.soundId !== y.soundId) parts.push(y.soundId ? '关联对白' : '解除对白关联')
  if (!equal(x.template, y.template)) parts.push(y.template ? '关联模板' : '解除模板关联')
  if (x.blend !== y.blend) parts.push('切换画面混合模式')
  if (x.shotId !== y.shotId) parts.push('切换关联分镜')
  if (x.cutEnd !== y.cutEnd) parts.push(y.cutEnd ? '尾点跟随镜头' : '取消尾点跟随')
  if (x.lead !== y.lead || x.trail !== y.trail) parts.push(`字幕提前 ${y.lead ?? 0} 帧、延后 ${y.trail ?? 0} 帧`)
  if (!equal(x.trims, y.trims) || x.from !== y.from) parts.push('重设分镜版本入点')
  return parts.join('；') || (x.text !== y.text ? '改写字幕后段文字' : '重设片段的默认参数')
}

function settingValue(cut: Cut, key: Setting): string {
  switch (key) {
    case 'solo':
    case 'locked':
    case 'sync':
    case 'muted':
      return cut[key].map((track) => tracks[track]).join('、') || '无'
    case 'direction':
    case 'name':
    case 'language':
      return brief(cut[key])
    case 'captionSize':
    case 'captionHeight':
      return cut[key] === undefined ? '默认' : `${cut[key]}%`
    case 'captionStyle':
      return cut.captionStyle ? `${cut.captionStyle.size ?? cut.captionSize ?? 4.4}% · ${cut.captionStyle.color ?? '白色'}` : '默认'
    case 'fps':
      return `${cut.fps} 帧/秒`
    case 'width':
    case 'height':
      return `${cut[key]} 像素`
    case 'memory':
      return brief(cut.memory?.map((entry) => `${entry.key}：${entry.value}`).join('、'))
    case 'cast':
      return brief(cut.cast?.map((role) => role.speaker).join('、'))
    case 'templateLinks':
      return `${cut.templateLinks?.length ?? 0} 个关联`
    case 'adjustments':
    case 'effectPresets':
    case 'chapters':
      return brief(cut[key]?.map((entry) => entry.name).join('、'))
  }
}

interface Part {
  mark: CutMark
  links?: Part[]
  why?: string
}
function link(a: Part | undefined, b: Part | undefined, reason: string) {
  if (!a || !b || a === b) return
  ;(a.links ??= []).push(b)
  ;(b.links ??= []).push(a)
  a.why ??= reason
  b.why ??= reason
}
const ripple = '剪辑点会带动后续画面和同步片段，需一起处理。'
const rate = '帧率与按帧换算的时间需一起处理。'
const attached = '片段之间有跟随或编组关系，分开处理会破坏同步。'
const stale = (): never => {
  throw new Error('这些片段已被再次编辑，请刷新后核对，未覆盖后来的修改')
}

/** A split, replacement or adjacent trim can give another item frames it used to occupy. Neither half is safe alone. */
function handoffs(was: Map<string, Row>, now: Map<string, Row>, parts: Map<string, Part>) {
  type Interval = { start: number; end: number; part: Part; released: boolean }
  type Side = { longest?: Interval; pending: Interval[] }
  const lanes = new Map<string, Interval[]>()
  const lane = (row: Row) => `${row.track}:${row.item.track}:${row.item.lane}`
  const difference = (part: Part, row: Row | undefined, other: Row | undefined, released: boolean) => {
    if (!row?.span || row.track === 'picture') return
    const key = lane(row)
    const add = (start: number, end: number) => {
      if (start >= end) return
      const interval = { part, start, end, released }
      const list = lanes.get(key)
      if (list) list.push(interval)
      else lanes.set(key, [interval])
    }
    const span = row.span
    if (other?.span && lane(other) === key) {
      add(span.start, Math.min(endOf(span), other.span.start))
      add(Math.max(span.start, endOf(other.span)), endOf(span))
    } else add(span.start, endOf(span))
  }
  for (const [id, part] of parts) {
    const a = was.get(id),
      b = now.get(id)
    difference(part, a, b, true)
    difference(part, b, a, false)
  }
  const reason = '这几处共用同一段时间，分开处理会造成片段重叠或内容缺失。'
  for (const lane of lanes.values()) {
    const free: Side = { pending: [] },
      occupied: Side = { pending: [] }
    for (const entry of lane.sort((a, b) => a.start - b.start)) {
      const own = entry.released ? free : occupied
      const other = entry.released ? occupied : free
      // All still-open intervals which have met the opposite side already belong to one component.
      if (other.longest && other.longest.end > entry.start) {
        link(entry.part, other.longest.part, reason)
        for (const peer of other.pending) if (peer !== other.longest && peer.end > entry.start) link(entry.part, peer.part, reason)
        other.pending.length = 0
      } else own.pending.push(entry)
      if (!own.longest || entry.end > own.longest.end) own.longest = entry
    }
  }
}

function plan(before: Cut, after: Cut) {
  if (before.id !== after.id) throw new Error('剪辑版本不一致，请重新打开改动')
  const was = rows(before),
    now = rows(after)
  const moved = reordered(before, after)
  const items = new Map<string, Part>()
  const fields = new Map<Setting, Part>()
  const bundles = new Map<string, Part>()
  const bundle = (key: string, part: Part, reason: string) => {
    const first = bundles.get(key)
    if (first) link(first, part, reason)
    else bundles.set(key, part)
  }
  const timed = new Set<string>()
  const implicit = new Set<string>()
  const shifts = new Set<number>()
  for (const id of new Set([...was.keys(), ...now.keys()])) {
    const a = was.get(id),
      b = now.get(id)
    const row = b ?? a!
    if (a && b && a.track !== b.track) throw new Error('片段标识已用于不同轨道，请重新打开剪辑')
    const order = moved.has(id)
    const shifted = !!a && !!b && equal(a.item, b.item) && !order
    if (shifted && equal(a.span, b.span)) continue
    if (shifted) implicit.add(id)
    const x = a?.item,
      y = b?.item
    const place = !equal(x?.start, y?.start)
    const duration = x?.frames !== y?.frames || x?.excluded !== y?.excluded
    if (
      shifted ||
      order ||
      place ||
      duration ||
      x?.speed !== y?.speed ||
      x?.inFrame !== y?.inFrame ||
      !equal(x?.retime, y?.retime) ||
      x?.source?.asset !== y?.source?.asset
    )
      timed.add(id)
    const kind = !a
      ? 'add'
      : !b
        ? 'remove'
        : x?.source?.asset !== y?.source?.asset
          ? 'replace'
          : order || shifted || place
            ? 'move'
            : 'change'
    const span = row.span
    const text =
      a && b
        ? detail(a, b, order, shifted)
        : `${a ? '移除' : '新增'}${span ? `，从第 ${span.start} 帧起，持续 ${span.frames} 帧` : '未播放的片段'}`
    const part: Part = { mark: { item: id, track: row.track, kind, name: itemName(row), detail: text, before: a?.span, after: b?.span } }
    items.set(id, part)
    if (row.track === 'picture' && a?.span && b?.span) {
      if (a.span.start !== b.span.start) shifts.add(b.span.start - a.span.start)
      if (endOf(a.span) !== endOf(b.span)) shifts.add(endOf(b.span) - endOf(a.span))
    }
    if (row.track === 'picture' && (order || duration || shifted)) bundle('ripple', part, ripple)
    if (order) bundle(`order:${row.track}`, part, '片段相互交换了顺序，需一起处理。')
    if (x?.group) bundle(`group:${x.group}`, part, attached)
    if (y?.group && y.group !== x?.group) bundle(`group:${y.group}`, part, attached)
  }
  handoffs(was, now, items)
  for (const key of Object.keys(settings) as Setting[]) {
    if (equal(before[key], after[key])) continue
    const left = settingValue(before, key),
      right = settingValue(after, key)
    const name = settings[key]
    const part: Part = {
      mark: { item: key, name, track: 'cut', kind: 'change', detail: left === right ? `重设${name}（${right}）` : pair(name, left, right) },
    }
    fields.set(key, part)
    if (key === 'width' || key === 'height') bundle('size', part, '画幅宽高共同决定成片比例。')
    if (key === 'captionSize' || key === 'captionHeight' || key === 'captionStyle') bundle('text', part, '字幕默认位置与样式需要一起设置。')
    if (key === 'muted' || key === 'solo') bundle('mix', part, '静音与独听共同决定哪些轨道播放。')
    if (key === 'chapters' || key === 'adjustments' || key === 'templateLinks') link(part, bundles.get('ripple'), ripple)
  }
  const fps = fields.get('fps')
  if (fps) for (const key of frameSettings) link(fields.get(key), fps, rate)
  for (const [id, part] of items) {
    const a = was.get(id),
      b = now.get(id)
    const x = a?.item,
      y = b?.item
    for (const item of [x, y]) {
      if (!item) continue
      if (item.start !== undefined && typeof item.start !== 'number') {
        const parent = item.start[0]
        if (implicit.has(id) && !timed.has(parent)) link(part, bundles.get('ripple'), ripple)
        else if (item.start.length > 2 || timed.has(parent)) link(part, items.get(parent), attached)
      }
      if (item.soundId) link(part, items.get(item.soundId), attached)
      if (item.template) link(part, fields.get('templateLinks'), '模板关联与模板片段需一起处理。')
    }
    if (a && b && !equal(x?.start, y?.start)) {
      if (a.span && b.span && shifts.has(b.span.start - a.span.start)) link(part, bundles.get('ripple'), ripple)
      link(part, fields.get('sync'), '同步设置决定声音与字幕跟随哪个镜头。')
    }
    if (timed.has(id)) link(part, fps, rate)
  }
  for (const linkTag of [...(before.templateLinks ?? []), ...(after.templateLinks ?? [])]) {
    if (linkTag.part === 'cast') link(fields.get('templateLinks'), fields.get('cast'), '角色音色来自关联模板。')
    if (linkTag.part === 'subtitles') link(fields.get('templateLinks'), bundles.get('text'), '字幕样式来自关联模板。')
  }
  const groups: CutGroup[] = []
  const seen = new Set<Part>()
  for (const part of [...items.values(), ...fields.values()]) {
    if (seen.has(part)) continue
    const members = new Set([part])
    const marks: CutMark[] = []
    for (const member of members) {
      seen.add(member)
      marks.push(member.mark)
      if (member.links) for (const next of member.links) members.add(next)
    }
    const { track, item, name } = part.mark
    const group: CutGroup = { id: `${track}:${item}`, label: marks.length === 1 ? name : `${name} 等 ${marks.length} 项`, marks }
    if (part.why) group.linked = part.why
    groups.push(group)
  }
  return { groups, moved, was, now }
}

export function cutChanges(before: Cut, after: Cut): CutGroup[] {
  return before === after ? [] : plan(before, after).groups
}

/** Keep live records and order in every unselected slot. Weave later insertions back beside their surviving neighbours. */
function mergeList<T extends { id: string }>(target: T[], current: T[], ids: Set<string>, moved: Set<string>) {
  const wanted = new Map(target.map((item) => [item.id, item]))
  const base = current.filter((item) => ids.has(item.id) || wanted.has(item.id))
  const order = moved.size ? target.filter(({ id }) => ids.has(id) && moved.has(id)) : []
  const anchors: T[] = []
  const positions = new Map<string, number>()
  let rank = 0
  for (const item of base) {
    const replacement = wanted.get(item.id)
    if (!replacement) continue
    const anchor = !ids.has(item.id) ? item : moved.has(item.id) ? order[rank++]! : replacement
    positions.set(anchor.id, anchors.length)
    anchors.push(anchor)
  }

  // A restored run belongs to the gap between its neighbours, not to its old ordinal in the track.
  const runs = new Map<number, T[]>()
  let left: number | undefined
  let run: T[] | undefined
  const place = (right?: number) => {
    if (run) {
      const at = left === undefined ? (right ?? 0) : left + 1
      if ((right !== undefined && right !== at) || runs.has(at) || (!anchors.length && base.length !== current.length)) stale()
      runs.set(at, run)
      run = undefined
    }
    left = right
  }
  for (const item of target) {
    const position = positions.get(item.id)
    if (position !== undefined) place(position)
    else if (ids.has(item.id)) (run ??= []).push(item)
  }
  place()
  let selected = anchors
  if (runs.size) {
    selected = []
    for (let i = 0; i <= anchors.length; i++) {
      const added = runs.get(i)
      if (added) for (const item of added) selected.push(item)
      if (i < anchors.length) selected.push(anchors[i]!)
    }
  }
  return base.length === current.length ? selected : (merge(base, selected, current, { clash: stale }) as T[])
}

/** Later chapters were not in the proposal. Only replay exclusions whose inverse recovers every edge, as in editCut. */
function carryChapters(source: Cut, current: Cut, next: Cut) {
  if (!current.chapters?.length || equal(current.chapters, source.chapters)) return
  let end = current.chapters.reduce((last, chapter) => Math.max(last, endOf(chapter)), 0)
  let at = 0
  const count = Math.max(current.clips.length, next.clips.length)
  for (let i = 0; i < count && at < end; i++) {
    const a = current.clips[i],
      b = next.clips[i]
    if (!a || !b || a.id !== b.id || a.frames !== b.frames) return stale()
    if (a.excluded !== b.excluded) {
      const removed = a.excluded ? 0 : a.frames
      const added = b.excluded ? 0 : b.frames
      const shifted = rippleChapters(next, at, removed, added)
      if (!equal(rippleChapters(shifted, at, added, removed).chapters, next.chapters)) stale()
      next.chapters = shifted.chapters!
      end += added - removed
    }
    if (!b.excluded) at += b.frames
  }
}

function copy<K extends keyof Cut>(result: Cut, target: Cut, key: K) {
  if (target[key] === undefined) delete result[key]
  else result[key] = target[key]
}

function guarded(current: Cut, next: Cut) {
  if (!equal(current.locked, next.locked)) throw new Error('不能通过剪辑改动更改轨道锁定状态')
  const clips = new Set(next.clips.map((item) => item.id))
  const sounds = new Set(next.sounds.map((item) => item.id))
  for (const { start } of next.sounds) if (typeof start !== 'number' && !clips.has(start[0])) throw new Error('声音关联的镜头已不在剪辑中')
  for (const { start, soundId } of next.captions) {
    if (typeof start !== 'number' && !clips.has(start[0]) && !sounds.has(start[0])) throw new Error('字幕关联的片段已不在剪辑中')
    if (soundId && !sounds.has(soundId)) throw new Error('字幕关联的声音已不在剪辑中')
  }
  if (next.chapters?.length) {
    const length = filmLength(playedCut(next))
    if (next.chapters.some((chapter) => endOf(chapter) > length)) throw new Error('章节或标记超出剪辑时长，请先核对关联片段')
  }
  const lock =
    changedLock(current, next) ??
    current.locked.find(
      (track) =>
        current.fps !== next.fps ||
        audible(current, track) !== audible(next, track) ||
        (track === 'picture' && (current.width !== next.width || current.height !== next.height)) ||
        current.muted.includes(track) !== next.muted.includes(track) ||
        current.solo.includes(track) !== next.solo.includes(track) ||
        current.sync.includes(track) !== next.sync.includes(track),
    )
  if (lock === 'picture' && protectedChange(current, next)) throw new Error('受保护的镜头不能修改或移动')
  if (lock) throw new Error(lockText(lock))
  return next
}

function apply(before: Cut, after: Cut, ids: readonly string[], current: Cut, reverse: boolean): Cut {
  if (current.id !== before.id || after.id !== before.id) throw new Error('剪辑版本不一致，请重新打开改动')
  if (!ids.length) return current
  const { groups, moved, was, now } = plan(before, after)
  const source = reverse ? after : before,
    target = reverse ? before : after
  const from = reverse ? now : was,
    to = reverse ? was : now
  const live = current === source ? from : rows(current)
  const selected = new Set(ids)
  const items = new Set<string>()
  const changed = new Set<Row['track']>()
  let board = false
  const next = { ...current }
  if (selected.size !== ids.length) throw new Error('不能重复选择同一组改动')
  for (const group of groups) {
    if (!selected.delete(group.id)) continue
    for (const { item, track } of group.marks) {
      if (track === 'cut') {
        const key = item as Setting
        if (!equal(current[key], source[key])) stale()
        if (key === 'fps') {
          // A later insertion has no converted counterpart in this proposal. Keeping its frame numbers would move it in time.
          if (current !== source && frameData.some((field) => !equal(current[field], source[field]))) stale()
          board = true
        }
        copy(next, target, key)
        continue
      }
      const a = from.get(item),
        b = to.get(item),
        actual = live.get(item)
      // An implicit shift is evidence for the reviewer, not a write to the shifted item.
      if (!moved.has(item) && equal(a?.item, b?.item)) continue
      if (actual?.item.protected || b?.item.protected) throw new Error('不能通过剪辑改动修改受保护的镜头')
      if (a?.track !== actual?.track || !equal(a?.item, actual?.item)) stale()
      if (track === 'picture' && (a?.item.shotId !== b?.item.shotId || a?.item.frames !== b?.item.frames || moved.has(item))) board = true
      changed.add(track)
      items.add(item)
    }
  }
  if (selected.size) throw new Error('选择的改动已不存在，请刷新后重新选择')
  if (current === source && groups.length === ids.length) return guarded(current, target)
  if (moved.size && current !== source) {
    for (const id of reordered(source, current)) if (items.has(id) && moved.has(id)) stale()
  }
  if (changed.has('picture')) {
    next.clips = mergeList(target.clips, current.clips, items, moved)
    carryChapters(source, current, next)
  }
  if (changed.has('sound')) next.sounds = mergeList(target.sounds, current.sounds, items, moved)
  if (changed.has('captions')) next.captions = mergeList(target.captions, current.captions, items, moved)
  if (changed.has('overlay')) {
    next.overlays = mergeList(target.overlays ?? [], current.overlays ?? [], items, moved)
    if (!next.overlays.length && !target.overlays) delete next.overlays
  }
  // Storyboard provenance is derived on read, not a separate edit the person should have to select.
  if (board && !equal(source.board, target.board)) {
    if (!equal(source.board, current.board)) stale()
    copy(next, target, 'board')
  }
  if (source.follows !== target.follows || source.edited !== target.edited) {
    const owns = [...lists, 'chapters', 'adjustments', 'templateLinks', 'board'] as const
    if (owns.every((key) => equal(next[key], target[key])) || (source.follows && owns.some((key) => !equal(current[key], next[key])))) {
      if (current.follows === source.follows && current.edited === source.edited) {
        copy(next, target, 'follows')
        copy(next, target, 'edited')
      }
    }
  }
  return guarded(current, next)
}

export function chooseCut(before: Cut, after: Cut, include: readonly string[], current: Cut = before): Cut {
  return apply(before, after, include, current, false)
}

export function restoreCut(before: Cut, after: Cut, remove: readonly string[], current: Cut): Cut {
  return apply(before, after, remove, current, true)
}
