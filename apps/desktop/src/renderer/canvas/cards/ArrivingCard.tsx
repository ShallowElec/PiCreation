import * as act from '../../actions'
import { Picture } from '../../icons'
import type { Store } from '../../store'
import type { Tier } from '../lod'
import { CloseCard, placed, TitleRow } from './CardFrame'
import { MakingBadge, NotMadeBand, NotMadeDot } from './CreationStatus'

/**
 * The card of a file being brought in, from the drop until its picture stands there (`Arriving`): the picture as the page
 * itself can show it, in its own shape once that is known. It says so once that takes a while; not brought in, it says why
 * and can be asked for again or closed.
 */
export function ArrivingCard({
  store,
  arriving: { key, name, rect, src, shape, notMade },
  tier,
  titled,
}: {
  store: Store
  arriving: act.Arriving
  tier: Tier
  titled: boolean
}) {
  const full = tier === 'full'
  return (
    <div className="card2d making-card" data-arriving={key} data-tier={tier} style={placed(rect, tier)}>
      <TitleRow icon={<Picture />} name={name} titled={titled}>
        {notMade && <CloseCard close={() => act.giveUp(store, key)} />}
      </TitleRow>
      <div className="card2d-stack">
        <div className="card2d-box">
          <div className="card2d-media" style={{ height: rect.h }}>
            {src ? (
              <img src={src} alt="" draggable={false} />
            ) : (
              <span className="card2d-empty">
                <Picture />
              </span>
            )}
            {notMade && full && <NotMadeBand notMade={notMade} />}
          </div>
          {full && (
            <div className="card2d-body">
              <div className="card2d-line">{shape && <span className="card2d-tag">{`${shape.width} × ${shape.height}`}</span>}</div>
            </div>
          )}
        </div>
        {!notMade && <MakingBadge words="正在导入" dot={!full} />}
        {notMade && !full && <NotMadeDot notMade={notMade} />}
      </div>
    </div>
  )
}
