import { activeCut, filmId, type Episode } from '@picreation/kernel/shared/film'
import { filmUnderWay } from '@picreation/kernel/shared/filmExport'
import type { Worded } from '@picreation/kernel/shared/reason'
import { sizeText } from '@picreation/kernel/shared/size'
import type { Cut, PlayedCut, StoredCut } from '@picreation/kernel/shared/timeline'
import type { CacheAction, CacheStatus } from '@picreation/kernel/shared/workprint'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { wordsOf } from '../../shared/failure'
import { api, randomId } from '../bridge'
import { ChevronDown, Close } from '../icons'
import { holdModal } from '../modal'
import { Said } from '../said'
import { holds, useStore, type Store } from '../store'
import { Switch } from '../ui/inputs'
import { Meter } from '../ui/meters'
import { timecode } from './assemble'
import { mayCancel } from './exports'
import { MonitorCache } from './Monitor'
import { useFilm, useSeen } from './project'
import './previewCache.css'

type Range = CacheStatus['renders'][number]['range']
type Change = Exclude<CacheAction, { type: 'status' }>
type Target = { of: { documentId: string; episodeId: string; cut: StoredCut }; seen: number }
interface Answer {
  target: Target
  after: string | undefined
  status?: CacheStatus
  error?: Worded
}

/** Only a status lookup runs automatically. Its hits belong to one saved view, including the shots followed by the cut. */
export function PreviewCache({
  store,
  episode,
  cut,
  range,
  children,
}: {
  store: Store
  episode: Episode
  cut: Cut
  range?: Range
  children: ReactNode
}) {
  const editor = useFilm(store)
  const documentId = useStore(store, (s) => s.documentId)
  const seen = useSeen(editor.film, cut)
  const online = useStore(store, (s) => s.online)
  const allowed = useStore(store, (s) => holds(s, 'own') && holds(s, 'edit')) && !editor.closed.has(filmId('cut', episode.id, cut.id))
  const job = useStore(store, (s) => s.filmJob)
  const running = filmUnderWay(job) ? job : undefined
  const caching = running?.kind === 'cache' ? running : undefined
  const after = !running && job?.kind === 'cache' ? job.id : undefined
  const blocked = !online ? '未连接，正在使用原片' : editor.status !== 'saved' ? '改动保存后即可使用预览缓存' : undefined
  const target = useMemo(() => {
    const stored = activeCut(episode)
    return allowed && !blocked && stored.id === cut.id ? { of: { documentId, episodeId: episode.id, cut: stored }, seen } : undefined
  }, [allowed, blocked, documentId, episode, cut, seen])
  const [answer, setAnswer] = useState<Answer>()
  const [pending, setPending] = useState<string>()
  const [stopping, setStopping] = useState(false)
  const [problem, setProblem] = useState<{ target: Target; error: Worded }>()
  const [enabled, setEnabled] = useState(true)
  const [open, setOpen] = useState(false)
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set())
  const fail = useCallback((url: string) => setFailed((bad) => (bad.has(url) ? bad : new Set(bad).add(url))), [])
  // Once invalidated, a hit must not reappear when a later, unrelated job replaces the completion event.
  if (answer && after && answer.after !== after) setAnswer(undefined)
  const current = answer?.target === target ? answer : undefined
  const status = current?.status
  const error = current?.error ?? (problem?.target === target ? problem?.error : undefined)
  const sources = useMemo(() => {
    if (!enabled || !status) return
    const proxies = new Map<string, string>()
    for (const { asset, url } of status.proxies) if (!failed.has(url)) proxies.set(asset, url)
    return {
      proxies,
      renders: status.renders,
      broken: proxies.size < status.proxies.length || status.renders.some(({ url }) => failed.has(url)),
    }
  }, [status, enabled, failed])
  const busy = !!running || !!pending
  const cachingNow = !!caching
  useEffect(() => {
    // A cache job started by the agent can finish without changing the document revision.
    if (!target || current || pending || cachingNow) return
    let live = true
    void api.filmCache({ ...target.of, rev: store.state.rev, action: { type: 'status' } }, randomId()).then(
      (status) => {
        if (live) setAnswer({ target, after, status })
      },
      (cause: unknown) => {
        if (live) setAnswer({ target, after, error: wordsOf(cause, '读取预览缓存失败，正在使用原片') })
      },
    )
    return () => {
      live = false
    }
  }, [store, target, current, after, pending, cachingNow])

  const change = async (action: Change) => {
    if (!target || busy || !status) return
    const id = randomId()
    setPending(id)
    setProblem(undefined)
    try {
      const next = await api.filmCache({ ...target.of, rev: store.state.rev, action }, id)
      setAnswer({ target, after: id, status: next })
    } catch (cause) {
      // A cancelled batch may already have published some proxies or evicted old files.
      setAnswer(undefined)
      const last = store.state.filmJob
      if (last?.id !== id || last.state !== 'cancelled') setProblem({ target, error: wordsOf(cause, '更新预览缓存失败，请重试') })
    } finally {
      setPending(undefined)
    }
  }
  const cancel = async () => {
    if (!caching || stopping || !mayCancel(store.state, caching)) return
    setStopping(true)
    try {
      await api.cancelFilm(caching.id)
    } catch (cause) {
      if (target) setProblem({ target, error: wordsOf(cause, '取消失败，请重试') })
    } finally {
      setStopping(false)
    }
  }

  return (
    <MonitorCache.Provider
      value={
        !allowed
          ? null
          : {
              cutId: cut.id,
              proxies: sources?.proxies,
              renders: sources?.renders,
              failed,
              fail,
              controls: (played, length, showing) => (
                <>
                  <button
                    type="button"
                    className="film-cache-toggle"
                    aria-label="预览缓存"
                    aria-haspopup="dialog"
                    aria-expanded={open}
                    data-tip={`预览缓存 · 当前${showing}，导出使用原片`}
                    onClick={() => setOpen(true)}
                  >
                    {caching
                      ? caching.state === 'queued'
                        ? '排队中'
                        : `缓存 ${caching.progress}%`
                      : sources?.broken
                        ? '缓存异常'
                        : enabled && showing === '原片'
                          ? '缓存'
                          : showing}
                    <ChevronDown />
                  </button>
                  {open && (
                    <CacheDialog close={() => setOpen(false)}>
                      <div className="film-cache-row">
                        <span>自动使用缓存</span>
                        <Switch label="自动使用预览缓存" checked={enabled} onChange={setEnabled} />
                      </div>
                      <p>当前预览：{showing}。导出始终使用原片。</p>
                      {sources?.broken && <p role="alert">部分缓存无法播放，已切回实时预览。请重建对应缓存。</p>}
                      {blocked ? (
                        <p role="status">{blocked}</p>
                      ) : status ? (
                        <Settings
                          key={cut.id}
                          cut={played}
                          range={range ?? { start: 0, end: length }}
                          marked={!!range}
                          status={status}
                          disabled={busy}
                          change={(action) => void change(action)}
                        />
                      ) : (
                        !busy && !error && <p role="status">正在读取预览缓存…</p>
                      )}
                      {caching ? (
                        <div className="film-cache-row" role="status">
                          <Meter
                            progress
                            label={caching.state === 'queued' ? '排队中' : '正在更新缓存'}
                            value={caching.progress}
                            max={100}
                            valueText={`${caching.progress}%`}
                          />
                          {online && mayCancel(store.state, caching) && (
                            <button type="button" className="film-tool" disabled={stopping} onClick={() => void cancel()}>
                              {stopping ? '正在取消…' : '取消任务'}
                            </button>
                          )}
                        </div>
                      ) : busy ? (
                        <p role="status">{pending ? '正在更新缓存…' : '请等待当前剪辑任务完成'}</p>
                      ) : (
                        job?.kind === 'cache' && job.state === 'cancelled' && <p role="status">缓存任务已取消</p>
                      )}
                      {error && (
                        <div role="alert">
                          {error.message}
                          <Said text={error.detail} />
                          {current?.error && (
                            <button type="button" className="film-tool" onClick={() => setAnswer(undefined)}>
                              重新读取
                            </button>
                          )}
                        </div>
                      )}
                    </CacheDialog>
                  )}
                </>
              ),
            }
      }
    >
      {children}
    </MonitorCache.Provider>
  )
}

function CacheDialog({ close, children }: { close(): void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    const release = holdModal('preview-cache')
    return () => {
      dialog.close()
      release()
    }
  }, [])
  return (
    <dialog
      className="film-cache-dialog"
      ref={ref}
      aria-label="预览缓存"
      onCancel={(e) => {
        e.preventDefault()
        close()
      }}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) close()
      }}
    >
      <div>
        <header className="film-cache-row">
          <h2>预览缓存</h2>
          <button type="button" className="icon-button" aria-label="关闭预览缓存" onClick={close}>
            <Close />
          </button>
        </header>
        {children}
      </div>
    </dialog>
  )
}

const limits = [0.5, 1, 2, 5, 10].map((n) => n * 1024 ** 3)
const quota = (bytes: number) => (limits.includes(bytes) ? `${bytes / 1024 ** 3} GiB` : sizeText(bytes))
function Settings({
  cut,
  range,
  marked,
  status,
  disabled,
  change,
}: {
  cut: PlayedCut
  range: Range
  marked: boolean
  status: CacheStatus
  disabled: boolean
  change(action: Change): void
}) {
  const videos = useMemo(() => {
    const names = new Map<string, string>()
    for (const items of [cut.clips, cut.overlays, cut.sounds]) {
      if (items) for (const { source } of items) if (source?.kind === 'video') names.set(source.asset, source.name)
    }
    return names
  }, [cut])
  const [asset, setAsset] = useState('')
  const [confirm, setConfirm] = useState<Extract<Change, { type: 'clear' | 'limit' }>>()
  const { bytes, limit, proxies, renders } = status
  const selected = videos.has(asset) ? asset : ''
  const cached = selected ? proxies.some((item) => item.asset === selected) : videos.size > 0 && proxies.length === videos.size
  const rendered = renders.some((item) => item.range.start === range.start && item.range.end === range.end)
  return (
    <>
      <div className="film-cache-row">
        <label>
          视频代理 · {proxies.length}/{videos.size}
          <select aria-label="代理素材" value={selected} disabled={disabled || !videos.size} onChange={(e) => setAsset(e.target.value)}>
            <option value="">{videos.size ? '全部视频' : '没有视频素材'}</option>
            {Array.from(videos, ([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <button
          className="film-tool"
          type="button"
          disabled={disabled || !videos.size}
          onClick={() => change({ type: 'proxy', ...(selected && { assets: [selected] }), ...(cached && { rebuild: true }) })}
        >
          {cached ? '重建代理' : '生成代理'}
        </button>
      </div>
      <div className="film-cache-row">
        <div>
          {marked ? '入点到出点' : '整片'} · 已缓存 {renders.length} 段
          <p>
            {timecode(range.start, cut.fps)} – {timecode(range.end, cut.fps)}
          </p>
        </div>
        <button
          className="film-tool"
          type="button"
          disabled={disabled || range.end <= range.start}
          onClick={() => change({ type: 'render', range, ...(rendered && { rebuild: true }) })}
        >
          {rendered ? '重建预渲染' : marked ? '预渲染选段' : '预渲染整片'}
        </button>
      </div>
      <p>播放时优先用预渲染，暂停后可编辑。用 I、O 标记选段。</p>
      <Meter label="本项目缓存" value={bytes} max={limit} valueText={`${bytes ? sizeText(bytes) : '0 B'} / ${quota(limit)}`} />
      <div className="film-cache-row">
        <label>
          占用上限
          <select
            aria-label="项目缓存上限"
            disabled={disabled}
            value={limit}
            onChange={(e) => {
              const next = Number(e.target.value)
              if (next < bytes) setConfirm({ type: 'limit', bytes: next })
              else {
                setConfirm(undefined)
                change({ type: 'limit', bytes: next })
              }
            }}
          >
            {!limits.includes(limit) && <option value={limit}>{quota(limit)}</option>}
            {limits.map((n) => (
              <option key={n} value={n}>
                {quota(n)}
              </option>
            ))}
          </select>
        </label>
        <button className="film-tool" type="button" disabled={disabled || !bytes} onClick={() => setConfirm({ type: 'clear' })}>
          清空缓存
        </button>
      </div>
      {confirm ? (
        <div className="film-cache-confirm">
          <p>
            {confirm.type === 'clear'
              ? '清空本项目所有版本的代理和预渲染？原片不会删除。'
              : `降低至 ${quota(confirm.bytes)} 会清理超额缓存，继续吗？`}
          </p>
          <div className="film-cache-row">
            <button type="button" className="film-tool" onClick={() => setConfirm(undefined)}>
              取消
            </button>
            <button
              type="button"
              className="film-tool"
              disabled={disabled}
              onClick={() => {
                setConfirm(undefined)
                change(confirm)
              }}
            >
              {confirm.type === 'clear' ? '确认清空' : '确认调整'}
            </button>
          </div>
        </div>
      ) : (
        <p>超出上限时，优先清理最久未使用的缓存。</p>
      )}
    </>
  )
}
