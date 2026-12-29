import { useMemo, useState } from 'react'
import { equal } from '@picreation/core'
import { detached, endOf, filmLength, playedCut, type PlayedCut } from '@picreation/kernel/shared/timeline'
import { timecode } from './assemble'
import { soundName } from '@picreation/kernel/shared/clipProperties'
import type { CreateTab } from './creationJob'

type Props = Pick<CreateTab, 'cut' | 'busy' | 'readOnly' | 'onSeek' | 'onInspect' | 'onImportCaptions' | 'propose'>

function StartTranscript({ played, cut, busy, readOnly, onInspect, onImportCaptions }: Props & { played: PlayedCut }) {
  const [source, setSource] = useState('')
  const own = detached(cut)
  const sounds = played.sounds.filter((sound) => !cut.locked.includes(sound.track))
  const videos = played.clips.filter(
    (clip) => clip.source?.kind === 'video' && !own.has(clip.id) && !clip.protected && !cut.locked.includes('picture'),
  )
  const target =
    [...sounds, ...videos].find((item) => item.id === source) ?? sounds.find((s) => s.track === 'dialogue') ?? sounds[0] ?? videos[0]
  const locked = cut.locked.includes('captions')
  const empty = !filmLength(played)
  return (
    <section className="create-group">
      <h3>还没有带时码的对白字幕</h3>
      {empty ? <p>先在时间线上添加视频或声音，再转写或导入字幕。</p> : locked && <p>请先解锁字幕轨。</p>}
      {target && onInspect && (
        <>
          <label className="create-field">
            转写片段
            <select aria-label="转写片段" value={target.id} disabled={busy} onChange={(e) => setSource(e.currentTarget.value)}>
              {sounds.map((sound) => (
                <option key={sound.id} value={sound.id}>
                  {timecode(sound.start, cut.fps)} · 声音 · {soundName(sound)}
                </option>
              ))}
              {videos.map((clip) => (
                <option key={clip.id} value={clip.id}>
                  {timecode(clip.start, cut.fps)} · 视频 · {clip.name}
                </option>
              ))}
            </select>
          </label>
          <p>{'track' in target ? '在检视器的「转写与字幕」中生成字幕。' : '在检视器中先「分离音频」，再用「转写与字幕」。'}</p>
          <button type="button" className="primary" disabled={busy || readOnly || locked} onClick={() => onInspect(target.id)}>
            {'track' in target ? '前往转写与字幕' : '前往分离音频'}
          </button>
        </>
      )}
      {onImportCaptions && !empty && (
        <button type="button" disabled={busy || readOnly || locked} onClick={onImportCaptions}>
          导入 SRT / VTT 字幕
        </button>
      )}
    </section>
  )
}

export function CreateTranscript(props: Props) {
  const { cut, busy, readOnly, onSeek, onInspect, propose } = props
  const played = useMemo(() => playedCut(cut), [cut])
  // Export merges adjacent fragments of the same line. Editing needs each fragment's own id and played span.
  const cues = useMemo(
    () => played.captions.filter((cue) => !cue.lane && cue.frames > 0 && cue.text.trim()).sort((a, b) => a.start - b.start),
    [played],
  )
  const [basis, setBasis] = useState(cues)
  const [selected, setSelected] = useState<string[]>([])
  const [before, setBefore] = useState('')
  const [query, setQuery] = useState('')
  if (basis !== cues) {
    setBasis(cues)
    if (!equal(basis, cues)) {
      setSelected([])
      setBefore('')
    }
  }
  const chosen = useMemo(() => new Set(selected), [selected])
  const text = query.trim().toLowerCase()
  const visible = useMemo(() => (text ? cues.filter((cue) => cue.text.toLowerCase().includes(text)) : cues), [cues, text])
  if (!cues.length) return <StartTranscript {...props} played={played} />
  const disabled = busy || readOnly || cut.locked.includes('captions')
  const ids = () => cues.filter((cue) => chosen.has(cue.id)).map((cue) => cue.id)
  const hidden = text ? selected.length - visible.filter((cue) => chosen.has(cue.id)).length : 0
  const toggle = (id: string) => {
    if (id === before) setBefore('')
    setSelected(chosen.has(id) ? selected.filter((item) => item !== id) : [...selected, id])
  }
  return (
    <>
      <section className="create-group">
        <div className="create-row">
          <h3>对白字幕 · {cues.length} 句</h3>
          {cut.locked.includes('captions') && <span>字幕轨已锁定</span>}
        </div>
        <input
          type="search"
          aria-label="查找字幕"
          placeholder="查找字幕"
          disabled={busy}
          value={query}
          onChange={(e) => setQuery(e.currentTarget.value)}
        />
        {!visible.length && <p>没有匹配的字幕</p>}
        <ol className="create-list" aria-label="对白字幕">
          {visible.map((cue) => {
            const start = timecode(cue.start, cut.fps)
            const label = `${start} ${cue.text}`
            const checked = chosen.has(cue.id)
            return (
              <li className="create-item" key={cue.id}>
                <label className="create-row">
                  <input
                    type="checkbox"
                    aria-label={`选择字幕 ${label}`}
                    checked={checked}
                    disabled={disabled || (!checked && selected.length >= 500)}
                    onChange={() => toggle(cue.id)}
                  />
                  {cue.text}
                </label>
                <div className="create-row">
                  <button type="button" aria-label={`定位字幕 ${label}`} onClick={() => onSeek(cue.start)}>
                    <time>
                      {start} – {timecode(endOf(cue) - 1, cut.fps)}
                    </time>
                  </button>
                  {cue.review && <span>待复核</span>}
                  {onInspect && (
                    <button type="button" aria-label={`校对字幕 ${label}`} disabled={disabled} onClick={() => onInspect(cue.id)}>
                      校对
                    </button>
                  )}
                </div>
              </li>
            )
          })}
        </ol>
      </section>
      <section className="create-group">
        <div className="create-row">
          <h3>已选 {selected.length} 句</h3>
          {!!selected.length && (
            <button type="button" disabled={busy} onClick={() => setSelected([])}>
              清空选择
            </button>
          )}
        </div>
        {selected.length === 500 && <p>一次最多选择 500 句</p>}
        {hidden > 0 && <p>其中 {hidden} 句不在搜索结果中</p>}
        <label className="create-field">
          按时间线顺序移动到
          <select
            aria-label="移动到"
            value={before}
            disabled={disabled || !selected.length}
            onChange={(e) => setBefore(e.currentTarget.value)}
          >
            <option value="">片尾</option>
            {cues.map(
              (cue) =>
                !chosen.has(cue.id) && (
                  <option key={cue.id} value={cue.id}>
                    {timecode(cue.start, cut.fps)} · {cue.text} 之前
                  </option>
                ),
            )}
          </select>
        </label>
        <p>移动或删除会同步剪切所选时段的所有轨道，包括独立声音、配乐、叠加画面和标题。</p>
        <div className="create-actions">
          <button
            type="button"
            disabled={disabled || !selected.length}
            onClick={() => propose({ type: 'transcript', action: 'move', ids: ids(), ...(before && { before }) })}
          >
            预览移动
          </button>
          <button
            type="button"
            disabled={disabled || !selected.length}
            onClick={() => propose({ type: 'transcript', action: 'delete', ids: ids() })}
          >
            预览删除
          </button>
        </div>
      </section>
    </>
  )
}
