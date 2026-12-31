import { assetUrl } from '@picreation/kernel/shared/api'
import type { MediaAsset } from '@picreation/kernel/shared/media'
import { useState } from 'react'
import { Headphones } from '../../icons'
import { clock } from '../ImageNode'
import './audioStrip.css'

/** A length short enough for a thumbnail: tenths of a second, then a clock from what rounds to a minute. */
const short = (seconds: number) => {
  const tenths = Math.round(seconds * 10) / 10
  return tenths < 60 ? `${tenths}s` : clock(seconds)
}

/** Keep cards cheap even with many recordings on the canvas. Only play or fetch audio on request. */
export function AudioStrip({ media, name, compact = false }: { media: MediaAsset; name: string; compact?: boolean }) {
  const [failed, fail] = useState(false)
  const length = media.duration ? `${+media.duration.toFixed(2)} 秒` : undefined
  return (
    <div className="studio-listen">
      <span data-tip={compact ? length : undefined}>
        <Headphones />
        {failed ? <small role="alert">无法播放音频</small> : compact && media.duration ? short(media.duration) : length}
      </span>
      {!compact && (
        <audio
          controls
          preload="none"
          src={assetUrl(media.asset)}
          aria-label={name}
          onPointerDown={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
          onError={() => fail(true)}
          onPlay={(event) => {
            for (const other of document.querySelectorAll<HTMLAudioElement>('.studio-listen audio')) {
              if (other !== event.currentTarget && !other.paused) other.pause()
            }
          }}
        />
      )}
    </div>
  )
}
