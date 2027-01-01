import * as icon from '../icons'
import { pointKey, type Point } from './pointing'

/** What the next question to 小派 carries, a chip for each part; one taken out stays as a faint button that puts it back. */
export function Points({
  points,
  goes,
  sees,
  disabled,
  onToggle,
}: {
  points: readonly Point[]
  goes(point: Point): boolean
  /** The model can be shown pictures. */
  sees: boolean
  disabled: boolean
  onToggle(point: Point): void
}) {
  if (!points.length) return null
  return (
    <div className="talk-points" role="group" aria-label="这句话附带的内容">
      {points.map((point) => {
        const { label, tip, pictures } = point
        const toggle = () => onToggle(point)
        if (!goes(point))
          return (
            <button
              key={pointKey(point)}
              type="button"
              className="talk-point off"
              aria-label={`附上${label}`}
              data-tip="附上"
              disabled={disabled}
              onClick={toggle}
            >
              <icon.Plus />
              <span className="talk-point-label">{label}</span>
            </button>
          )
        const looks = sees ? `小派会看到 ${pictures.length} 张图` : '当前模型看不了图'
        return (
          <span
            key={pointKey(point)}
            className="talk-point"
            data-tip={[tip, pictures.length && looks].filter(Boolean).join('\n') || undefined}
            data-tip-pictures={sees && pictures.length ? pictures.join(' ') : undefined}
          >
            <span className="talk-point-label">{label}</span>
            {pictures.length > 0 && (
              <span className={sees ? 'talk-point-eye' : 'talk-point-eye blind'} role="img" aria-label={looks}>
                {sees ? <icon.Eye /> : <icon.EyeOff />}
                {sees && pictures.length}
              </span>
            )}
            <button type="button" aria-label={`不附带${label}`} data-tip="这次不附带" disabled={disabled} onClick={toggle}>
              <icon.Close />
            </button>
          </span>
        )
      })}
    </div>
  )
}
