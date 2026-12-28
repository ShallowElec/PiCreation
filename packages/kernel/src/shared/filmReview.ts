/** Checks that need only the edit and the pinned storyboard, never a decoder or an account. */
import type { Entity, EntityRevision, Episode, Review } from './film'
import type { Finding } from './finish'
import { intersects } from './layout'
import { textStyle } from './motion'
import { rateAt, sourceAt } from './retime'
import { reviewFrame, reviewPlace } from './reviews'
import { namesOf } from './shotWords'
import { positionAt } from './textAnimation'
import { audible, endOf, laidOut, shortBy, tied, type Cut, type PlayedCaption, type PlayedClip, type PlayedSound } from './timeline'

type Range = { start: number; end: number }
type Report = (finding: Finding, evidence?: object) => void
type Layout = ReturnType<typeof laidOut>
const during = (item: { start: number; frames: number }, frame: number) => item.start <= frame && frame < endOf(item)
export const hasGain = (item: PlayedClip | PlayedSound) =>
  !item.retime?.freeze &&
  item.master?.gain !== 0 &&
  (item.keyframes?.some((key) => key.volume !== undefined) ? item.keyframes.some((key) => !!key.volume) : item.volume > 0)

// Only compare opposed cues. A camera change, a new setting, or silence about light says nothing about a mismatch.
const lights = [
  [/冷光|冷色调|冷色光|cold light|cool light/i, /暖光|暖色调|暖色光|warm light/i],
  [/日光|阳光|白昼|白天|daylight|sunlight/i, /月光|夜色|夜晚|夜景|moonlight|nighttime/i],
  [/逆光|backlit|backlight/i, /顺光|正面光|front light/i],
  [/硬光|强光|hard light/i, /柔光|柔和的光|soft light/i],
] as const

function lightChange(before: string, after: string) {
  for (const [a, b] of lights) {
    const first = before.match(a)?.[0] ?? before.match(b)?.[0]
    const next = after.match(a)?.[0] ?? after.match(b)?.[0]
    if (first && next && a.test(before) !== a.test(after) && b.test(before) !== b.test(after)) return `「${first}」转为「${next}」`
  }
}

const clothing =
  /服装|穿着|衣|裤|裙|外套|夹克|西装|制服|礼服|鞋|帽|袍|披风|围巾|wardrobe|costume|outfit|jacket|dress|shirt|coat|suit|uniform/i

function changedSetting(kind: Entity['kind'], a: EntityRevision, b: EntityRevision) {
  if (a.id === b.id) return
  const words = [a.notes !== b.notes && a.notes + b.notes, a.variant !== b.variant && a.variant + b.variant].filter(Boolean).join(' ')
  if (!words && a.references.length === b.references.length && a.references.every((s, i) => s.asset === b.references[i]!.asset)) return
  if (kind === 'character') return clothing.test(words) ? 'wardrobe' : 'character'
  if (kind === 'prop') return 'prop'
  if (kind === 'place') return 'location'
}

export const findingLabels: Record<Finding['code'], string> = {
  character: '人物',
  wardrobe: '服装',
  prop: '道具',
  location: '场景',
  light: '光线',
  colour: '色调',
  caption: '字幕',
  audio: '声音',
  gap: '空隙',
  frozen: '定格',
  missing: '素材',
  sync: '同步',
  space: '空间',
  anatomy: '形体',
  motion: '运动',
  flicker: '闪烁',
  story: '剧本与分镜',
  direction: '运动方向',
  gaze: '视线',
}

// Only compare unambiguous screen directions for the same subject, not a shot/reverse-shot pair.
const directions = [
  [
    'direction',
    /(?:向|往|朝)左(?:移|跑|走|行|驶|飞|冲)|从右向左|\b(?:moves?|walks?|runs?) left\b/i,
    /(?:向|往|朝)右(?:移|跑|走|行|驶|飞|冲)|从左向右|\b(?:moves?|walks?|runs?) right\b/i,
  ],
  ['gaze', /看向左|望向左|向左看|视线向左|\b(?:looks?|gazes?) left\b/i, /看向右|望向右|向右看|视线向右|\b(?:looks?|gazes?) right\b/i],
  ['space', /画面左侧|画面左边|\bscreen left\b/i, /画面右侧|画面右边|\bscreen right\b/i],
] as const

function continuity(main: PlayedClip[], episode: Episode, entities: readonly Entity[], report: Report, preceding?: PlayedClip) {
  const shots = new Map(episode.story.shots.map((shot) => [shot.id, shot]))
  const pins = new Map(episode.shots.map((record) => [record.id, record.references]))
  const settings = new Map(entities.map((entity) => [entity.id, entity]))
  const describe = (clip: PlayedClip) => {
    const shot = clip.shotId && shots.get(clip.shotId)
    if (!shot || !clip.source || clip.source.kind === 'audio') return
    const revisions = new Map<string, EntityRevision>()
    let hints = `${shot.action}\n${shot.references}\n${shot.scene}`
    for (const { entityId, revisionId } of pins.get(shot.id) ?? []) {
      const entity = settings.get(entityId)
      const revision = entity?.revisions.find((one) => one.id === revisionId)
      if (!entity || !revision || entity.kind === 'voice') continue
      revisions.set(entityId, revision)
      if (entity.kind === 'place' || entity.kind === 'world' || entity.kind === 'style') hints += `\n${revision.notes}\n${revision.variant}`
    }
    const people = namesOf(shot.people)
    return {
      clip,
      id: shot.id,
      scene: shot.scene.trim(),
      revisions,
      hints,
      action: shot.action,
      subject: people.length === 1 ? people[0] : undefined,
    }
  }
  let previous = preceding && describe(preceding)
  for (const clip of main) {
    const before = previous
    const now = describe(clip)
    previous = now
    if (!before || !now || before.id === now.id || (before.scene && now.scene && before.scene !== now.scene)) continue
    const at = { frame: clip.start, item: clip.id, reference: before.clip.id }
    const changes = new Map<NonNullable<ReturnType<typeof changedSetting>>, string[]>()
    for (const [id, revision] of now.revisions) {
      const was = before.revisions.get(id)
      if (!was) continue
      const entity = settings.get(id)!
      const code = changedSetting(entity.kind, was, revision)
      if (!code) continue
      const names = changes.get(code) ?? []
      names.push(`「${entity.name}」`)
      changes.set(code, names)
    }
    for (const [code, names] of changes) {
      report({ ...at, code, text: `${names.join('、')}的${findingLabels[code]}设定版本与上镜不同，请看画面确认是否需要统一。` })
    }
    const light = lightChange(before.hints, now.hints)
    if (light) report({ ...at, code: 'light', text: `分镜的光线提示从${light}，请看画面确认是否有意变化。` })
    if (now.scene && now.scene === before.scene && now.subject && now.subject === before.subject) {
      for (const [code, left, right] of directions) {
        const side = (action: string) => Number(right.test(action)) - Number(left.test(action))
        const was = side(before.action)
        if (was && was === -side(now.action))
          report({ ...at, code, text: `分镜中同一人物的${findingLabels[code]}由${was < 0 ? '左转右' : '右转左'}，请核对轴线与接戏。` })
      }
    }
  }
}

// Estimate line boxes, not subjects or glyph outlines. Unpositioned subtitles stack automatically in the renderer.
export function captionBox(cut: Pick<Cut, 'width' | 'height' | 'captionStyle' | 'captionSize' | 'captionHeight'>, cue: PlayedCaption) {
  const { size, x, y } = textStyle(cut, cue)
  const positioned = !!cue.positions?.length || !!cue.lane || cue.style?.x !== undefined || cue.style?.y !== undefined || x !== 50
  let w = 0
  let rows = 0
  for (const line of cue.text.trim().split(/\r\n?|\n/)) {
    let em = 0
    for (const ch of line) em += ch.codePointAt(0)! > 255 ? 1 : 0.6
    const width = (em * size * cut.height) / cut.width
    w = Math.max(w, positioned ? width : Math.min(width, 90))
    rows += positioned ? 1 : Math.max(1, Math.ceil(width / 90))
  }
  const h = rows * size * 1.2
  return { cue, positioned, x: x - w / 2, y: y - h, w, h }
}
type CaptionBox = ReturnType<typeof captionBox>
const unsafe = (b: CaptionBox) => b.x < 5 || b.y < 5 || b.x + b.w > 95 || b.y + b.h > 95
const overlaps = (a: CaptionBox, b: CaptionBox) => (a.positioned || b.positioned) && intersects(a, b)

export function placed(box: CaptionBox, frame: number) {
  const { positions, start } = box.cue
  if (!positions?.length) return box
  const { x, y } = positionAt(positions, frame - start)
  return { ...box, x: x * 100 - box.w / 2, y: y * 100 - box.h }
}

// The safe rectangle is convex. On a linear leg only an unsafe endpoint needs a search for the first bad frame.
function leavesMargin(box: CaptionBox, range: Range) {
  const { cue } = box
  let start = Math.max(cue.start, range.start)
  if (unsafe(placed(box, start))) return start
  if (!cue.positions?.length) return
  const last = Math.min(range.end, endOf(cue)) - 1
  for (let i = 0; start < last; i++) {
    let end = Math.min(last, cue.start + (cue.positions[i]?.frame ?? cue.frames))
    if (end <= start) continue
    if (unsafe(placed(box, end))) {
      while (end - start > 1) {
        const mid = Math.floor((start + end) / 2)
        if (unsafe(placed(box, mid))) end = mid
        else start = mid
      }
      return end
    }
    start = end
  }
}

function firstClash(a: CaptionBox, b: CaptionBox, start: number, last: number) {
  if (!a.positioned && !b.positioned) return
  let left = placed(a, start)
  let right = placed(b, start)
  if (intersects(left, right)) return start
  if (start >= last || (!a.cue.positions?.length && !b.cue.positions?.length)) return

  const ends = [last]
  for (const { cue } of [a, b]) {
    for (const key of cue.positions ?? []) {
      const frame = cue.start + key.frame
      if (frame > start && frame < last) ends.push(frame)
    }
  }
  for (const end of ends.sort((x, y) => x - y)) {
    if (end <= start) continue
    // On a linear leg each initial gap can close only once. Find when all have closed,
    // then test the opposite edges too: a crossing between frames is not a collision.
    const closed = (x: CaptionBox, y: CaptionBox) =>
      (left.x < right.x + right.w || x.x < y.x + y.w) &&
      (right.x < left.x + left.w || y.x < x.x + x.w) &&
      (left.y < right.y + right.h || x.y < y.y + y.h) &&
      (right.y < left.y + left.h || y.y < x.y + x.h)
    const nextLeft = placed(a, end)
    const nextRight = placed(b, end)
    if (closed(nextLeft, nextRight)) {
      let lo = start
      let hi = end
      while (hi - lo > 1) {
        const mid = Math.floor((hi + lo) / 2)
        if (closed(placed(a, mid), placed(b, mid))) hi = mid
        else lo = mid
      }
      if (intersects(placed(a, hi), placed(b, hi))) return hi
    }
    start = end
    left = nextLeft
    right = nextRight
  }
}

function captionRisks(boxes: CaptionBox[], range: Range, report: Report) {
  const active = new Set<CaptionBox>()
  for (const box of boxes.sort((a, b) => a.cue.start - b.cue.start)) {
    const { cue } = box
    const first = Math.max(range.start, cue.start)
    const outside = leavesMargin(box, range)
    const end = Math.min(range.end, endOf(cue))
    let risk = outside ?? end
    for (const other of active) {
      const until = endOf(other.cue)
      if (until <= first) active.delete(other)
      else if (risk > first) risk = firstClash(box, other, first, Math.min(risk, until) - 1) ?? risk
    }
    active.add(box)
    if (risk < end) {
      const reason = risk === outside ? '可能超出画面边缘 5% 的安全区' : '可能与同时显示的文字相互遮挡'
      report({ frame: risk, item: cue.id, code: 'caption', text: `文字${reason}，请核对画面。` })
    }
  }
}

function sourceDrift(sound: PlayedSound, clip: PlayedClip, start: number, end: number) {
  const delta = (n: number) => sourceAt(sound, n - sound.start) - sourceAt(clip, n - clip.start)
  const first = delta(start)
  const last = end === start + 1 ? first : delta(end - 1)
  if (Math.abs(first) >= 1 || Math.abs(last) >= 1) {
    return { frame: Math.abs(first) >= 1 ? start : end - 1, sourceFramesAhead: { first, last } }
  }
  if (end - start < 3 || (!sound.retime?.curve && !clip.retime?.curve)) return

  const knots = [end - 1]
  const origin = (item: PlayedSound | PlayedClip) => {
    // sourceAt samples the far edge of a reversed frame, one frame ahead on the ramp.
    const zero = item.start - (item.retime?.reverse ? 1 : 0)
    for (const key of item.retime?.curve ?? []) {
      const frame = zero + key.frame
      if (frame > start && frame < end - 1) knots.push(frame)
    }
    return zero
  }
  const audio = origin(sound)
  const picture = origin(clip)
  const rate = (n: number) => rateAt(sound, n - audio) - rateAt(clip, n - picture)
  let frame = start
  let peak = first
  const sample = (n: number) => {
    const ahead = delta(n)
    if (Math.abs(ahead) > Math.abs(peak)) {
      frame = n
      peak = ahead
    }
  }
  // Between consecutive knots drift is quadratic: check the integer nearest its turning point as well as the knots.
  let left = start
  let from = rate(left)
  for (const right of knots.sort((a, b) => a - b)) {
    if (right === left) continue
    const to = rate(right)
    if (right - left > 1 && from * to < 0) sample(Math.round(left + ((right - left) * from) / (from - to)))
    if (right < end - 1) sample(right)
    left = right
    from = to
  }
  if (Math.abs(peak) >= 1) return { frame, sourceFramesAhead: { first, last, atFrame: peak } }
}

/** Keep the measured clocks and coverage for audit_cut alongside the editable, human-readable review. */
export function timelineFindings(cut: Cut, episode: Episode, range: Range, entities: readonly Entity[], report: Report) {
  if (range.start >= range.end) return
  const within = (item: { start: number; frames: number }) => item.start < range.end && endOf(item) > range.start
  const { clips, sounds, captions } = laidOut(cut)
  const main: PlayedClip[] = []
  let preceding: PlayedClip | undefined
  for (const clip of clips.values()) {
    if (clip.excluded) continue
    if (endOf(clip) === range.start) preceding = clip
    else if (within(clip)) main.push(clip)
  }
  const shots = new Set(episode.story.shots.map((shot) => shot.id))
  for (const clip of main) {
    if (clip.shotId && !shots.has(clip.shotId))
      report(
        {
          code: 'missing',
          frame: Math.max(range.start, clip.start),
          item: clip.id,
          text: `「${clip.name}」关联的分镜已不在本集，请核对来源。`,
        },
        { code: 'missing-shot', item: clip.id, shotId: clip.shotId },
      )
  }
  continuity(main, episode, entities, report, preceding)
  const overlays = cut.overlays?.filter((clip) => !clip.excluded && within(clip)) ?? []
  const pictures = overlays.length ? [...main, ...overlays].sort((a, b) => a.start - b.start) : main
  let covered = range.start
  const gap = (end: number) => {
    if (covered < end)
      report(
        { code: 'gap', frame: covered, text: `此处 ${end - covered} 帧没有画面覆盖，将显示黑底，请确认是否留白。` },
        { code: 'black-background', start: covered, end },
      )
  }
  for (const clip of pictures) {
    const frame = Math.max(range.start, clip.start)
    const short = shortBy(clip, cut.fps)
    if (!clip.source || clip.source.kind === 'audio' || short === clip.frames) {
      report({ code: 'missing', item: clip.id, frame, text: `「${clip.name}」没有可播放的画面，请检查素材和入点。` })
      continue
    }
    const reverse = clip.retime?.reverse
    const held = Math.max(frame, reverse ? clip.start : endOf(clip) - short)
    if (short && held < Math.min(range.end, reverse ? clip.start + short : endOf(clip)))
      report({
        code: 'frozen',
        item: clip.id,
        frame: held,
        text: `「${clip.name}」素材不足，${reverse ? '倒放开头' : '尾部'}将定格 ${short} 帧，请确认是否保留。`,
      })
    gap(clip.start)
    covered = Math.max(covered, endOf(clip))
  }
  gap(range.end)
  const byAsset = Map.groupBy(
    pictures.filter((clip) => clip.source?.kind === 'video'),
    (clip) => clip.source!.asset,
  )
  const music: PlayedSound[] = []
  const voices: PlayedSound[] = []
  for (const { item, played: sound } of sounds.values()) {
    if (!sound || !within(sound) || !audible(cut, sound.track) || !hasGain(sound)) continue
    const frame = Math.max(range.start, sound.start)
    if (sound.source.kind === 'image') {
      report({ code: 'missing', frame, item: sound.id, text: '声音片段关联的是静态图片，请重新选择音频。' })
      continue
    }
    if (!sound.keyframes?.some((key) => key.volume !== undefined)) {
      if (sound.track === 'music' && !sound.master?.duck?.length) music.push(sound)
      if (sound.track === 'dialogue') voices.push(sound)
    }
    const link = tied(item.start)
    const parent = link && clips.get(link[0])
    if (parent && (endOf(parent) <= sound.start || parent.start >= endOf(sound)))
      report(
        { code: 'sync', frame, item: sound.id, reference: parent.id, text: '声音与关联镜头没有重叠，请试听确认是否有意错开。' },
        { code: 'disjoint-sound', item: sound.id, clip: parent.id },
      )
    // Only a shared file gives two clocks with a known common origin. Offsets may be deliberate split edits.
    for (const clip of byAsset.get(sound.source.asset) ?? []) {
      if (parent && parent.id !== clip.id) continue
      const start = Math.max(frame, clip.start)
      const end = Math.min(endOf(sound), endOf(clip), range.end)
      if (end <= start) continue
      const drift = sourceDrift(sound, clip, start, end)
      if (drift)
        report(
          {
            code: 'sync',
            frame: drift.frame,
            item: sound.id,
            reference: clip.id,
            text: '同一素材的声音与画面相差至少一帧，请试听确认是否有意错开。',
          },
          { code: 'source-sync-drift', item: sound.id, clip: clip.id, start, end, ...drift },
        )
    }
  }
  for (const voice of voices) {
    for (const bed of music) {
      const frame = Math.max(range.start, voice.start, bed.start + bed.fadeIn)
      const end = Math.min(range.end, endOf(voice), endOf(bed) - bed.fadeOut)
      if (end - frame < cut.fps / 2) continue
      if (bed.volume * (bed.master?.gain ?? 1) < voice.volume * (voice.master?.gain ?? 1)) continue
      report({
        code: 'audio',
        frame,
        item: voice.id,
        reference: bed.id,
        text: '配乐与对白重叠，配乐增益不低于对白。未测量实际响度，请试听是否盖住人声。',
      })
      break
    }
  }
  const boxes: CaptionBox[] = []
  for (const { item, drawn, played } of captions.values()) {
    if (!within(drawn) || !drawn.text.trim() || cut.muted.includes('captions')) continue
    if (played && within(played)) boxes.push(captionBox(cut, played))
    if (item.lane) continue
    const at = { frame: Math.max(range.start, drawn.start), item: item.id, code: 'sync' as const }
    const anchor = typeof item.start !== 'number' && sounds.has(item.start[0]) ? item.start[0] : undefined
    if (anchor && anchor !== item.soundId)
      report(
        { ...at, text: '字幕跟随的声音与所标注的对白不一致，请核对关联。' },
        { code: 'caption-link-mismatch', item: item.id, anchor, soundId: item.soundId },
      )
    if (!item.soundId) continue
    const sound = sounds.get(item.soundId)?.played
    if (!sound || !audible(cut, sound.track) || !hasGain(sound))
      report(
        { ...at, text: '字幕关联的对白未播放或已静音，请检查声音轨。' },
        { code: 'unheard-dialogue', item: item.id, soundId: item.soundId },
      )
    else if (drawn.start >= endOf(sound) || endOf(drawn) <= sound.start)
      report(
        { ...at, text: '字幕与关联对白没有时间重叠，请试听核对时间码。' },
        { code: 'disjoint-caption', item: item.id, soundId: item.soundId, start: drawn.start, end: endOf(drawn) },
      )
  }
  captionRisks(boxes, range, report)
}

export function localFindings(cut: Cut, episode: Episode, range: Range, entities: readonly Entity[] = []): Finding[] {
  const findings: Finding[] = []
  timelineFindings(cut, episode, range, entities, (finding) => findings.push(finding))
  return findings.sort((a, b) => a.frame - b.frame)
}

function indexed(cut: Cut) {
  const layout = laidOut(cut)
  for (const layer of cut.overlays ?? []) layout.clips.set(layer.id, layer)
  return layout
}
const fileOf = (layout: Layout, id: string | undefined) =>
  id && (layout.clips.get(id)?.source ?? layout.sounds.get(id)?.played?.source)?.asset

/** The reviewer may rewrite the text or dismiss the warning. Neither is undone by checking the same material again. */
export function addFindings(episode: Episode, cut: Cut, findings: Finding[], newId: () => string, now: number): Episode {
  if (!findings.length) return episode
  const layout = indexed(cut)
  const keys = new Set<string>()
  const key = ({ code, item, reference, itemFile, referenceFile }: NonNullable<Review['finding']>, frame: number) =>
    JSON.stringify([code, item, reference, itemFile, referenceFile, frame])
  for (const review of episode.reviews) {
    if (review.cutId === cut.id && review.finding) keys.add(key(review.finding, reviewFrame(review, cut, episode)))
  }
  const added: Review[] = []
  for (const { frame, text, ...detail } of findings) {
    const itemFile = fileOf(layout, detail.item)
    const referenceFile = fileOf(layout, detail.reference)
    const finding = { ...detail, ...(itemFile && { itemFile }), ...(referenceFile && { referenceFile }) }
    const identity = key(finding, frame)
    if (keys.has(identity)) continue
    keys.add(identity)
    added.push({
      id: newId(),
      cutId: cut.id,
      created: now,
      ...reviewPlace(cut, frame),
      text,
      author: '小派',
      assignee: '',
      status: 'open',
      finding,
    })
  }
  return added.length ? { ...episode, reviews: [...episode.reviews, ...added] } : episode
}

export interface RepairStep {
  id: string
  frame: number
  action: 'grade' | 'mix' | 'local' | 'generate' | 'manual'
  label: string
  item?: string
  reference?: string
}

/** Move the bottom-centre anchor, never trim words or retime the picture to hide a warning. */
function captionMove(cut: Cut, layout: Layout, item: string, frame: number, reference?: string) {
  const cue = layout.captions.get(item)?.played
  if (
    !cue ||
    cue.positions?.length ||
    !during(cue, frame) ||
    !cue.text.trim() ||
    cut.muted.includes('captions') ||
    cut.locked.includes('captions')
  )
    return
  const box = captionBox(cut, cue)
  if (box.w > 90 || box.h > 90) return
  const others: CaptionBox[] = []
  for (const { played } of layout.captions.values()) {
    if (played && played !== cue && played.start < endOf(cue) && endOf(played) > cue.start && played.text.trim()) {
      if (played.positions?.length) return
      others.push(captionBox(cut, played))
    }
  }
  // Only a visual occlusion report references the picture behind the text. Offer another edge, not a guess at face geometry.
  if (reference) {
    const picture = layout.clips.get(reference)
    if (!picture?.source || picture.excluded || !during(picture, frame)) return
  } else if (!unsafe(box) && !others.some((other) => overlaps(box, other))) return
  const clamp = (n: number, size: number) => Math.min(95 - size, Math.max(5, n))
  const x = clamp(box.x, box.w) + box.w / 2
  const bottom = reference ? (box.y + box.h / 2 > 50 ? 8 + box.h : 92) : clamp(box.y, box.h) + box.h
  const heights = [bottom, ...others.flatMap((other) => [other.y - 2, other.y + other.h + box.h + 2])]
  for (const y of heights.sort((a, b) => Math.abs(a - bottom) - Math.abs(b - bottom))) {
    const moved = captionBox(cut, { ...cue, style: { ...cue.style, x, y } })
    if (reference && intersects(moved, box)) continue
    if (!unsafe(moved) && !others.some((other) => overlaps(moved, other))) return { x, y }
  }
}

export function repairPlan(episode: Episode, cut: Cut, ids: string[]): RepairStep[] {
  if (!ids.length) return []
  const selected = new Set(ids)
  const layout = indexed(cut)
  const open = episode.reviews.filter((r) => r.cutId === cut.id && r.status === 'open' && r.finding && !r.finding.ignored)
  const missing = new Set(open.flatMap(({ finding }) => (finding?.code === 'missing' && finding.itemFile ? [finding.itemFile] : [])))
  function propose(review: Review): RepairStep {
    const { code, item, reference, itemFile, referenceFile } = review.finding!
    const frame = reviewFrame(review, cut, episode)
    const step = (action: RepairStep['action'], label: string): RepairStep => ({
      id: review.id,
      frame,
      action,
      label,
      ...(item && { item }),
      ...(reference && { reference }),
    })
    const manual = (label: string) => step('manual', label)
    if (code === 'story') return manual('对照剧本、分镜和剪辑顺序核实取舍，不自动补写或调换镜头。')
    if (code === 'gap') return manual('核对留白或补入画面，不自动缩短其他轨道。')
    if (code === 'missing') return manual('请检查分镜、素材和入点，重新关联或选择可用版本。')
    if (code === 'frozen') return manual('核对定格或换用更长的素材，不自动删除尾帧。')
    if (code === 'sync') return manual('请试听核对时码与关联，不自动移动声音或字幕。')
    if (code === 'audio' && !item) return manual('请核对成片静音、峰值与参与混音的音轨，不自动改动全片增益。')
    if (code === 'motion' && !item) return manual('请逐层检查叠加画面与素材内剪接，确认运动断点的来源。')
    if (code === 'flicker' && !item) return manual('请检查叠加图层和特效是否产生了有意的闪光。')
    if (!item || (itemFile && itemFile !== fileOf(layout, item)) || (referenceFile && referenceFile !== fileOf(layout, reference)))
      return manual('原片段或参考素材已变更，请重新检查。')
    if ((itemFile && missing.has(itemFile)) || (referenceFile && missing.has(referenceFile)))
      return manual('请先恢复缺失的素材，再重新检查。')
    if (code === 'caption') {
      if (cut.locked.includes('captions')) return manual('字幕轨已锁定。')
      const move = captionMove(cut, layout, item, frame, reference)
      if (!move) return manual('请看画面确认遮挡，手动调整文字位置或换行。')
      const target = layout.captions.get(item)!.played!
      // Simulate earlier steps so a batch never promises the same free space twice.
      target.style = { ...target.style, ...move }
      return step('local', `将文字底部中心移至横向 ${+move.x.toFixed(1)}%、纵向 ${+move.y.toFixed(1)}%，保留时码与样式。请复核遮挡。`)
    }
    const target = layout.clips.get(item)
    if (code === 'audio') {
      const sound = layout.sounds.get(item)
      const voice = sound?.played ?? target
      const own = sound && !sound.item.source && tied(sound.item.start)
      const track = sound?.item.track ?? 'dialogue'
      const bed = reference ? layout.sounds.get(reference)?.played : undefined
      if (
        !voice ||
        !during(voice, frame) ||
        !hasGain(voice) ||
        !audible(cut, track) ||
        (target && (target.excluded || target.source?.kind !== 'video')) ||
        (reference && (!bed || !during(bed, frame) || !hasGain(bed) || !audible(cut, bed.track)))
      )
        return manual('声音未播放或已静音，请核对后重查。')
      if (
        target?.protected ||
        (own && layout.clips.get(own[0])?.protected) ||
        (target && cut.locked.includes('picture')) ||
        cut.locked.includes(track) ||
        (bed && cut.locked.includes(bed.track))
      )
        return manual('声音所在轨道已锁定或镜头受保护。')
      return step('mix', '对整版可编辑声音做人声增强、降噪、响度平衡和配乐避让，保留手动音量。')
    }
    if (
      !target ||
      target.excluded ||
      !target.source ||
      target.source.kind === 'audio' ||
      !during(target, frame) ||
      (review.clip?.id === item && review.clip.file !== target.source.asset)
    )
      return manual('原镜头已变更，请重新检查。')
    if (cut.locked.includes('picture') || target.protected) return manual('画面轨已锁定或镜头受保护，不修改。')
    if (code === 'flicker') return manual('请在制作中试用去闪烁并对比修复前后的画面，确认不是有意闪光。')
    const ref = reference ? layout.clips.get(reference) : undefined
    if (reference && (!ref || ref === target || ref.excluded || !ref.source || ref.source.kind === 'audio'))
      return manual('缺少可用的参考画面，请重新选择。')
    if (code === 'light' || code === 'colour')
      return ref ? step('grade', `参照「${ref.name}」，匹配「${target.name}」的曝光和色调。`) : manual('请先确认要匹配的参考画面。')
    if (!target.shotId || !episode.story.shots.some((shot) => shot.id === target.shotId))
      return manual('没有对应的分镜，需先确认要替换的镜头。')
    return step(
      'generate',
      `${ref ? `参照「${ref.name}」` : '依据分镜'}为「${target.name}」生成候选版本，复核${findingLabels[code]}。可能收费，另行确认生成计划。`,
    )
  }
  return open.filter((review) => selected.has(review.id)).map(propose)
}

export function localRepair(cut: Cut, step: RepairStep): Cut {
  if (step.action !== 'local' || !step.item) return cut
  const move = captionMove(cut, indexed(cut), step.item, step.frame, step.reference)
  if (!move) return cut
  return { ...cut, captions: cut.captions.map((cue) => (cue.id === step.item ? { ...cue, style: { ...cue.style, ...move } } : cue)) }
}
