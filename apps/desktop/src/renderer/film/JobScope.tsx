import { cutItemNames } from '@picreation/kernel/shared/cutChanges'
import type { CreateOf } from '@picreation/kernel/shared/filmCreation'
import type { FilmRange } from '@picreation/kernel/shared/productionFields'
import type { Cut } from '@picreation/kernel/shared/timeline'
import { timecode } from './assemble'

/** What a request is for: an operation as it was sent, or just its range. */
export type Scoped = { range?: FilmRange } & object

/** What works on the whole cut where it names neither items nor a range. */
const wide = new Set(['auditProgram', 'audit', 'beats', 'directionPlan', 'grade', 'matchStyle', 'mix', 'pacing', 'reference', 'reframe'])
const directs = new Set(['alternatives', 'analyze', 'direct'])

/** Only the fields that set the scope. Others name items to leave alone, to go by or to take from. */
function itemsOf(of: Scoped): string[] {
  const { type, action, id, ids, next, target, recording, captions, lines } = of as Record<string, unknown>
  // Its item is the sound the ambience is sampled from.
  if (type === 'foley' && action === 'ambience') return []
  const cues = type === 'localize' ? (lines as CreateOf<'localize'>['lines']).map(({ cue }) => cue) : []
  // An external recording laid on the timeline already, which is moved into sync.
  const laid = type === 'soundSync' && recording ? (recording as { id?: string }).id : undefined
  return [id, ids, next, target, captions, laid, cues].flat().filter((item) => typeof item === 'string')
}

function isWide(of: Scoped): boolean {
  const { type, action } = of as Record<string, unknown>
  return type === 'director' ? directs.has(String(action)) : wide.has(String(type))
}

/** The items and the range a job was started with. By the time it ends another clip may be selected, which it is not for. */
export function JobScope({ cut, of }: { cut: Cut; of: Scoped | undefined }) {
  if (!of) return null
  const names = cutItemNames(cut, new Set(itemsOf(of)))
  const { range } = of
  const whole = !names.length && !range && isWide(of)
  if (!names.length && !range && !whole) return null
  return (
    <div className="job-scope" role="group" aria-label="处理范围">
      {whole && <strong>全片</strong>}
      {!!names.length && (
        <strong>
          {names.slice(0, 3).join('、')}
          {names.length > 3 && ` 等 ${names.length} 项`}
        </strong>
      )}
      {range && (
        <time>
          {timecode(range.start, cut.fps)} – {timecode(range.end - 1, cut.fps)}
        </time>
      )}
    </div>
  )
}
