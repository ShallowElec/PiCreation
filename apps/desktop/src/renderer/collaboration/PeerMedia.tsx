import { assetUrl } from '@picreation/kernel/shared/api'
import type { PeerDocument, PeerUpdate } from '@picreation/kernel/shared/calls/collaboration'
import { useEffect, useState } from 'react'
import { api } from '../bridge'
import './peer.css'

interface Props {
  document: PeerDocument
  room: string
  transfer: PeerUpdate['transfer']
  availableMedia?: readonly string[]
}

const kinds = { image: '图片', video: '视频', audio: '音频' }
const noMedia: readonly string[] = []

export function PeerMedia({ document, room, transfer, availableMedia = noMedia }: Props) {
  const [ready, setReady] = useState<Set<string>>(() => new Set())
  const [error, setError] = useState('')
  const [requested, setRequested] = useState<Set<string>>(() => new Set())
  useEffect(() => {
    setReady(new Set())
    setError('')
    setRequested(new Set())
  }, [room, document.project])
  useEffect(() => {
    setReady((ids) => {
      const added = availableMedia.filter((asset) => !ids.has(asset))
      return added.length ? new Set([...ids, ...added]) : ids
    })
  }, [availableMedia])
  useEffect(() => {
    if (transfer?.state === 'ready') setReady((ids) => (ids.has(transfer.asset) ? ids : new Set([...ids, transfer.asset])))
    if (transfer && transfer.state !== 'loading')
      setRequested((ids) => (ids.has(transfer.asset) ? new Set([...ids].filter((id) => id !== transfer.asset)) : ids))
  }, [transfer])
  const sources = Array.from(new Map((document.media ?? []).map((source) => [source.asset, source])).values())
  const request = async (asset: string) => {
    if (requested.size || transfer?.state === 'loading') return
    setRequested((ids) => new Set([...ids, asset]))
    setError('')
    try {
      await api.peerMedia(room, asset)
    } catch (e) {
      setRequested((ids) => new Set([...ids].filter((id) => id !== asset)))
      setError(e instanceof Error && /[\u4e00-\u9fff]/.test(e.message) ? e.message : '无法获取素材')
    }
  }
  return (
    <>
      {document.episode && <span className="collaboration-note">{document.episode}</span>}
      {!!document.layout?.length && (
        <details>
          <summary>画布 · {document.layout.length}</summary>
          <PeerLayout document={document} ready={ready} />
        </details>
      )}
      {!!sources.length && (
        <details>
          <summary>素材 · {sources.length}</summary>
          {sources.map((source) => {
            const active = transfer?.asset === source.asset ? transfer : undefined
            const requestedHere = requested.has(source.asset)
            const busy = active?.state === 'loading' || requestedHere
            const src = assetUrl(source.asset)
            return (
              <div className="peer-source" key={source.asset}>
                <span>{source.name || kinds[source.kind]}</span>
                {ready.has(source.asset) ? (
                  source.kind === 'image' ? (
                    <img src={src} alt={source.name} />
                  ) : source.kind === 'audio' ? (
                    <audio controls src={src} aria-label={source.name} />
                  ) : (
                    <video src={src} preload="metadata" controls aria-label={source.name} />
                  )
                ) : (
                  <button
                    type="button"
                    className="pill"
                    disabled={requested.size > 0 || transfer?.state === 'loading'}
                    onClick={() => void request(source.asset)}
                  >
                    {busy
                      ? active?.state === 'loading' && active.total
                        ? Math.floor((100 * active.done) / active.total) + '%'
                        : active?.state === 'loading'
                          ? '正在获取'
                          : '已请求'
                      : active?.state === 'failed'
                        ? '重试'
                        : '获取' + kinds[source.kind]}
                  </button>
                )}
              </div>
            )
          })}
          {(error || transfer?.state === 'failed') && <p role="alert">{error || transfer?.error || '素材传输失败'}</p>}
        </details>
      )}
    </>
  )
}

function PeerLayout({ document, ready }: { document: PeerDocument; ready: Set<string> }) {
  const cards = document.layout ?? []
  const index = new Map(cards.map((card) => [card.id, card]))
  const names = new Map(document.items.map((item) => [item.key, item.name]))
  const xs = cards.map((card) => card.x)
  const ys = cards.map((card) => card.y)
  const bounds = [
    Math.min(...xs) - 10,
    Math.min(...ys) - 10,
    Math.max(...xs) - Math.min(...xs) + 232,
    Math.max(...ys) - Math.min(...ys) + 158,
  ]
  return (
    <svg className="peer-map" viewBox={bounds.join(' ')} aria-label="共享画布" role="img">
      {document.edges?.map((edge, i) => {
        const a = index.get(edge.from),
          b = index.get(edge.to)
        return a && b ? <line key={i} x1={a.x + 200} x2={b.x} y1={a.y + 60} y2={b.y + 60} stroke="currentColor" strokeWidth="2" /> : null
      })}
      {cards.map((card) => {
        const name = names.get('position:' + card.id) ?? card.preview?.name ?? ''
        return (
          <g key={card.id} transform={`translate(${card.x} ${card.y})`}>
            <title>{name}</title>
            <rect width="200" height="128" rx="12" fill="var(--sr-s2, #2b2723)" />
            {card.preview?.kind === 'image' && ready.has(card.preview.asset) && (
              <image href={assetUrl(card.preview.asset)} width="200" height="96" />
            )}
            <text x="10" y="117" fill="currentColor" fontSize="15">
              {name.slice(0, 12)}
            </text>
          </g>
        )
      })}
    </svg>
  )
}
