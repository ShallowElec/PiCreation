import { assetUrl } from '@picreation/kernel/shared/api'
import type { PeerItem } from '@picreation/kernel/shared/calls/collaboration'
import { editCut, type EditAction } from '@picreation/kernel/shared/editCut'
import type { Worded } from '@picreation/kernel/shared/reason'
import { audible, cutSchema, pictureLength, playedCut, type Cut, type FilmSource } from '@picreation/kernel/shared/timeline'
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { wordsOf } from '../../shared/failure'
import { timecode } from '../film/assemble'
import { Inspector } from '../film/Inspector'
import { Monitor } from '../film/Monitor'
import { Timeline } from '../film/Timeline'
import { Said } from '../said'
import { PeerAssets } from './PeerMedia'
import './peer.css'

interface Props {
  item: PeerItem
  value: string
  editable: boolean
  onChange(next: string): void
  onFocus(): void
}

const audioUrl = (source: FilmSource) => assetUrl(source.asset)

export function PeerCut({ item, value, editable, onChange, onFocus }: Props) {
  const { ready, panel } = useContext(PeerAssets)
  const cut = useMemo(() => {
    try {
      return cutSchema.safeParse(JSON.parse(value)).data
    } catch {
      return undefined
    }
  }, [value])
  const [open, setOpen] = useState(false)
  if (!cut) return <p role="alert">无法读取剪辑</p>
  const missing = new Map<string, string>()
  const requireSource = (source: FilmSource) => {
    if (!ready.has(source.asset)) missing.set(source.asset, source.name || '未命名素材')
  }
  const { clips, sounds } = playedCut(cut)
  for (const clip of clips) if (clip.source) requireSource(clip.source)
  for (const sound of sounds) if (audible(cut, sound.track)) requireSource(sound.source)
  const warning = missing.size ? `缺少 ${missing.size} 个素材` : ''
  return (
    <>
      <button
        type="button"
        className="peer-open"
        onClick={() => {
          onFocus()
          setOpen(true)
        }}
      >
        <span>{item.name}</span>
        <span>
          {cut.clips.length} 个片段 · {timecode(pictureLength(cut), cut.fps)}
        </span>
        <span>查看剪辑</span>
      </button>
      {warning && (
        <div className="peer-missing">
          <strong>{warning}</strong>
          <span>待获取：{[...missing.values()].join('、')}</span>
          {panel && (
            <button
              type="button"
              className="link"
              onClick={() => {
                const details = panel.current
                if (!details) return
                details.open = true
                details.scrollIntoView({ block: 'start' })
                details.querySelector('summary')?.focus({ preventScroll: true })
              }}
            >
              打开素材
            </button>
          )}
        </div>
      )}
      {open && <SharedTimeline cut={cut} warning={warning} editable={editable} onChange={onChange} onClose={() => setOpen(false)} />}
    </>
  )
}

function SharedTimeline({
  cut,
  warning,
  editable,
  onClose,
  onChange,
}: Pick<Props, 'editable' | 'onChange'> & { cut: Cut; warning: string; onClose(): void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [frame, setFrame] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [selected, select] = useState<string>()
  const [error, setProblem] = useState<Worded | null>(null)
  const setError = (message: string) => setProblem(message ? { message } : null)
  const length = pictureLength(cut)
  const played = useMemo(() => playedCut(cut), [cut])
  const pause = useCallback(() => setPlaying(false), [])
  const seek = (f: number) => {
    pause()
    setFrame(Math.max(0, Math.min(f, length)))
  }
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  useEffect(() => {
    setFrame((f) => Math.min(length, f))
  }, [length])
  const update = (next: Cut) => {
    if (!editable) return
    pause()
    if (next.locked.join() !== cut.locked.join()) {
      setError('只有所有者能锁定轨道')
      return
    }
    const data = JSON.stringify(next)
    if (data.length > 100000 || !cutSchema.safeParse(next).success) {
      setError(data.length > 100000 ? '剪辑过大，无法同步' : '剪辑参数无效')
      return
    }
    setError('')
    onChange(data)
  }
  const edit = (action: EditAction) => {
    try {
      update(editCut(cut, action))
    } catch (e) {
      setProblem(wordsOf(e, '无法编辑片段，请重试'))
    }
  }
  return (
    <dialog className="peer-cut" ref={dialog} aria-label={cut.name} onClose={onClose}>
      <header>
        <strong>{cut.name}</strong>
        <span>{editable ? '本地草稿' : '仅查看'}</span>
        <button
          type="button"
          className="pill"
          disabled={!length || !!warning}
          onClick={() => {
            if (frame >= length) setFrame(0)
            setPlaying(!playing)
          }}
        >
          {playing ? '暂停' : '播放'}
        </button>
        <time>
          {timecode(frame, cut.fps)} / {timecode(length, cut.fps)}
        </time>
        {error && <span role="alert">{error.message}</span>}
        <Said text={error?.detail} />
        <button type="button" className="pill" onClick={() => dialog.current?.close()}>
          返回协作
        </button>
      </header>
      <div className="peer-player">
        {warning ? (
          <p className="peer-not-ready" role="status">
            {warning}，请返回协作获取素材
          </p>
        ) : (
          <Monitor cut={played} frame={Math.max(0, Math.min(frame, length - 1))} playing={playing} onSeek={setFrame} onPause={pause} />
        )}
        {selected && (
          <Inspector cut={cut} selected={selected} onChange={update} onEdit={edit} readOnly={!editable} onClose={() => select(undefined)} />
        )}
      </div>
      <Timeline
        cut={cut}
        frame={frame}
        {...(selected ? { selected } : {})}
        onChange={update}
        onSelect={select}
        onEdit={edit}
        onSeek={seek}
        readOnly={!editable}
        audioUrl={audioUrl}
      />
    </dialog>
  )
}
