import { cutItemNames } from '@picreation/kernel/shared/cutChanges'
import type { FilmRange } from '@picreation/kernel/shared/productionFields'
import type { Cut } from '@picreation/kernel/shared/timeline'
import { timecode } from './assemble'

/** What a request is for: an operation as it was sent, or just its range. */
export type Scoped = { range?: FilmRange } & object

/** Fields that name items to leave alone or to go by, not those worked on. */
const others = new Set(['avoid', 'before', 'forbid', 'freeze', 'keep', 'reference'])

function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (typeof value !== 'object' || !value) return []
  return Object.entries(value).flatMap(([field, inner]) => (others.has(field) ? [] : stringsIn(inner)))
}

/** The items and the range a job was started with. By the time it ends another clip may be selected, which it is not for. */
export function JobScope({ cut, of }: { cut: Cut; of: Scoped | undefined }) {
  const names = cutItemNames(cut, new Set(stringsIn(of)))
  const range = of?.range
  if (!names.length && !range) return null
  return (
    <div className="job-scope" role="group" aria-label="处理范围">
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
