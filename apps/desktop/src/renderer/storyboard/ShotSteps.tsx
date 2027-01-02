import { Back } from '../icons'
import type { StoryShot } from './draft'

/** Step through the visible shots. Only the script can start at the first one without a selection. */
export function ShotSteps({
  shots,
  index,
  board = false,
  onStep,
}: {
  shots: readonly StoryShot[]
  index: number
  board?: boolean
  onStep(shot: StoryShot): void
}) {
  const step = (by: -1 | 1, label: string) => {
    const shot = board && index < 0 ? undefined : shots[index + by]
    return (
      <button
        type="button"
        role={board ? undefined : 'menuitem'}
        aria-label={label}
        data-tip={board ? label : undefined}
        disabled={!shot}
        onClick={() => shot && onStep(shot)}
      >
        <Back />
        {!board && label}
      </button>
    )
  }
  return (
    <span className="story-steps">
      {step(-1, '上一镜')}
      {step(1, '下一镜')}
    </span>
  )
}
