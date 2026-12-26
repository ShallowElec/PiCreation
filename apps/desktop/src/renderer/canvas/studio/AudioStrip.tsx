import { assetUrl } from '@picreation/kernel/shared/api'
import type { MediaAsset } from '@picreation/kernel/shared/media'
import { useState } from 'react'
import { Headphones } from '../../icons'
import './audioStrip.css'

/** Keep cards cheap even with many recordings on the canvas. Only play or fetch audio on request. */
export function AudioStrip({ media, name, compact = false }: { media: MediaAsset; name: string; compact?: boolean }) {
  const [failed, fail] = useState(false)
  return (
    <div className="studio-listen">
      <span>
        <Headphones />
        {failed ? <small role="alert">无法播放音频</small> : media.duration && `${+media.duration.toFixed(2)} 秒`}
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
