import { createHash } from 'node:crypto'
import type { Session } from '../session'
import { auditStory } from '../shared/auditProgram'
import { editEvents } from '../shared/editEvents'
import type { EditFinding, EditReview } from '../shared/editReview'
import type { Episode, Film } from '../shared/film'
import { localFindings } from '../shared/filmReview'
import type { Finding } from '../shared/finish'
import type { FilmRange } from '../shared/productionFields'
import { KernelError } from '../shared/rpc'
import { clipAt, endOf, filmLength, playedCut, type Cut, type PlayedCut } from '../shared/timeline'
import { measureRange } from './auditProgram'
import type { ProductionInput } from './productionInput'

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
type Section = FilmRange & { picture: string; key: string; saved?: EditFinding[] }

function measured(black: boolean, frame: number, end: number, item?: string): EditFinding {
  return {
    code: black ? 'gap' : 'audio',
    frame,
    end,
    ...(black && item && { item }),
    text: `成片${black ? '黑场' : '静音'}约 ${end - frame} 帧，请确认是否有意保留。`,
  }
}

export function reviewWithin(findings: EditFinding[], range: FilmRange): EditFinding[] {
  const result: EditFinding[] = []
  for (const issue of findings) {
    if (issue.frame >= range.end) continue
    if (issue.end === undefined) {
      if (issue.frame >= range.start) result.push(issue)
    } else if (issue.end > range.start) {
      result.push(measured(issue.code === 'gap', Math.max(issue.frame, range.start), Math.min(issue.end, range.end), issue.item))
    }
  }
  return result
}

/** Partition at picture edits, not equal time slices. Tail titles and sounds can outlive the picture. */
function sections(cut: PlayedCut, episode: Episode, end: number, missing: Set<string>): Section[] {
  const board = new Map(episode.story.shots.map((shot) => [shot.id, shot]))
  const rows = cut.clips.map((clip) => ({
    start: clip.start,
    end: endOf(clip),
    inputs: [digest([clip, clip.shotId && board.get(clip.shotId)])],
    sounds: [] as string[],
    absent: !!clip.source && missing.has(clip.source.asset),
  }))
  const tail = rows.at(-1)?.end ?? 0
  if (tail < end) rows.push({ start: tail, end, inputs: [], sounds: [], absent: false })
  // A long sound bed belongs to every section it crosses. Hash its automation just once.
  for (const track of [cut.captions, cut.sounds, cut.overlays, cut.adjustments]) {
    if (!track) continue
    for (const item of track) {
      let lo = 0,
        hi = rows.length
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (rows[mid]!.end <= item.start) lo = mid + 1
        else hi = mid
      }
      const stamp = digest(item)
      for (let i = lo; i < rows.length && rows[i]!.start < endOf(item); i++) {
        const row = rows[i]!
        if ('track' in item) row.sounds.push(stamp)
        else row.inputs.push(stamp)
        if ('source' in item && item.source && missing.has(item.source.asset)) rows[i]!.absent = true
      }
    }
  }
  const { fps, width, height, solo, muted, captionStyle, captionSize, captionHeight } = cut
  const output = digest([fps, width, height, solo, muted, captionStyle, captionSize, captionHeight])
  const pictures = rows.map(({ start, end, inputs, absent }) => digest([start, end, inputs, absent]))
  const sounds = rows.map((row) => digest(row.sounds))
  // A splice depends on both sides. Keep this dependency one edge deep so it never floods the whole edit.
  return rows.map(({ start, end }, i) => {
    const picture = digest([output, pictures[i - 1], pictures[i], pictures[i + 1]])
    return { start, end, picture, key: digest([picture, sounds[i - 1], sounds[i], sounds[i + 1]]) }
  })
}

function gaps(parts: Section[]) {
  const ranges: FilmRange[] = []
  for (const { start, end, saved } of parts) {
    if (saved) continue
    const prev = ranges.at(-1)
    if (prev?.end === start) prev.end = end
    else ranges.push({ start, end })
  }
  return ranges
}

type Result = Map<string, { key: string; findings: EditFinding[] }>
const sessions = new WeakMap<Session, Map<string, Result>>()

/** Cache technical observations only, never pixels, audio, model requests or permission to send them. */
export async function reviewEdits(
  session: Session,
  owner: string,
  cut: Cut,
  episode: Episode,
  entities: Film['entities'],
  resolve: (asset: string) => Promise<string | undefined>,
  check: () => void,
  input?: ProductionInput,
  scope?: FilmRange,
): Promise<EditReview> {
  const played = playedCut(cut)
  const end = filmLength(played)
  if (scope && scope.end > end) throw new KernelError('invalid', '复查范围超出剪辑')
  const full = { start: 0, end }
  const events = editEvents(played, episode)
  const findings: EditFinding[] = localFindings(cut, episode, full, entities)
  const notices: string[] = []
  auditStory(episode, played, full, findings, notices)
  const key = JSON.stringify([owner, episode.id, cut.id])
  const cache = sessions.get(session) ?? new Map<string, Result>()
  const last = cache.get(key)
  const missing = new Set<string>()
  if (last?.size) {
    const assets = new Set<string>()
    for (const layer of [played.clips, played.sounds, played.overlays ?? []])
      for (const item of layer) if (item.source) assets.add(item.source.asset)
    for (const asset of assets) {
      input?.signal.throwIfAborted()
      if (!(await resolve(asset))) missing.add(asset)
    }
  }
  check()
  const parts = sections(played, episode, end, missing)
  let reused = 0,
    checked = 0
  for (const part of parts) {
    const saved = last?.get(part.picture)
    if (saved?.key === part.key) {
      part.saved = saved.findings
      reused++
      findings.push(...saved.findings)
    }
  }
  if (!end) findings.push({ code: 'missing', frame: 0, text: '剪辑中没有可播放的内容，请先装配镜头或添加媒体。' })
  if (input) {
    // Even on the first review a local revision does not authorize a whole-film render.
    const selected = scope
      ? parts.filter(
          (part, index) => (parts[index - 1]?.start ?? part.start) < scope.end && (parts[index + 1]?.end ?? part.end) > scope.start,
        )
      : parts
    const ranges = gaps(selected)
    const total = ranges.reduce((sum, span) => sum + span.end - span.start, 0)
    let done = 0
    for (const range of ranges) {
      check()
      input.signal.throwIfAborted()
      // Decode the outgoing frame too: otherwise the first cut of each dirty island has no comparison.
      const start = Math.max(0, range.start - 1)
      const count = range.end - range.start
      const changed = parts.filter((part) => part.start >= range.start && part.end <= range.end)
      // Re-encoding a shorter window changes compression noise. Do not reinterpret stillness or motion
      // on unchanged frames when the only edit was to an independent sound.
      const reuseMotion = changed.every((part) => last?.has(part.picture))
      const report = {
        findings: [] as EditFinding[],
        notices,
        checked: new Set<Finding['code']>(),
        reuseMotion,
        // Each section owns only its intersection. Invalidating an earlier clip must not erase a later warning.
        interval(black: boolean, start: number, end: number) {
          for (const part of changed) {
            if (part.start >= end) break
            if (part.end <= start) continue
            const frame = Math.max(part.start, start)
            this.findings.push(measured(black, frame, Math.min(part.end, end), clipAt(played.clips, frame)?.id))
          }
        },
      }
      if (reuseMotion)
        for (const part of changed)
          for (const issue of last!.get(part.picture)!.findings) {
            if (['frozen', 'motion', 'flicker', 'light', 'colour'].includes(issue.code)) report.findings.push(issue)
          }
      const spans = await measureRange(
        { ...input, progress: (n) => input.progress((done + n * count) / total) },
        played,
        { start, end: range.end },
        report,
      )
      done += count
      const fresh = report.findings.filter((f) => f.frame >= range.start || f.code === 'missing')
      // Storyboard descriptions can also suggest a lighting change. Only decoded frames measured a cut.
      for (const finding of fresh) if (finding.code === 'light' || finding.code === 'colour') finding.measuredCut = true
      findings.push(...fresh)
      for (const part of changed) {
        if (!spans.some((span) => span.start <= Math.max(0, part.start - 1) && span.end >= part.end)) continue
        const issues = fresh.filter((f) => f.frame >= part.start && f.frame < part.end)
        if (issues.some((f) => f.code === 'missing')) continue
        part.saved = issues
        checked++
      }
    }
    input.signal.throwIfAborted()
    check()
    const next: Result = new Map()
    for (const { picture, key, saved } of parts) if (saved) next.set(picture, { key, findings: saved })
    cache.set(key, next)
    sessions.set(session, cache)
  }
  const ranges = gaps(parts)
  const pending = parts.length - checked - reused
  if (pending) notices.push(`还有 ${pending} 段未完成实测。`)
  notices.push('工程与本地信号检查不判断表演、语义和听感。')
  const unique = new Map(findings.map((f) => [JSON.stringify([f.frame, f.item, f.code, f.text]), f]))
  const indexed = events.map((event) => ({
    ...event,
    pending: ranges.some(
      (range) =>
        (event.start < range.end && event.end > range.start) || event.frames.some((frame) => frame >= range.start && frame < range.end),
    ),
  }))
  return {
    events: indexed,
    ranges,
    reused,
    checked,
    pending,
    findings: [...unique.values()].sort((a, b) => a.frame - b.frame),
    notices: [...new Set(notices)],
  }
}
