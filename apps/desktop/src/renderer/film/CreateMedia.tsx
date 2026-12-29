import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { assetUrl } from '@picreation/kernel/shared/api'
import type { CreateOf, MediaEntry, MediaMatch } from '@picreation/kernel/shared/filmCreation'
import { searchMedia } from '@picreation/kernel/shared/creationMedia'
import { stillOf } from '@picreation/kernel/shared/media'
import { lengthText } from '@picreation/kernel/shared/shotLength'
import { framesLeft } from '@picreation/kernel/shared/timeline'
import { timecode } from './assemble'
import { useCreateRange } from './CreateRhythm'
import type { CreateTab } from './creationJob'

type View = Pick<
  CreateTab,
  'cut' | 'episode' | 'media' | 'busy' | 'blocked' | 'readOnly' | 'frame' | 'range' | 'onSeek' | 'assist' | 'propose'
>
type Mode = 'local' | 'all' | 'vision'
const kinds = { image: '图片', video: '视频', audio: '音频' }
const batch = 40

function VisualActions({ view, entry, second }: { view: View; entry: MediaEntry; second?: number }) {
  const { busy, readOnly, cut, frame, propose } = view
  const { source, ref } = entry
  const { start, end, scope, chooser } = useCreateRange(view)
  const [style, setStyle] = useState<CreateOf<'reference'>['style']>('both')
  const panel = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    panel.current?.scrollIntoView({ block: 'nearest' })
  }, [ref])
  const at = scope.range ? start : frame
  const inFrame = source.kind === 'video' ? Math.floor((second ?? 0) * cut.fps + 1e-6) : 0
  const frames = Math.min(end - at, scope.range ? end - start : 3 * cut.fps, framesLeft({ source, inFrame }, cut.fps))
  const locked = cut.locked.includes('picture')
  const disabled = busy || readOnly
  const reference = (style: CreateOf<'reference'>['style']) => propose({ type: 'reference', ref, style, ...scope })
  return (
    <section className="create-group" ref={panel}>
      <h3>{source.name}</h3>
      {chooser}
      {locked && <p>画面轨已锁定</p>}
      {end > 0 &&
        (frames > 0 ? (
          <>
            <p>
              从{scope.range ? '入点' : '播放头'} <time>{timecode(at, cut.fps)}</time> 静音叠加 {frames} 帧，保留原声和字幕。
            </p>
            <button
              type="button"
              className="primary"
              disabled={disabled || locked}
              onClick={() => propose({ type: 'broll', ...scope, placements: [{ ref, start: at, frames, inFrame }] })}
            >
              预览静音补画面
            </button>
          </>
        ) : (
          <p>请检查播放头位置和素材剩余时长。</p>
        ))}
      {source.kind === 'video' && (
        <>
          <div className="create-row">
            <h3>参考视频风格</h3>
            <button type="button" disabled={disabled} onClick={() => reference('analyze')}>
              本地分析参考
            </button>
          </div>
          <p>分析整段参考视频，套用到范围内未受保护的完整主轨镜头。</p>
          <label className="create-field">
            套用风格
            <select
              aria-label="套用风格"
              value={style}
              disabled={disabled || locked}
              onChange={(e) => setStyle(e.currentTarget.value as typeof style)}
            >
              <option value="both">节奏、转场、色调与构图</option>
              <option value="rhythm">节奏与转场</option>
              <option value="look">色调与构图</option>
            </select>
          </label>
          <button type="button" disabled={disabled || locked || !end} onClick={() => reference(style)}>
            预览套用风格
          </button>
        </>
      )}
    </section>
  )
}

export function CreateMedia(view: View) {
  const { media, cut, episode, busy, blocked, onSeek, assist } = view
  const [query, setQuery] = useState('')
  const [mode, setMode] = useState<Mode>('local')
  const [samples, setSamples] = useState<string[]>([])
  const [vision, setVision] = useState<MediaMatch[]>()
  const [active, setActive] = useState<string>()
  const [limit, setLimit] = useState(batch)
  const phrase = query.trim()
  const entries = useMemo(() => new Map(media.map((entry) => [entry.ref, entry])), [media])
  const rows = useMemo(
    () => (mode === 'vision' ? (vision ?? []).filter(({ ref }) => entries.has(ref)) : searchMedia(media, mode === 'local' ? phrase : '')),
    [mode, vision, entries, media, phrase],
  )
  const refs = samples.filter((ref) => entries.has(ref))
  if (refs.length !== samples.length) setSamples(refs)
  const selected = active ? rows.find(({ ref }) => ref === active) : undefined
  const switchTo = (mode: Mode) => {
    setMode(mode)
    setLimit(batch)
    setActive(undefined)
  }
  const find = () => {
    assist({ type: 'vision', refs, query: phrase }, (result) => {
      if (result.type !== 'vision') return
      setVision(result.matches)
      switchTo('vision')
    })
  }
  if (!media.length) return <p>项目中还没有可搜索的素材，请先导入或生成素材。</p>
  return (
    <>
      <section className="create-group">
        <label className="create-field">
          搜索项目素材
          <input
            type="search"
            aria-label="搜索项目素材"
            placeholder="输入场景、动作、对白或素材名"
            value={query}
            maxLength={4000}
            disabled={busy}
            onChange={(e) => {
              setQuery(e.currentTarget.value)
              setVision(undefined)
              switchTo('local')
            }}
          />
        </label>
        <div className="create-row" role="group" aria-label="素材来源">
          {phrase && (
            <>
              <button type="button" disabled={busy} aria-pressed={mode === 'local'} onClick={() => switchTo('local')}>
                本地匹配
              </button>
              <button type="button" disabled={busy} aria-pressed={mode === 'all'} onClick={() => switchTo('all')}>
                全部素材
              </button>
              {vision && (
                <button type="button" disabled={busy} aria-pressed={mode === 'vision'} onClick={() => switchTo('vision')}>
                  画面匹配
                </button>
              )}
            </>
          )}
          <span role="status">{rows.length} 项</span>
        </div>
        {!rows.length && <p>{mode === 'vision' ? '所选画面中没有匹配项。' : '没有文本匹配，可从「全部素材」中选取画面样本。'}</p>}
        <ol className="create-list" aria-label="项目素材">
          {rows.slice(0, limit).map(({ ref, reason, second }) => {
            const { source, uses } = entries.get(ref)!
            const still = stillOf(source)
            const use = uses.find(
              (item) => item.episodeId === episode.id && item.cutId === cut.id && (second === undefined || second === item.second),
            )
            const checked = refs.includes(ref)
            return (
              <li className="create-item" key={ref}>
                <div className="create-row">
                  {still && <img src={assetUrl(still)} alt="" loading="lazy" width={48} height={32} style={{ objectFit: 'cover' }} />}
                  <strong>{source.name}</strong>
                  <span>
                    {kinds[source.kind]}
                    {source.duration !== undefined && ` · ${lengthText(source.duration)}`}
                  </span>
                </div>
                <p>{reason}</p>
                {(second !== undefined || use) && (
                  <div className="create-row">
                    {second !== undefined && <span>源位置 {lengthText(second)}</span>}
                    {use && (
                      <button type="button" disabled={busy} aria-label={`定位本版 ${source.name}`} onClick={() => onSeek(use.frame)}>
                        本版 <time>{timecode(use.frame, cut.fps)}</time>
                      </button>
                    )}
                  </div>
                )}
                {source.kind !== 'audio' && (
                  <div className="create-row">
                    <label className="create-row">
                      <input
                        type="checkbox"
                        aria-label={`画面样本 ${source.name}`}
                        checked={checked}
                        disabled={busy || (!checked && refs.length >= 12)}
                        onChange={() => setSamples(checked ? refs.filter((item) => item !== ref) : [...refs, ref])}
                      />
                      画面样本
                    </label>
                    <button
                      type="button"
                      aria-pressed={active === ref}
                      aria-label={`选用素材 ${source.name}`}
                      disabled={busy}
                      onClick={() => setActive(active === ref ? undefined : ref)}
                    >
                      {source.kind === 'video' ? '补画面 / 参考风格' : '补画面'}
                    </button>
                  </div>
                )}
              </li>
            )
          })}
          {rows.length > limit && (
            <li>
              <button type="button" onClick={() => setLimit(limit + batch)}>
                显示更多素材
              </button>
            </li>
          )}
        </ol>
        <div className="create-row">
          <span>已选样本 {refs.length}/12</span>
          {!!refs.length && (
            <button type="button" disabled={busy} onClick={() => setSamples([])}>
              清空样本
            </button>
          )}
          <button type="button" disabled={busy || view.readOnly || !!blocked || !phrase || !refs.length} onClick={find}>
            小派查找画面
          </button>
        </div>
        <p>{blocked || '本地搜索不发送素材。确认后仅发送搜索词和所选画面的采样图。'}</p>
      </section>
      {selected && <VisualActions view={view} entry={entries.get(selected.ref)!} second={selected.second} />}
    </>
  )
}
