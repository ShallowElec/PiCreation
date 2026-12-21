import { assetUrl } from '@picreation/kernel/shared/api'
import type { PeerItem } from '@picreation/kernel/shared/calls/collaboration'
import { editCut, type EditAction } from '@picreation/kernel/shared/editCut'
import { cutSchema, pictureLength, type Cut, type FilmSource } from '@picreation/kernel/shared/timeline'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { timecode } from '../film/assemble'
import { Inspector } from '../film/Inspector'
import { Monitor } from '../film/Monitor'
import { Timeline } from '../film/Timeline'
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
  const cut = useMemo(() => {
    try {
      return cutSchema.safeParse(JSON.parse(value)).data
    } catch {
      return undefined
    }
  }, [value])
  const [open, setOpen] = useState(false)
  if (!cut) return <p role="alert">无法读取剪辑</p>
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
      {open && <SharedTimeline cut={cut} editable={editable} onChange={onChange} onClose={() => setOpen(false)} />}
    </>
  )
}

function SharedTimeline({ cut, editable, onClose, onChange }: Pick<Props, 'editable' | 'onChange'> & { cut: Cut; onClose(): void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [frame, setFrame] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [selected, select] = useState<string>()
  const [error, setError] = useState('')
  const length = pictureLength(cut)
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
      setError(e instanceof Error ? e.message : '无法修改剪辑')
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
          disabled={!length}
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
        {error && <span role="alert">{error}</span>}
        <button type="button" className="pill" onClick={() => dialog.current?.close()}>
          返回协作
        </button>
      </header>
      <div className="peer-player">
        <Monitor cut={cut} frame={Math.max(0, Math.min(frame, length - 1))} playing={playing} onSeek={setFrame} onPause={pause} />
        {selected && (
          <Inspector
            cut={cut}
            selected={selected}
            onChange={update}
            onEdit={edit}
            readOnly={!editable}
            onClose={() => select(undefined)}
            takes={[]}
          />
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
