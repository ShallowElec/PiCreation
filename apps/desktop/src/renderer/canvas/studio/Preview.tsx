import type { StudioMedia } from '@picreation/kernel/shared/studio'
import { useState } from 'react'
import { mediaUrl } from './fields'
import { StudioWave } from './StudioWave'

export function Preview({ media, label, wave = false }: { media: StudioMedia; label: string; wave?: boolean }) {
  const [failed, setFailed] = useState<string>()
  const [time, setTime] = useState(0)
  const { asset, kind, width, height, duration, poster, fps } = media
  const player = {
    'aria-label': label,
    src: mediaUrl(asset),
    onError: () => setFailed(asset),
    controls: true,
    preload: 'metadata',
  }
  return (
    <figure className="studio-preview">
      {failed === asset ? (
        <p role="alert">素材无法预览，请重新选择</p>
      ) : kind === 'image' ? (
        <img src={player.src} alt={label} draggable={false} onError={player.onError} />
      ) : (
        <>
          {wave && <StudioWave source={media} time={time} />}
          {kind === 'video' ? (
            <video
              {...player}
              playsInline
              poster={poster ? mediaUrl(poster) : undefined}
              onTimeUpdate={wave ? (e) => setTime(e.currentTarget.currentTime) : undefined}
            />
          ) : (
            <audio {...player} onTimeUpdate={wave ? (e) => setTime(e.currentTarget.currentTime) : undefined} />
          )}
        </>
      )}
      <figcaption>
        {label} · {kind === 'audio' ? '声音' : `${width} × ${height}`}
        {duration ? ` · ${+duration.toFixed(2)} 秒` : ''}
        {kind === 'video' && fps ? ` · ${+fps.toFixed(3)} 帧/秒` : ''}
      </figcaption>
    </figure>
  )
}
