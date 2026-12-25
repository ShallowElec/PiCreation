import { assetUrl } from '@picreation/kernel/shared/api'
import type { PeerDocument, PeerUpdate } from '@picreation/kernel/shared/calls/collaboration'
import type { Worded } from '@picreation/kernel/shared/reason'
import { createContext, useContext, useEffect, useRef, useState, type PointerEvent, type RefObject } from 'react'
import { wordsOf } from '../../shared/failure'
import { api } from '../bridge'
import { Said } from '../said'
import './peer.css'

interface Props {
  document: PeerDocument
  room: string
  projectName: string
  transfer: PeerUpdate['transfer']
  availableMedia?: readonly string[]
  showLayout?: boolean
}

const kinds = { image: '图片', video: '视频', audio: '音频' }
const noMedia: readonly string[] = []

export const PeerAssets = createContext<{ ready: ReadonlySet<string>; panel?: RefObject<HTMLDetailsElement | null> | undefined }>({
  ready: new Set(),
})

export function PeerMedia({ document, room, projectName, transfer, availableMedia = noMedia, showLayout = true }: Props) {
  const { panel } = useContext(PeerAssets)
  const [ready, setReady] = useState<Set<string>>(() => new Set())
  const [error, setError] = useState<Worded | null>(null)
  const [requested, setRequested] = useState<Set<string>>(() => new Set())
  const [confirmedProject, setConfirmedProject] = useState<string | null>(null)
  const [pending, setPending] = useState<string | null>(null)
  useEffect(() => {
    setReady(new Set())
    setError(null)
    setRequested(new Set())
    setConfirmedProject(null)
    setPending(null)
  }, [room, document.project, projectName])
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
    setError(null)
    try {
      await api.peerMedia(room, asset)
    } catch (e) {
      setRequested((ids) => new Set([...ids].filter((id) => id !== asset)))
      setError(wordsOf(e, '无法获取素材，请重试'))
    }
  }
  const begin = (asset: string) => {
    if (confirmedProject === projectName) void request(asset)
    else setPending(asset)
  }
  const confirm = () => {
    if (!pending) return
    const asset = pending
    setConfirmedProject(projectName)
    setPending(null)
    void request(asset)
  }
  return (
    <>
      {document.episode && <span className="collaboration-note">{document.episode}</span>}
      {showLayout && !!document.layout?.length && (
        <details>
          <summary>画布 · {document.layout.length}</summary>
          <PeerLayout document={document} ready={ready} />
        </details>
      )}
      {!!sources.length && (
        <details ref={panel}>
          <summary>素材 · {sources.length}</summary>
          {pending && (
            <div className="peer-media-confirm" role="dialog" aria-label="确认获取素材">
              <p>将存入本机项目「{projectName}」</p>
              <button type="button" className="link" onClick={() => setPending(null)}>
                取消
              </button>
              <button type="button" className="pill primary" onClick={confirm}>
                确认获取
              </button>
            </div>
          )}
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
                    onClick={() => begin(source.asset)}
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
          {(error || transfer?.state === 'failed') && <p role="alert">{error?.message ?? transfer?.error ?? '素材传输失败'}</p>}
          <Said text={error?.detail} />
        </details>
      )}
    </>
  )
}

export function PeerLayout({
  document,
  ready,
  editable = false,
  onMove,
}: {
  document: PeerDocument
  ready: ReadonlySet<string>
  editable?: boolean
  onMove?(id: string, x: number, y: number): void
}) {
  const cards = document.layout ?? []
  const names = new Map(document.items.map((item) => [item.key, item.name]))
  const xs = cards.map((card) => card.x)
  const ys = cards.map((card) => card.y)
  const cardIds = cards.map((card) => card.id).join('\u0000')
  const bounds = cards.length
    ? [Math.min(...xs) - 10, Math.min(...ys) - 10, Math.max(...xs) - Math.min(...xs) + 232, Math.max(...ys) - Math.min(...ys) + 158]
    : [0, 0, 232, 158]
  const svg = useRef<SVGSVGElement | null>(null)
  const dragging = useRef<{ id: string; x: number; y: number; point: { x: number; y: number } } | undefined>(undefined)
  const [positions, setPositions] = useState<Record<string, { x: number; y: number }>>({})
  useEffect(() => {
    const ids = new Set(cardIds ? cardIds.split('\u0000') : [])
    setPositions((current) => Object.fromEntries(Object.entries(current).filter(([id]) => ids.has(id))))
  }, [cardIds])
  const point = (event: Pick<PointerEvent<SVGSVGElement>, 'clientX' | 'clientY'>) => {
    const rect = svg.current?.getBoundingClientRect()
    if (!rect || !rect.width || !rect.height) return { x: event.clientX, y: event.clientY }
    return {
      x: bounds[0]! + ((event.clientX - rect.left) / rect.width) * bounds[2]!,
      y: bounds[1]! + ((event.clientY - rect.top) / rect.height) * bounds[3]!,
    }
  }
  const start = (event: PointerEvent<SVGGElement>, card: (typeof cards)[number]) => {
    if (!editable || !onMove) return
    event.preventDefault()
    const position = positions[card.id] ?? card
    dragging.current = { id: card.id, x: position.x, y: position.y, point: point(event) }
    setPositions({ [card.id]: { x: position.x, y: position.y } })
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  const move = (event: PointerEvent<SVGSVGElement>) => {
    const drag = dragging.current
    if (!drag) return
    const next = point(event)
    setPositions((current) => ({
      ...current,
      [drag.id]: { x: Math.round(drag.x + next.x - drag.point.x), y: Math.round(drag.y + next.y - drag.point.y) },
    }))
  }
  const finish = (event: PointerEvent<SVGSVGElement>) => {
    const drag = dragging.current
    if (!drag) return
    const next = point(event)
    const position = { x: Math.round(drag.x + next.x - drag.point.x), y: Math.round(drag.y + next.y - drag.point.y) }
    dragging.current = undefined
    setPositions({ [drag.id]: position })
    if (position.x !== drag.x || position.y !== drag.y) onMove?.(drag.id, position.x, position.y)
  }
  const cancel = () => {
    const drag = dragging.current
    if (!drag) return
    dragging.current = undefined
    setPositions({ [drag.id]: { x: drag.x, y: drag.y } })
  }
  const shown = cards.map((card) => ({ ...card, ...(positions[card.id] ?? {}) }))
  const index = new Map(shown.map((card) => [card.id, card]))
  return (
    <svg
      className={`peer-map${editable ? ' editable' : ''}`}
      ref={svg}
      viewBox={bounds.join(' ')}
      aria-label="共享画布"
      role="img"
      onPointerMove={move}
      onPointerUp={finish}
      onPointerCancel={cancel}
    >
      {document.edges?.map((edge, i) => {
        const a = index.get(edge.from),
          b = index.get(edge.to)
        return a && b ? <line key={i} x1={a.x + 200} x2={b.x} y1={a.y + 60} y2={b.y + 60} stroke="currentColor" strokeWidth="2" /> : null
      })}
      {shown.map((card) => {
        const name = names.get('position:' + card.id) ?? card.preview?.name ?? ''
        return (
          <g
            key={card.id}
            className="peer-layout-card"
            transform={`translate(${card.x} ${card.y})`}
            onPointerDown={(event) => start(event, card)}
          >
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
