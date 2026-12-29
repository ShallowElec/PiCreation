import { equal } from '@picreation/core'
import type { CreationPoint, MediaEntry } from '../shared/filmCreation'
import { refOf } from '../shared/creationMedia'
import { storyCut } from '../shared/creationStory'
import { parseDirectionIntent, type DirectionPlanOp } from '../shared/directionPlan'
import { finishEdit, nextTimelineId } from '../shared/editCut'
import { balanceAudio, selectionOf } from '../shared/montage'
import { sliceKeys, type Keyframe } from '../shared/motion'
import type { ProductionResult } from '../shared/production'
import { saying } from '../shared/reason'
import { KernelError } from '../shared/rpc'
import {
  audible,
  clipAt,
  endOf,
  filmLength,
  laidOut,
  pictureLength,
  playedCut,
  settled,
  type Cut,
  type FilmClip,
  type PlayedClip,
  type PlayedCut,
} from '../shared/timeline'
import { director, directorBeats } from './director'
import type { ProductionInput } from './productionInput'

type Role = NonNullable<DirectionPlanOp['roles']>[number]['role']
type Moment = ReturnType<typeof directorBeats>[number]
const labels = { reaction: '反应', reveal: '揭示', a: 'A', b: 'B', action: '动作', insert: '插镜' }
const strategies = {
  reaction: '先看人物反应，再揭示原因',
  parallel: '按原来各自的先后交替呈现 A、B 两线',
  contrast: '把 A、B 两镜紧接硬切，突出反差',
  match: '将 A、B 成对衔接，按指定共同点标为匹配切换，不滑动素材入点',
  cutaway: '在动作中段叠入静音插镜，保留原镜和声音',
}

class Blocked extends Error {
  readonly at?: PlayedClip
  constructor(message: string, at?: PlayedClip) {
    super(message)
    this.at = at
  }
}
const stale = () => new KernelError('conflict', '指定的镜头已移除、未播放或不完整地落在选区内，请重新选择')

/** Shared timeline edits reject unavailable handles, overlaps and locks with editorial messages. */
function localEdit<T>(edit: () => T): T {
  try {
    return edit()
  } catch (error) {
    if (error instanceof Error && error.constructor === Error) throw new Blocked(error.message)
    throw error
  }
}

function request(op: DirectionPlanOp, clips: PlayedClip[]) {
  const parsed = op.intent ? parseDirectionIntent(op.intent, clips) : undefined
  if (parsed?.blocked) throw new Blocked(parsed.blocked)
  const plan = parsed?.plan ?? {}
  for (const field of ['pace', 'strategy', 'revealAfter'] as const) {
    if (op[field] !== undefined && plan[field] !== undefined && op[field] !== plan[field])
      throw new Blocked('文字和所选剪法、节奏或揭示时间互相矛盾，请确认后再试。')
  }
  const active = new Map(clips.map((c) => [c.id, c]))
  const inside = (c: PlayedClip) => !op.range || (c.start >= op.range.start && endOf(c) <= op.range.end)
  const ids = new Set(plan.ids ?? op.ids ?? clips.filter(inside).map((c) => c.id))
  if (plan.ids && op.ids && plan.ids.some((id) => !op.ids!.includes(id))) throw new Blocked('文字点名的镜头超出所选范围，请核对选镜。')
  for (const id of op.ids ?? ids) if (!active.has(id) || !inside(active.get(id)!)) throw stale()
  if (!ids.size) throw new Blocked('范围内没有完整播放的主画面镜头，请扩大选区。')
  const freeze = new Set([...(plan.freeze ?? []), ...(op.freeze ?? [])])
  const keep = new Set([...(plan.keep ?? []), ...(op.keep ?? [])])
  const forbid = new Set([...(plan.forbid ?? []), ...(op.forbid ?? [])])
  for (const id of [...freeze, ...keep]) if (!active.has(id)) throw stale()
  for (const id of forbid) {
    if (!ids.has(id)) throw stale()
    if (freeze.has(id) || keep.has(id)) throw new Blocked('同一镜头不能同时要求保留和排除。', active.get(id))
  }
  const roles = new Map<string, Role>()
  for (const { id, role } of op.roles ?? []) {
    if (!ids.has(id)) throw stale()
    if (forbid.has(id)) throw new Blocked('要排除的镜头不能同时参与编排。', active.get(id))
    roles.set(id, role)
  }
  const strategy = op.strategy ?? plan.strategy
  const pace = op.pace ?? plan.pace
  const audio = op.audio ?? plan.audio
  const revealAfter = op.revealAfter ?? plan.revealAfter
  if (!strategy && !pace && !audio && !forbid.size && revealAfter === undefined)
    throw new Blocked('请说明想怎样剪，例如“先给反应，再揭晓真相”，或选择剪法、节奏、混音。')
  return { ids, freeze, keep, forbid, roles, strategy, pace, audio, revealAfter }
}
type Plan = ReturnType<typeof request>

/** A labelled role supersedes guesses for that role, not the opposite side of the edit. */
function assign(plan: Plan, moments: Moment[], input: ProductionInput) {
  const { strategy, roles, revealAfter } = plan
  const allowed: Role[] = !strategy
    ? []
    : strategy === 'reaction'
      ? ['reaction', 'reveal']
      : strategy === 'cutaway'
        ? ['action', 'insert']
        : ['a', 'b']
  if (revealAfter !== undefined) allowed.push('reveal')
  const specified = new Set(roles.values())
  if ([...specified].some((role) => !allowed.includes(role))) throw new Blocked('指定的镜头角色不适用于这项剪法，请核对角色。')
  if (!allowed.length) return
  const available = moments.filter(({ clip }) => plan.ids.has(clip.id) && !plan.forbid.has(clip.id))
  const shots = new Map(input.episode.story.shots.map((shot) => [shot.id, shot]))
  const scenes = new Set(available.map((m) => m.scene))
  const lines = strategy === 'parallel' && !specified.size && scenes.size === 2 && !scenes.has('') ? [...scenes] : []
  const infer = (id: string, role: Role) => {
    if (!roles.has(id) && !specified.has(role) && allowed.includes(role)) roles.set(id, role)
  }
  for (const m of available) {
    const { id, name, shotId, source } = m.clip
    const shot = shotId && shots.get(shotId)
    const text = [name, shot && shot.action, shot && shot.camera].join(' ')
    if (m.role === 'reaction') infer(id, 'reaction')
    if (/揭[晓示露开]|真相|谜底|凶手就是|\breveal\w*\b/iu.test(`${text} ${m.reason}`)) infer(id, 'reveal')
    if (m.role === 'insert' || m.role === 'action') infer(id, m.role)
    if (/动作|\baction\b/iu.test(text)) infer(id, 'action')
    const mark = /(?:^|\s)([ab])(?:线|组|路|[:：])/iu.exec(text)?.[1]?.toLowerCase()
    if (mark === 'a' || mark === 'b') infer(id, mark)
    else if (lines.length) infer(id, m.scene === lines[0] ? 'a' : 'b')
    if (roles.has(id) && (!source || source.kind === 'audio')) throw new Blocked('参与编排的镜头缺少画面，请补齐素材或改选镜头。', m.clip)
  }
  const has = new Set(roles.values())
  if (strategy === 'reaction' && (!has.has('reaction') || !has.has('reveal')))
    throw new Blocked('缺少明确的反应或揭示线索，请分别指定两个角色。')
  if (revealAfter !== undefined && !has.has('reveal')) throw new Blocked('未找到需延后揭示的镜头，请指定揭示角色。')
  if (strategy === 'cutaway' && (!has.has('action') || !has.has('insert'))) throw new Blocked('请分别指定动作镜头和用作插镜的现有画面。')
  if (allowed.includes('a') && (!has.has('a') || !has.has('b')))
    throw new Blocked(strategy === 'parallel' ? '无法区分两线，请分别指定 A、B 线。' : '请指定形成对照或匹配的前镜 A 和后镜 B。')
}

interface Block {
  group?: string
  clips: FilmClip[]
  role?: Role
}

/** Keep adjacent grouped pictures as a single unit. Non-contiguous groups must pass the same-offset check after layout. */
function arrange(cut: Cut, plan: Plan) {
  const { strategy, roles, forbid, revealAfter } = plan
  if (forbid.size && selectionOf(cut, [...forbid]).some((id) => !forbid.has(id)))
    throw new Blocked('不能单独排除编组中的片段，请先核对整个编组。')
  let blocks: Block[] = []
  for (const clip of cut.clips) {
    const last = blocks.at(-1)
    if (!last || !clip.group || last.group !== clip.group) blocks.push({ group: clip.group, clips: [] })
    const block = blocks.at(-1)!
    const role = roles.get(clip.id)
    if (role && block.role && role !== block.role) throw new Blocked('编组内的角色互相冲突，不能拆开编组来完成剪法。')
    if (role) block.role = role
    block.clips.push(forbid.has(clip.id) ? { ...clip, excluded: true } : clip)
  }
  if (strategy && strategy !== 'cutaway') {
    const left = blocks.filter((b) => b.role === (strategy === 'reaction' ? 'reaction' : 'a'))
    const right = blocks.filter((b) => b.role === (strategy === 'reaction' ? 'reveal' : 'b'))
    const participants = new Set([...left, ...right])
    if (strategy === 'contrast' || strategy === 'match') {
      if (left.length !== right.length) throw new Blocked('对照和匹配需要一一对应的 A、B 镜头，请检查数量。')
      for (const b of right) {
        const i = b.clips.findIndex((c) => !c.excluded)
        const clip = b.clips[i]!
        if (clip.transition !== 'cut' && clip.transition !== 'match') throw new Blocked('后镜已有转场，不能自动替换；请先核对剪点。')
        if (roles.get(clip.id) !== 'b') throw new Blocked('指定的后镜不是编组的首镜，无法在不拆组的情况下直接衔接。')
        const transition = strategy === 'match' ? 'match' : 'cut'
        if (clip.transition !== transition) b.clips[i] = { ...clip, transition, transitionFrames: 0 }
      }
      if (left.some((b) => roles.get(b.clips.findLast((c) => !c.excluded)!.id) !== 'a'))
        throw new Blocked('指定的前镜不是编组的末镜，无法在不拆组的情况下直接衔接。')
      let i = 0
      blocks = blocks.flatMap((b) => (b.role === 'a' ? [b, right[i++]!] : b.role === 'b' ? [] : b))
    } else {
      const ordered = strategy === 'reaction' ? [...left, ...right] : []
      if (strategy === 'parallel') {
        for (let i = 0; i < Math.max(left.length, right.length); i++) {
          if (left[i]) ordered.push(left[i]!)
          if (right[i]) ordered.push(right[i]!)
        }
      }
      let i = 0
      blocks = blocks.map((b) => (participants.has(b) ? ordered[i++]! : b))
    }
  }
  if (revealAfter !== undefined) {
    const delayed: Block[] = []
    const ordered: Block[] = []
    let at = 0
    for (const b of blocks) {
      const pair = b.role === 'b' && (strategy === 'contrast' || strategy === 'match')
      if (at >= revealAfter && delayed.length && !pair) ordered.push(...delayed.splice(0))
      if (at < revealAfter && b.role === 'reveal') delayed.push(b)
      else {
        ordered.push(b)
        at += pictureLength(b)
      }
    }
    if (delayed.length && at < revealAfter) throw new Blocked('可用画面不足，不能把揭示镜头推迟到指定时间。')
    blocks = [...ordered, ...delayed]
  }
  return { ...cut, clips: blocks.flatMap((b) => b.clips) }
}

function checkPictures(cut: Cut, next: Cut, plan: Plan, fixed: Set<string>, range: DirectionPlanOp['range']) {
  const now = laidOut(next).clips
  const groups = new Map<string, number>()
  let previous: PlayedClip | undefined
  for (const c of laidOut(cut).clips.values()) {
    const moved = now.get(c.id)!
    const delta = moved.start - c.start
    if (c.group) {
      if (groups.has(c.group) && groups.get(c.group) !== delta) throw new Blocked('不能拆开编组或改变组内相对位置。', c)
      groups.set(c.group, delta)
    }
    if (fixed.has(c.id) && !equal(c, moved)) {
      const reason = plan.freeze.has(c.id)
        ? '此镜头已指定不能动'
        : !plan.ids.has(c.id)
          ? '会移动所选范围外的镜头'
          : '会改变受保护、已保留或模板中的镜头'
      throw new Blocked(`${reason}，请调整选区或剪法。`, c)
    }
    if (c.excluded) continue
    if (plan.keep.has(c.id) && (moved.excluded || moved.frames !== c.frames)) throw new Blocked('不能排除或裁短要求保留的镜头。', c)
    if (range && plan.ids.has(c.id) && !moved.excluded && (moved.start < range.start || endOf(moved) > range.end))
      throw new Blocked('调整后的画面超出所选范围。', c)
    if (plan.roles.get(c.id) === 'reveal' && moved.start < (plan.revealAfter ?? 0))
      throw new Blocked('节奏与最早揭示时间冲突，请延长铺垫或调整节奏。', c)
    const replacing = plan.roles.get(c.id) === 'b' && (plan.strategy === 'contrast' || plan.strategy === 'match')
    if (previous && c.transition !== 'cut' && !replacing) {
      const left = now.get(previous.id)!
      if (left.excluded || left.start - previous.start !== delta || endOf(left) !== moved.start)
        throw new Blocked('现有转场两侧的画面不能拆开，请先核对剪点。', c)
    }
    previous = c
  }
}

/** A free-standing line or one spanning a cut must still play over exactly the same source pictures, not just survive the edit. */
function checkLinks(before: PlayedCut, after: PlayedCut, plan: Plan, fixed: Set<string>, range: DirectionPlanOp['range']) {
  const pictures = new Map(after.clips.map((c) => [c.id, c]))
  const related = (cut: PlayedCut) => [...cut.sounds, ...cut.captions, ...(cut.overlays ?? [])]
  const lines = new Map(related(after).map((c) => [c.id, c]))
  const within = (cut: PlayedCut, item: { start: number; frames: number }) => {
    if (range && (item.start < range.start || endOf(item) > range.end)) throw new Blocked('关联片段会移出所选范围，请扩大选区。')
    if (!fixed.size) return
    for (let at = item.start; at < endOf(item);) {
      const clip = clipAt(cut.clips, at)
      if (!clip) break
      if (fixed.has(clip.id)) throw new Blocked('关联片段会影响范围外或不能动的镜头，请核对编组和同步关系。', clip)
      at = endOf(clip)
    }
  }
  for (const line of related(before)) {
    const next = lines.get(line.id)
    if (!next || next.start !== line.start || next.frames !== line.frames) {
      within(before, line)
      if (next) within(after, next)
    }
    if ('track' in line ? line.track !== 'dialogue' && !line.transcript : !('text' in line) || line.lane) continue
    const reason = '此处会截断对白、拆开跨镜对白或让字幕错位，请调整范围或先关联对白。'
    if (!next || next.frames !== line.frames || ('inFrame' in line && 'inFrame' in next && next.inFrame !== line.inFrame))
      throw new Blocked(reason, clipAt(before.clips, line.start))
    const delta = next.start - line.start
    for (let at = line.start; at < endOf(line);) {
      const old = clipAt(before.clips, at)
      if (!old) break
      const changed = pictures.get(old.id)
      at = Math.min(endOf(old), endOf(line))
      if (!changed || changed.start !== old.start + delta || endOf(changed) < at + delta) throw new Blocked(reason, old)
      if (plan.roles.get(old.id) === 'reveal' && next.start < (plan.revealAfter ?? 0))
        throw new Blocked('揭示镜头的对白或字幕会先于要求的时间出现，请检查跨镜对白。', old)
    }
  }
  if (filmLength(after) - pictureLength(after) > filmLength(before) - pictureLength(before))
    throw new Blocked('画面缩短后会留下黑场，请先核对结尾的声音、字幕或叠加画面。')
}

/** Borrow the director's handle and timing rules, not its whole-film camera, note or mix. Temporary guards never leave this calculation. */
async function timings(input: ProductionInput, cut: Cut, plan: Plan, fixed: Set<string>, moments: Moment[]) {
  const protectedIds = new Set([...fixed, ...plan.keep])
  for (const m of moments) if (m.dialogue) protectedIds.add(m.clip.id)
  const guarded = cut.clips.map((clip) => (protectedIds.has(clip.id) ? { ...clip, protected: true as const } : clip))
  const free = guarded.filter((clip) => !clip.protected && !clip.excluded)
  if (!free.length) throw new Blocked('没有可调整节奏的镜头；保留了对白、保护和指定时长。')
  const tight = plan.pace === 'tight'
  const result = await director(
    { ...input, cut: { ...cut, clips: guarded } },
    {
      type: 'director',
      action: 'direct',
      style: tight ? 'kinetic' : 'lyrical',
      timing: true,
      music: false,
      camera: false,
      cues: free.map(({ id }, i) => {
        const role = plan.roles.get(id)
        const ramp = (i + 1) / free.length
        return {
          id,
          intensity: tight ? 0.5 + ramp * 0.35 : 0.5 - ramp * 0.35,
          ...(role && role !== 'a' && role !== 'b' && role !== 'reveal' && { role }),
        }
      }),
    },
  )
  if (!result.cut) throw new Blocked('节奏调整没有可用余量，请核对锁定、关联片段、素材长度和原有关键帧。')
  const timed = result.cut.clips
  const clips = cut.clips.map((c, i) => (c.frames === timed[i]!.frames ? c : { ...c, frames: timed[i]!.frames }))
  return localEdit(() => finishEdit(cut, { ...cut, clips }))
}

function cutaways(input: ProductionInput, cut: Cut, plan: Plan, fixed: Set<string>) {
  const { clips } = playedCut(cut)
  const actions = clips.filter((c) => plan.roles.get(c.id) === 'action')
  const inserts = clips.filter((c) => plan.roles.get(c.id) === 'insert')
  if (actions.length !== inserts.length) throw new Blocked('每个动作需要一个插镜，请对应指定。')
  const media: MediaEntry[] = []
  const placements = actions.map((action, i) => {
    const insert = inserts[i]!
    if (fixed.has(action.id) || plan.keep.has(action.id) || action.group)
      throw new Blocked('插镜不能遮挡要求保留、不能动或已编组的动作镜头。', action)
    if (insert.retime || insert.speed !== 1) throw new Blocked('插镜已变速，请改选原速画面。', insert)
    const source = insert.source!
    const ref = refOf(source.asset)
    media.push({
      ref,
      source,
      description: insert.name,
      uses: [{ episodeId: input.episode.id, cutId: cut.id, item: insert.id, frame: insert.start, text: insert.name }],
    })
    const frames = Math.min(insert.frames, Math.round(cut.fps * 0.8), Math.floor(action.frames / 2))
    if (frames < 1) throw new Blocked('动作镜头过短，放不下插镜。', action)
    return { ref, start: action.start + Math.floor((action.frames - frames) / 2), frames, inFrame: insert.inFrame }
  })
  const reserved = new Set<string>()
  return storyCut(cut, input.episode, media, { type: 'broll', placements }, () => {
    const id = nextTimelineId(cut, 'cutaway', reserved)
    reserved.add(id)
    return id
  })
}

/** Limit even the gain ramps to the selection, with unity relative to the original bed immediately outside each interval. */
function duck(cut: Cut, plan: Plan, fixed: Set<string>, points: CreationPoint[]): Cut {
  if (cut.locked.includes('music') || !audible(cut, 'music') || !audible(cut, 'dialogue'))
    throw new Blocked('配乐轨已锁定，或配乐、对白未启用。')
  const layout = laidOut(cut)
  const spans: { start: number; end: number }[] = []
  for (const clip of layout.clips.values()) {
    if (clip.excluded || fixed.has(clip.id) || !plan.ids.has(clip.id)) continue
    const last = spans.at(-1)
    if (last?.end === clip.start) last.end = endOf(clip)
    else spans.push({ start: clip.start, end: endOf(clip) })
  }
  const sounds = cut.sounds.filter((s) => {
    if (s.master?.gain === 0) return false
    if (s.track === 'dialogue') {
      const line = layout.sounds.get(s.id)?.played
      return line && spans.some(({ start, end }) => start < endOf(line) && end > line.start)
    }
    return s.track === 'music' && !s.group && !s.template && !s.keyframes?.length && !s.master?.duck?.length
  })
  const balanced = balanceAudio({ ...cut, sounds, captions: [] })
  const beds = new Map(balanced.sounds.filter((s) => s.track === 'music' && s.keyframes?.length).map((s) => [s.id, s]))
  let changed = false
  const mixed = cut.sounds.map((sound) => {
    const bed = beds.get(sound.id)
    const laid = layout.sounds.get(sound.id)
    if (!bed || !laid?.played) return sound
    const keys = new Map<number, Keyframe>()
    for (const span of spans) {
      const start = Math.max(span.start, laid.played.start)
      const end = Math.min(span.end, endOf(laid.played))
      if (start >= end) continue
      const from = start - laid.start,
        to = end - laid.start
      const part = sliceKeys(bed.keyframes!, from, end - start)
      const low = part.filter((k) => k.volume !== undefined && k.volume < sound.volume)
      if (!low.length) continue
      if (from > 0) keys.set(from - 1, { frame: from - 1, volume: sound.volume })
      for (const key of part) keys.set(key.frame + from, { ...key, frame: key.frame + from })
      if (to < sound.frames) keys.set(to, { frame: to, volume: sound.volume })
      points.push({
        frame: start + low[0]!.frame,
        end: start + low.at(-1)!.frame + 1,
        item: sound.id,
        label: '对白处配乐降至原音量的 25% · 可编辑音量关键帧',
      })
    }
    if (!keys.size) return sound
    changed = true
    return { ...sound, keyframes: [...keys.values()] }
  })
  if (!changed) throw new Blocked('范围内没有能为对白让路的配乐；不会改写已有自动化、编组或模板。')
  return { ...cut, sounds: mixed }
}

export async function directionPlan(input: ProductionInput, op: DirectionPlanOp): Promise<ProductionResult> {
  input.signal.throwIfAborted()
  const cut = settled(input.cut)
  const before = playedCut(cut)
  try {
    const plan = request(op, before.clips)
    const moments = directorBeats(cut, input.episode, { evidence: op.evidence, entities: input.entities ?? input.film.entities })
    assign(plan, moments, input)
    const fixed = new Set(plan.freeze)
    for (const { clip, held, dialogue } of moments) {
      if (!plan.ids.has(clip.id) || held || clip.protected || clip.template) fixed.add(clip.id)
      if (dialogue && plan.forbid.has(clip.id)) throw new Blocked('排除此镜会丢失对白，请先核对台词及相关镜头。', clip)
    }
    for (const clip of cut.clips) if (clip.excluded && clip.protected) fixed.add(clip.id)
    let next = cut
    if (plan.forbid.size || plan.revealAfter !== undefined || (plan.strategy && plan.strategy !== 'cutaway')) {
      const arranged = arrange(cut, plan)
      checkPictures(cut, arranged, plan, fixed, op.range)
      if (!pictureLength(arranged)) throw new Blocked('排除后没有可播放的主画面，请至少保留一个镜头。')
      next = localEdit(() => finishEdit(cut, arranged))
    }
    if (plan.pace) {
      next = await timings(input, next, plan, fixed, moments)
      checkPictures(cut, next, plan, fixed, op.range)
    }
    const after = next === cut ? before : playedCut(next)
    if (after !== before) checkLinks(before, after, plan, fixed, op.range)
    const notices: string[] = []
    const points: CreationPoint[] = []
    if (plan.strategy) notices.push(strategies[plan.strategy] + '。')
    if (plan.strategy === 'cutaway') {
      const result = localEdit(() => cutaways(input, next, plan, fixed))
      next = result.cut!
      for (const point of result.points) points.push({ ...point, label: '静音插镜 · 动作中段，原声继续' })
    }
    if (plan.audio) next = duck(next, plan, fixed, points)
    const was = new Map(before.clips.map((c) => [c.id, c]))
    for (const c of after.clips) {
      const old = was.get(c.id)!
      const role = plan.roles.get(c.id)
      const explanation = [
        role && labels[role],
        old.start !== c.start && `起点 ${old.start} → ${c.start} 帧`,
        old.frames !== c.frames && `${plan.pace === 'tight' ? '收紧节奏' : '留出停顿'} · ${old.frames} → ${c.frames} 帧`,
        plan.keep.has(c.id) && '保留完整时长',
        plan.freeze.has(c.id) && '不能动 · 位置与画面不变',
      ]
        .filter(Boolean)
        .join(' · ')
      if (explanation) points.push({ item: c.id, frame: c.start, end: endOf(c), label: explanation })
    }
    for (const id of plan.forbid) {
      const c = was.get(id)!
      points.push({ item: id, frame: c.start, end: endOf(c), label: '原时段 · 已排除播放，素材与裁剪仍保留' })
    }
    if (plan.revealAfter !== undefined) notices.push(`揭示镜头不早于第 ${plan.revealAfter} 帧。`)
    if (plan.pace) notices.push(plan.pace === 'tight' ? '加快剪点节奏，保留已标注的对白。' : '延长停顿，保留已标注的对白。')
    if (plan.audio) notices.push('仅调整选区内的配乐音量，不改动对白录音。')
    if (plan.freeze.size || plan.keep.size || plan.forbid.size)
      notices.push(`已遵守：${plan.freeze.size} 镜不动、${plan.keep.size} 镜完整保留、${plan.forbid.size} 镜排除播放。`)
    if (plan.roles.size) notices.push(`按指定角色及${op.evidence?.length ? '已有画面观察与' : ''}本地文字编排，未另行分析或生成素材。`)
    points.sort((a, b) => a.frame - b.frame)
    if (equal(cut, next)) return { notices: [...notices, '当前剪辑已满足要求，无须修改。'], points }
    return { cut: next, points, notices }
  } catch (error) {
    if (!(error instanceof Blocked)) throw error
    const clip = error.at ?? before.clips.find((c) => !op.range || c.start >= op.range.start)
    const label = saying('未改动剪辑', error)
    return { notices: [label], points: clip ? [{ item: clip.id, frame: clip.start, end: endOf(clip), label }] : [] }
  }
}
