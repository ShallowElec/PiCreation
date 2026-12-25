import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode, type SyntheticEvent } from 'react'
import { nextTimelineId, type EditAction } from '@picreation/kernel/shared/editCut'
import type { Worded } from '@picreation/kernel/shared/reason'
import { lengthText } from '@picreation/kernel/shared/shotLength'
import type { Version } from '@picreation/kernel/shared/shots'
import {
  detached,
  CAPTION_HEIGHT,
  firstTransition,
  framesLeft,
  inPointAfter,
  laidOut,
  playedCut,
  shortBy,
  unplayed,
  type Caption,
  type Cut,
  type DrawnSound,
  type FilmClip,
  type FilmSource,
  type PlayedCaption,
  type SoundClip,
  type SourceWindow,
  tied,
  type Track,
} from '@picreation/kernel/shared/timeline'
import { markCaptionsForReview, selectedTimelineItem, soundName, splitCaption, tracksLocked } from './clipProperties'
import {
  applySoundCaptionImport,
  prepareSoundCaptionImport,
  prepareSoundCaptionTranscription,
  type PreparedSoundCaptionImport,
} from './soundSubtitleImport'
import { wordsOf } from '../../shared/failure'
import { SidePanel } from '../chrome/SidePanel'
import { Said } from '../said'
import { CaptionFigures } from './ImportCaptions'
import './inspector.css'

export interface InspectorProps {
  cut: Cut
  selected: string
  onChange(cut: Cut): void
  onEdit(action: EditAction): void
  readOnly: boolean
  onShot?(id: string): void
  onClose(): void
  /** What the selected clip's shot has made, in the order 分镜 numbers its versions. */
  versions?: readonly Pick<Version, 'source' | 'inUse'>[]
  /** Project-owned audio choices. The current source remains selectable if it was later removed from the library. */
  soundSources?: readonly FilmSource[]
  onDetachAudio?(clip: FilmClip): Promise<void>
  /** The clips' own sounds of which nothing is heard. */
  silent?: readonly string[]
  onTranscribe?(sound: DrawnSound, language: 'auto' | 'zh' | 'en', signal: AbortSignal): Promise<string>
}

const clipTracks: Track[] = ['picture']
const captionTracks: Track[] = ['captions']
const soundTracks = (sound: DrawnSound): Track[] => [sound.track]
const soundTrackName: Record<SoundClip['track'], string> = { dialogue: '对白', ambience: '环境', effects: '音效', music: '配乐' }
const seconds = (frame: number, fps: number) => `${(frame / fps).toFixed(2)} 秒`
const range = (start: number, frames: number, fps: number) => `${seconds(start, fps)}–${seconds(start + frames, fps)}`
/** How many frames of the cut `frames` of a file last: at least one, so that no arrow of a field is without effect. */
const lasting = (frames: number, speed: number) => Math.sign(frames) * Math.ceil(Math.abs(frames) / speed - 1e-6)
/** How long `item` is when it begins at the frame `start` of its file, as near to it as whole frames of the cut come. */
const lengthFrom = (item: SourceWindow & { speed: number }, start: number, fps: number) => {
  const first = Math.ceil((item.inFrame + 1) / item.speed - 1e-6) - 1
  const longest = Math.min(item.frames + first, framesLeft({ ...item, inFrame: 0 }, fps))
  return Math.min(item.frames - lasting(start - item.inFrame, item.speed), longest)
}
/** The same when it ends at the frame `end` of its file. */
const lengthTo = (item: SourceWindow & { speed: number }, end: number, fps: number) => {
  const frames = item.frames + lasting(end - inPointAfter(item, item.frames), item.speed)
  const inFile = end - item.inFrame <= framesLeft({ ...item, speed: 1 }, fps)
  return inFile ? Math.min(frames, framesLeft(item, fps)) : frames
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="film-inspector-field">
      <span>
        {label}
        {hint && <small>{hint}</small>}
      </span>
      {children}
    </label>
  )
}

/**
 * A number. What is typed counts on Enter or on leaving the field, so that 96 over 120 is one edit and not also one to 9;
 * a step of the arrows counts at once. Escape puts the value back. With `why` it is greyed and says that, which `disabled`
 * would keep from the pointer and the keyboard.
 */
function NumberField({
  label,
  value,
  min,
  max,
  step = 1,
  disabled,
  why,
  unit,
  onValue,
}: {
  label: string
  value: number
  min?: number
  max?: number
  step?: number
  disabled: boolean
  why?: string | undefined
  unit?: string
  onValue(value: number): void
}) {
  const [typed, setTyped] = useState<string>()
  const input = useRef<HTMLInputElement>(null)
  const latest = useRef<(text: string) => void>(undefined)
  latest.current = (text) => {
    setTyped(undefined)
    if (text.trim() && Number(text) !== value) onValue(Number(text))
  }
  // The browser's own `change` comes at just those times; React's `onChange` is its `input`, which comes with every digit.
  // A field that goes away, as when another clip is selected, is left as well: that is told here before it is taken from the
  // page, where Chromium would send a `change` too.
  useLayoutEffect(() => {
    const field = input.current!
    const send = () => latest.current?.(field.value)
    field.addEventListener('change', send)
    return () => {
      field.removeEventListener('change', send)
      send()
    }
  }, [])
  return (
    <Field label={label} hint={unit}>
      <input
        ref={input}
        type="number"
        aria-label={label}
        value={typed ?? value}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        readOnly={!!why}
        aria-disabled={why ? 'true' : undefined}
        aria-description={why}
        data-tip={why}
        onChange={(event) => setTyped(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || typed === undefined) return
          event.stopPropagation()
          setTyped(undefined)
        }}
      />
    </Field>
  )
}

const KIND = { clip: '画面', sound: '声音', caption: '字幕' } as const

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="film-inspector-section">
      <h3>{title}</h3>
      {children}
    </section>
  )
}

function ActionRow({ children }: { children: ReactNode }) {
  return <div className="film-inspector-actions">{children}</div>
}

/** What goes for every caption of `cut`. */
export function AllCaptions({
  cut,
  disabled,
  change,
  fail,
}: {
  cut: Cut
  disabled: boolean
  change(next: Cut): void
  fail(message: string): void
}) {
  return (
    <Section title="全部字幕">
      <div className="film-inspector-grid">
        <NumberField
          label="字幕大小"
          unit="%"
          value={cut.captionSize ?? 4.4}
          min={1}
          max={12}
          step={0.1}
          disabled={disabled}
          onValue={(captionSize) =>
            captionSize < 1 || captionSize > 12 ? fail('字幕大小范围为 1 到 12') : change({ ...cut, captionSize })
          }
        />
        <NumberField
          label="字幕高度"
          unit="%"
          value={cut.captionHeight ?? CAPTION_HEIGHT}
          min={0}
          max={90}
          disabled={disabled}
          onValue={(captionHeight) =>
            captionHeight < 0 || captionHeight > 90 ? fail('字幕高度范围为 0 到 90') : change({ ...cut, captionHeight })
          }
        />
      </div>
    </Section>
  )
}

export function Inspector({
  cut,
  selected,
  onChange,
  onEdit,
  readOnly,
  onShot,
  onClose,
  versions = [],
  soundSources = [],
  onDetachAudio,
  silent,
  onTranscribe,
}: InspectorProps) {
  const [error, setProblem] = useState<Worded | null>(null)
  const setError = (message: string) => setProblem(message ? { message } : null)
  const [captionCaret, setCaptionCaret] = useState<Record<string, number>>({})
  const [detaching, setDetaching] = useState(false)
  const [replacement, setReplacement] = useState<Record<string, string>>({})
  const [soundCaptionImport, setSoundCaptionImport] = useState<{ soundId: string; prepared: PreparedSoundCaptionImport } | null>(null)
  const [transcriptionLanguage, setTranscriptionLanguage] = useState<'auto' | 'zh' | 'en'>('auto')
  const [transcribingSound, setTranscribingSound] = useState<string>()
  const transcription = useRef<{ soundId: string; cutId: string; controller: AbortController } | undefined>(undefined)
  const selectedItem = useMemo(() => selectedTimelineItem(cut, selected), [cut, selected])
  const cutOff = useMemo(() => unplayed(cut), [cut])
  const locked = (...tracks: Track[]) => readOnly || tracksLocked(cut, tracks)
  const fail = (message: string) => setError(message)
  const cancelTranscription = () => {
    const active = transcription.current
    if (!active) return
    transcription.current = undefined
    active.controller.abort()
    setTranscribingSound((soundId) => (soundId === active.soundId ? undefined : soundId))
  }
  useEffect(
    () => () => {
      transcription.current?.controller.abort()
      transcription.current = undefined
    },
    [],
  )
  useEffect(() => {
    const active = transcription.current
    const sound = active && cut.sounds.find((item) => item.id === active.soundId)
    if (
      active &&
      (active.soundId !== selected ||
        active.cutId !== cut.id ||
        !sound ||
        readOnly ||
        cut.locked.includes(sound.track) ||
        cut.locked.includes('captions'))
    )
      cancelTranscription()
  }, [selected, cut.id, cut.sounds, cut.locked, readOnly])
  const applyEdit = (action: EditAction, tracks: readonly Track[]) => {
    if (locked(...tracks)) return fail(readOnly ? '仅查看，不能编辑' : '轨道已锁定')
    try {
      onEdit(action)
      setError('')
    } catch (reason) {
      setProblem(wordsOf(reason, '无法编辑片段，请重试'))
    }
  }
  const applyChange = (next: Cut, tracks: readonly Track[]) => {
    if (locked(...tracks)) return fail(readOnly ? '仅查看，不能编辑' : '轨道已锁定')
    try {
      onChange(next)
      setError('')
    } catch (reason) {
      setProblem(wordsOf(reason, '无法编辑片段，请重试'))
    }
  }
  const updateClip = (clip: FilmClip, patch: Partial<FilmClip>) =>
    applyChange({ ...cut, clips: cut.clips.map((item) => (item.id === clip.id ? { ...item, ...patch } : item)) }, clipTracks)
  const updateSound = (sound: DrawnSound, patch: Partial<SoundClip>, extraTracks: Track[] = []) =>
    applyChange({ ...cut, sounds: cut.sounds.map((item) => (item.id === sound.id ? { ...item, ...patch } : item)) }, [
      ...soundTracks(sound),
      ...extraTracks,
    ])
  const updateCaption = (caption: PlayedCaption, patch: Partial<Caption>) =>
    applyChange({ ...cut, captions: cut.captions.map((item) => (item.id === caption.id ? { ...item, ...patch } : item)) }, captionTracks)
  const writeCaption = (caption: PlayedCaption, text: string) =>
    applyEdit({ type: 'writeCaption', caption: caption.id, text }, captionTracks)
  const importSoundCaptions = async (sound: DrawnSound, event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0]
    event.currentTarget.value = ''
    if (!file) return
    if (locked(sound.track, 'captions')) return fail(readOnly ? '仅查看，不能导入' : '字幕轨已锁定')
    try {
      const prepared = prepareSoundCaptionImport(cut, sound, await file.text())
      setSoundCaptionImport({ soundId: sound.id, prepared })
      setError('')
    } catch (reason) {
      setSoundCaptionImport(null)
      setProblem(wordsOf(reason, '无法读取字幕文件，请重新选择'))
    }
  }
  const applySoundCaptions = (sound: DrawnSound) => {
    const prepared = soundCaptionImport?.soundId === sound.id ? soundCaptionImport.prepared : undefined
    if (!prepared) return
    try {
      applyChange(applySoundCaptionImport(cut, sound, prepared), [sound.track, 'captions'])
      setSoundCaptionImport(null)
    } catch (reason) {
      setSoundCaptionImport(null)
      setProblem(wordsOf(reason, '无法导入字幕，请重试'))
    }
  }
  const transcribeSound = async (sound: DrawnSound) => {
    if (!onTranscribe || locked(sound.track, 'captions')) return
    cancelTranscription()
    const controller = new AbortController()
    const active = { soundId: sound.id, cutId: cut.id, controller }
    transcription.current = active
    setTranscribingSound(sound.id)
    setSoundCaptionImport(null)
    setError('')
    try {
      const value = await onTranscribe(sound, transcriptionLanguage, controller.signal)
      if (controller.signal.aborted || transcription.current !== active) return
      setSoundCaptionImport({ soundId: sound.id, prepared: prepareSoundCaptionTranscription(cut, sound, value) })
    } catch (reason) {
      if (!controller.signal.aborted && transcription.current === active) {
        setSoundCaptionImport(null)
        setProblem(wordsOf(reason, '转写失败，请重试'))
      }
    } finally {
      if (transcription.current === active) {
        transcription.current = undefined
        setTranscribingSound(undefined)
      }
    }
  }
  const renderClip = (clip: FilmClip) => {
    const unavailable = locked(...clipTracks)
    const rangeless = unavailable || clip.source?.kind !== 'video'
    const sourceOut = inPointAfter(clip, clip.frames)
    const version = versions.findIndex(({ source }) => source.asset === clip.source?.asset)
    const inUse = versions.findIndex(({ inUse }) => inUse)
    const short = shortBy(clip, cut.fps)
    const lost = cutOff.get(clip.id) ?? 0
    const before = cut.clips
      .slice(
        0,
        cut.clips.findIndex(({ id }) => id === clip.id),
      )
      .findLast((one) => !one.excluded)
    const transition = clip.transitionFrames ? clip.transition : 'cut'
    const setSourceIn = (value: number) => {
      if (!Number.isInteger(value) || value < 0) return fail('源入点必须是非负帧')
      applyEdit({ type: 'trimStart', clip: clip.id, frames: lengthFrom(clip, value, cut.fps) }, clipTracks)
    }
    const setSourceEnd = (value: number) => {
      if (!Number.isInteger(value) || value <= clip.inFrame) return fail('源出点必须晚于源入点')
      applyEdit({ type: 'rippleTrim', clip: clip.id, frames: lengthTo(clip, value, cut.fps) }, clipTracks)
    }
    return (
      <>
        <Section title="画面">
          <p className="film-inspector-name">{clip.name}</p>
          {clip.shotId && onShot && (
            <button type="button" className="film-inspector-link" onClick={() => onShot(clip.shotId!)}>
              回到分镜
            </button>
          )}
          {clip.excluded && <p className="film-inspector-note">已从成片排除</p>}
        </Section>
        <Section title={`素材 · 帧 · ${cut.fps} fps`}>
          <NumberField label="源入" unit="帧" value={clip.inFrame} min={0} disabled={rangeless} onValue={setSourceIn} />
          <NumberField label="源出" unit="帧" value={sourceOut} min={clip.inFrame + 1} disabled={rangeless} onValue={setSourceEnd} />
          <NumberField
            label="时长"
            unit="帧"
            value={clip.frames}
            min={1}
            disabled={unavailable || Boolean(clip.excluded)}
            onValue={(frames) => applyEdit({ type: 'rippleTrim', clip: clip.id, frames }, clipTracks)}
          />
          <NumberField
            label="速度"
            value={clip.speed}
            min={0.1}
            max={8}
            step={0.1}
            disabled={rangeless}
            onValue={(speed) => applyEdit({ type: 'setSpeed', clip: clip.id, speed }, clipTracks)}
          />
          {short > 0 && (
            <>
              <p className="film-inspector-warning" role="status">
                素材短 {lengthText(short / cut.fps)}，停在最后一帧
              </p>
              <ActionRow>
                <button type="button" disabled={unavailable} onClick={() => applyEdit({ type: 'cutToSource', clip: clip.id }, clipTracks)}>
                  缩短到素材长度
                </button>
              </ActionRow>
            </>
          )}
          {lost > 0 && (
            <>
              <p className="film-inspector-warning" role="status">
                结尾 {lengthText(lost / cut.fps)} 没有播放
              </p>
              <ActionRow>
                <button
                  type="button"
                  disabled={unavailable}
                  onClick={() => applyEdit({ type: 'rippleTrim', clip: clip.id, frames: clip.frames + lost }, clipTracks)}
                >
                  延长到素材长度
                </button>
              </ActionRow>
            </>
          )}
        </Section>
        <Section title="画面调整">
          <Field label="适配">
            <select
              aria-label="适配"
              value={clip.fit}
              disabled={unavailable}
              onChange={(event) => updateClip(clip, { fit: event.currentTarget.value as FilmClip['fit'] })}
            >
              <option value="contain">适配</option>
              <option value="cover">裁切</option>
            </select>
          </Field>
          {clip.fit === 'cover' && (
            <>
              <Field label="缩放" hint={`${Math.round((clip.zoom ?? 1) * 100)}%`}>
                <input
                  aria-label="缩放"
                  type="range"
                  min={100}
                  max={400}
                  value={Math.round((clip.zoom ?? 1) * 100)}
                  disabled={unavailable}
                  onChange={(e) => updateClip(clip, { zoom: Number(e.currentTarget.value) / 100 })}
                />
              </Field>
              <div className="film-inspector-grid">
                <NumberField
                  label="横移"
                  value={clip.panX ?? 0}
                  min={-1}
                  max={1}
                  step={0.05}
                  disabled={unavailable}
                  onValue={(panX) => (panX < -1 || panX > 1 ? fail('横移范围为 -1 到 1') : updateClip(clip, { panX }))}
                />
                <NumberField
                  label="纵移"
                  value={clip.panY ?? 0}
                  min={-1}
                  max={1}
                  step={0.05}
                  disabled={unavailable}
                  onValue={(panY) => (panY < -1 || panY > 1 ? fail('纵移范围为 -1 到 1') : updateClip(clip, { panY }))}
                />
              </div>
            </>
          )}
          <div className="film-inspector-grid">
            <NumberField
              label="音量"
              value={clip.volume}
              min={0}
              max={4}
              step={0.05}
              disabled={unavailable}
              why={
                !detached(cut).has(clip.id)
                  ? undefined
                  : detached({ sounds: [...laidOut(cut).sounds.values()].map(({ item }) => item) }).has(clip.id)
                    ? '声音在自己的轨道上，在那里调音量'
                    : '原声已被剪掉，点「分离音频」恢复'
              }
              onValue={(volume) => (volume < 0 || volume > 4 ? fail('音量范围为 0 到 4') : updateClip(clip, { volume }))}
            />
            <NumberField
              label="转场帧"
              unit="帧"
              value={transition === 'cut' ? 0 : clip.transitionFrames}
              min={0}
              disabled={unavailable || transition === 'cut'}
              onValue={(transitionFrames) =>
                Number.isInteger(transitionFrames) && transitionFrames >= 0
                  ? updateClip(clip, { transitionFrames, ...(!transitionFrames && { transition: 'cut' }) })
                  : fail('转场帧必须是非负整数')
              }
            />
          </div>
          <Field label="转场">
            <select
              aria-label="转场"
              value={transition}
              disabled={unavailable}
              onChange={(event) => {
                const next = event.currentTarget.value as FilmClip['transition']
                const keeps = transition !== 'cut' && next !== 'cut'
                updateClip(clip, { transition: next, ...(!keeps && { transitionFrames: firstTransition(next, clip, cut.fps, before) }) })
              }}
            >
              <option value="cut">切</option>
              <option value="fade" disabled={transition !== 'fade' && !firstTransition('fade', clip, cut.fps, before)}>
                淡入淡出
              </option>
              {/* The first picture has none before it to dissolve from. */}
              <option value="dissolve" disabled={!before}>
                叠化
              </option>
            </select>
          </Field>
        </Section>
        {versions.length > 0 && (
          <Section title="版本">
            <Field label={clip.follows ? '跟随镜头' : '锁定版本'}>
              <select
                aria-label="版本"
                value={clip.follows ? 'follow' : version}
                disabled={unavailable}
                onChange={(event) => {
                  const follows = event.currentTarget.value === 'follow'
                  const source = versions[follows ? inUse : Number(event.currentTarget.value)]?.source
                  if (follows) applyEdit({ type: 'followShot', clip: clip.id, ...(source && { source }) }, clipTracks)
                  else if (source) applyEdit({ type: 'replaceTake', clip: clip.id, source }, clipTracks)
                }}
              >
                <option value="follow">{inUse < 0 ? '跟随镜头' : `使用中：版本 ${inUse + 1}`}</option>
                {!clip.follows && version < 0 && <option value={-1}>当前：{clip.source?.name ?? '无素材'}</option>}
                {versions.map(({ source }, i) => (
                  <option value={i} key={source.nodeId + source.asset}>
                    版本 {i + 1}
                  </option>
                ))}
              </select>
            </Field>
          </Section>
        )}
        <Section title="编辑">
          <ActionRow>
            {clip.source?.kind === 'video' && onDetachAudio && (
              <button
                type="button"
                disabled={unavailable || detaching}
                onClick={() => {
                  setDetaching(true)
                  void onDetachAudio(clip).then(
                    () => setDetaching(false),
                    (error: unknown) => {
                      setDetaching(false)
                      setProblem(wordsOf(error, '分离音频失败，请重试'))
                    },
                  )
                }}
              >
                {detaching ? '分离中' : '分离音频'}
              </button>
            )}
            <button
              type="button"
              disabled={unavailable || Boolean(clip.excluded)}
              onClick={() => applyEdit({ type: 'roll', left: clip.id, frames: -1 }, clipTracks)}
            >
              滚动 −1
            </button>
            <button
              type="button"
              disabled={unavailable || Boolean(clip.excluded)}
              onClick={() => applyEdit({ type: 'roll', left: clip.id, frames: 1 }, clipTracks)}
            >
              滚动 +1
            </button>
            <button
              type="button"
              disabled={unavailable || Boolean(clip.excluded)}
              onClick={() => applyEdit({ type: 'slip', clip: clip.id, frames: -1 }, clipTracks)}
            >
              滑移 −1
            </button>
            <button
              type="button"
              disabled={unavailable || Boolean(clip.excluded)}
              onClick={() => applyEdit({ type: 'slip', clip: clip.id, frames: 1 }, clipTracks)}
            >
              滑移 +1
            </button>
            <button
              type="button"
              disabled={unavailable || Boolean(clip.excluded)}
              onClick={() => applyEdit({ type: 'slide', clip: clip.id, frames: -1 }, clipTracks)}
            >
              滑动 −1
            </button>
            <button
              type="button"
              disabled={unavailable || Boolean(clip.excluded)}
              onClick={() => applyEdit({ type: 'slide', clip: clip.id, frames: 1 }, clipTracks)}
            >
              滑动 +1
            </button>
          </ActionRow>
          <ActionRow>
            <button
              type="button"
              disabled={unavailable}
              onClick={() => applyEdit({ type: 'exclude', clip: clip.id, excluded: !clip.excluded }, clipTracks)}
            >
              {clip.excluded ? '恢复成片' : '排除成片'}
            </button>
            <button
              type="button"
              className="film-inspector-danger"
              disabled={unavailable || Boolean(clip.excluded)}
              onClick={() => applyEdit({ type: 'rippleDelete', clip: clip.id }, clipTracks)}
            >
              删除
            </button>
          </ActionRow>
        </Section>
      </>
    )
  }

  const renderSound = (sound: DrawnSound) => {
    const linkedTo = tied(cut.sounds.find((item) => item.id === sound.id)!.start)?.[0] ?? ''
    const captionLinks = cut.captions.filter((caption) => caption.soundId === sound.id)
    const unavailable = locked(...soundTracks(sound))
    const transcriptTracks = [...soundTracks(sound), ...(captionLinks.length ? captionTracks : [])]
    const audioSources = [sound.source, ...soundSources].filter(
      (source, index, sources): source is FilmSource =>
        source !== undefined &&
        (source.asset === sound.source?.asset || (source.kind === 'audio' && source.duration !== undefined)) &&
        sources.findIndex((item) => item?.asset === source.asset) === index,
    )
    const requested = replacement[sound.id]
    const replacementSource = audioSources.find((source) => source.asset === requested) ?? sound.source
    const replacing = replacementSource !== undefined && replacementSource.asset !== sound.source?.asset
    const replacementUnavailable = locked(...transcriptTracks)
    const captionImportUnavailable = locked(sound.track, 'captions')
    const preparedImport = soundCaptionImport?.soundId === sound.id ? soundCaptionImport.prepared : undefined
    const setTranscript = (transcript: string) => {
      if (transcript === (sound.transcript ?? '')) return
      if (locked(...transcriptTracks)) return fail(readOnly ? '仅查看，不能编辑' : '关联轨道已锁定')
      applyChange(
        markCaptionsForReview(
          { ...cut, sounds: cut.sounds.map((item) => (item.id === sound.id ? { ...item, transcript } : item)) },
          sound.id,
        ),
        transcriptTracks,
      )
    }
    const setTrack = (track: SoundClip['track']) => {
      if (track === sound.track) return
      updateSound(sound, { track }, [track])
    }
    const duplicate = () => {
      const { source, ...copy } = sound
      if (!source) return fail('声音缺少素材')
      const track = playedCut(cut)
        .sounds.filter((s) => s.track === sound.track)
        .sort((a, b) => a.start - b.start)
      let start = sound.start + sound.frames
      for (const item of track) {
        if (item.start >= start + sound.frames) break
        start = Math.max(start, item.start + item.frames)
      }
      applyEdit({ type: 'addSound', sound: { ...copy, source, id: nextTimelineId(cut, 'audio'), start } }, soundTracks(sound))
    }
    const createCaption = () => {
      if (!sound.transcript?.trim()) return fail('先填写转写')
      applyEdit(
        {
          type: 'addCaption',
          caption: {
            id: nextTimelineId(cut, `caption-${sound.id}`),
            start: sound.start,
            frames: sound.frames,
            text: sound.transcript,
            soundId: sound.id,
            review: true,
          },
        },
        captionTracks,
      )
    }
    return (
      <>
        <Section title="声音">
          <p className="film-inspector-name">{soundName(sound)}</p>
          <p className="film-inspector-note">{soundTrackName[sound.track]}</p>
          <p className="film-inspector-timing">时间线 {range(sound.start, sound.frames, cut.fps)}</p>
          {silent?.includes(sound.id) && (
            <p className="film-inspector-warning" role="status">
              声音待复核：画面没有原声
            </p>
          )}
          <ActionRow>
            <button
              type="button"
              aria-label="复制片段"
              disabled={unavailable}
              onClick={duplicate}
              data-tip="在同轨空位复制音频，不关联画面和字幕"
            >
              复制片段
            </button>
          </ActionRow>
        </Section>
        <Section title="配音素材">
          <Field label="素材">
            <select
              aria-label="配音素材"
              value={replacementSource?.asset ?? ''}
              disabled={replacementUnavailable}
              onChange={(event) => {
                const { value } = event.currentTarget
                setReplacement((current) => ({ ...current, [sound.id]: value }))
              }}
            >
              {!sound.source && <option value="">无素材</option>}
              {audioSources.map((source) => (
                <option value={source.asset} key={source.asset}>
                  {source.name}
                  {source.duration === undefined ? '' : ` · ${source.duration.toFixed(2)} 秒`}
                </option>
              ))}
            </select>
          </Field>
          {replacing && (
            <>
              {captionLinks.length > 0 && <p className="film-inspector-warning">更换后关联字幕需要复核</p>}
              <ActionRow>
                <button
                  type="button"
                  disabled={replacementUnavailable}
                  onClick={() => applyEdit({ type: 'replaceSound', sound: sound.id, source: replacementSource }, transcriptTracks)}
                >
                  确认更换
                </button>
              </ActionRow>
            </>
          )}
        </Section>
        <Section title={`素材 · 帧 · ${cut.fps} fps`}>
          <NumberField
            label="时间线入"
            unit="帧"
            value={sound.start}
            min={0}
            disabled={unavailable}
            onValue={(start) => applyEdit({ type: 'moveSound', sound: sound.id, start }, soundTracks(sound))}
          />
          <NumberField
            label="源入"
            unit="帧"
            value={sound.inFrame}
            min={0}
            disabled={unavailable}
            onValue={(inFrame) => applyEdit({ type: 'moveSound', sound: sound.id, start: sound.start, inFrame }, soundTracks(sound))}
          />
          <NumberField
            label="源出"
            unit="帧"
            value={inPointAfter(sound, sound.frames)}
            min={sound.inFrame + 1}
            disabled={unavailable}
            onValue={(end) => applyEdit({ type: 'trimSound', sound: sound.id, frames: lengthTo(sound, end, cut.fps) }, soundTracks(sound))}
          />
          <NumberField
            label="时长"
            unit="帧"
            value={sound.frames}
            min={1}
            disabled={unavailable}
            onValue={(frames) => applyEdit({ type: 'trimSound', sound: sound.id, frames }, soundTracks(sound))}
          />
        </Section>
        <Section title="混音">
          <div className="film-inspector-grid">
            <NumberField
              label="淡入"
              unit="帧"
              value={sound.fadeIn}
              min={0}
              max={sound.frames}
              disabled={unavailable}
              onValue={(fadeIn) => (fadeIn >= 0 && fadeIn <= sound.frames ? updateSound(sound, { fadeIn }) : fail('淡入不能超过片段时长'))}
            />
            <NumberField
              label="淡出"
              unit="帧"
              value={sound.fadeOut}
              min={0}
              max={sound.frames}
              disabled={unavailable}
              onValue={(fadeOut) =>
                fadeOut >= 0 && fadeOut <= sound.frames ? updateSound(sound, { fadeOut }) : fail('淡出不能超过片段时长')
              }
            />
          </div>
          <NumberField
            label="音量"
            value={sound.volume}
            min={0}
            max={4}
            step={0.05}
            disabled={unavailable}
            onValue={(volume) => (volume >= 0 && volume <= 4 ? updateSound(sound, { volume }) : fail('音量范围为 0 到 4'))}
          />
          <Field label="轨道">
            <select
              aria-label="轨道"
              value={sound.track}
              disabled={unavailable}
              onChange={(event) => setTrack(event.currentTarget.value as SoundClip['track'])}
            >
              <option value="dialogue">对白</option>
              <option value="ambience" disabled={cut.locked.includes('ambience')}>
                环境
              </option>
              <option value="effects" disabled={cut.locked.includes('effects')}>
                音效
              </option>
              <option value="music" disabled={cut.locked.includes('music')}>
                配乐
              </option>
            </select>
          </Field>
          <Field label="关联画面">
            <select
              aria-label="关联画面"
              value={linkedTo}
              disabled={unavailable}
              onChange={(event) => {
                const clip = event.currentTarget.value
                applyEdit(
                  clip ? { type: 'linkSound', sound: sound.id, clip } : { type: 'unlinkSound', sound: sound.id },
                  soundTracks(sound),
                )
              }}
            >
              <option value="">不关联</option>
              {cut.clips
                .filter((clip) => !clip.excluded || clip.id === linkedTo)
                .map((clip) => (
                  <option value={clip.id} key={clip.id}>
                    {clip.name}
                  </option>
                ))}
            </select>
          </Field>
        </Section>
        <Section title="转写与字幕">
          <textarea
            aria-label="转写"
            value={sound.transcript ?? ''}
            placeholder="输入或粘贴转写"
            readOnly={unavailable}
            onChange={(event) => setTranscript(event.currentTarget.value)}
          />
          {playedCut(cut).captions.some((caption) => caption.soundId === sound.id && caption.review) && (
            <p className="film-inspector-warning" role="status">
              字幕待复核
            </p>
          )}
          <ActionRow>
            <button type="button" disabled={unavailable || !sound.transcript?.trim() || locked(...captionTracks)} onClick={createCaption}>
              创建字幕
            </button>
            {onTranscribe && !captionImportUnavailable && (
              <>
                <label className="film-inspector-transcribe-language">
                  语言
                  <select
                    aria-label="转写语言"
                    value={transcriptionLanguage}
                    disabled={transcribingSound === sound.id}
                    onChange={(event) => setTranscriptionLanguage(event.currentTarget.value as 'auto' | 'zh' | 'en')}
                  >
                    <option value="auto">自动</option>
                    <option value="zh">中文</option>
                    <option value="en">英文</option>
                  </select>
                </label>
                <button
                  type="button"
                  disabled={transcribingSound !== undefined && transcribingSound !== sound.id}
                  onClick={() => (transcribingSound === sound.id ? cancelTranscription() : void transcribeSound(sound))}
                >
                  {transcribingSound === sound.id ? '取消转写' : '本机转写'}
                </button>
              </>
            )}
            <label className="film-inspector-import">
              导入字幕
              <input
                type="file"
                aria-label="字幕文件"
                accept=".srt,.vtt,text/plain,text/vtt"
                disabled={captionImportUnavailable}
                onChange={(event) => void importSoundCaptions(sound, event)}
              />
            </label>
            <button
              type="button"
              className="film-inspector-danger"
              disabled={locked(...transcriptTracks)}
              onClick={() => applyEdit({ type: 'deleteSound', sound: sound.id }, transcriptTracks)}
            >
              删除声音
            </button>
          </ActionRow>
          {preparedImport && (
            <div className="film-inspector-import-result" role="status">
              <CaptionFigures prepared={{ ...preparedImport, skipped: 0 }} />
              {preparedImport.outside > 0 && <p className="film-inspector-warning">超范围 {preparedImport.outside} 条，未导入</p>}
              {preparedImport.skipped > 0 && <p className="film-inspector-warning">无效 {preparedImport.skipped} 条，未导入</p>}
              {preparedImport.duplicates > 0 && <p className="film-inspector-note">重复 {preparedImport.duplicates} 条，未导入</p>}
              <div className="film-inspector-cues">
                {preparedImport.captions.map((cue, index) => (
                  <label key={cue.id}>
                    <span>{range(cue.start, cue.frames, cut.fps)}</span>
                    <textarea
                      rows={1}
                      aria-label={`字幕预览 ${index + 1}`}
                      value={cue.text}
                      disabled={captionImportUnavailable}
                      onChange={(event) => {
                        const text = event.currentTarget.value
                        const captions = preparedImport.captions.map((c) => (c.id === cue.id ? { ...c, text } : c))
                        setSoundCaptionImport({ soundId: sound.id, prepared: { ...preparedImport, captions } })
                      }}
                    />
                  </label>
                ))}
              </div>
              <ActionRow>
                <button
                  type="button"
                  disabled={
                    captionImportUnavailable || !preparedImport.captions.length || preparedImport.captions.some((c) => !c.text.trim())
                  }
                  onClick={() => applySoundCaptions(sound)}
                >
                  导入 {preparedImport.captions.length} 条
                </button>
                <button type="button" onClick={() => setSoundCaptionImport(null)}>
                  取消
                </button>
              </ActionRow>
            </div>
          )}
        </Section>
      </>
    )
  }

  const renderCaption = (caption: PlayedCaption) => {
    const unavailable = locked(...captionTracks)
    const split = () => {
      const next = splitCaption(cut, caption.id, captionCaret[caption.id] ?? -1)
      if (!next) return fail('请在可拆分的字幕文字中放置光标')
      applyChange(next, captionTracks)
    }
    const keepCaret = (event: SyntheticEvent<HTMLTextAreaElement>) => {
      const { selectionStart } = event.currentTarget
      setCaptionCaret((current) => ({ ...current, [caption.id]: selectionStart }))
    }
    return (
      <>
        <Section title="字幕">
          <p className="film-inspector-name">{caption.soundId ? '关联对白' : '独立字幕'}</p>
          <p className="film-inspector-timing">时间线 {range(caption.start, caption.frames, cut.fps)}</p>
        </Section>
        <Section title={`时间 · 帧 · ${cut.fps} fps`}>
          <NumberField
            label="开始"
            unit="帧"
            value={caption.start}
            min={0}
            disabled={unavailable}
            onValue={(start) => applyEdit({ type: 'moveCaption', caption: caption.id, start }, captionTracks)}
          />
          <NumberField
            label="时长"
            unit="帧"
            value={caption.frames}
            min={1}
            disabled={unavailable}
            onValue={(frames) => applyEdit({ type: 'trimCaption', caption: caption.id, frames }, captionTracks)}
          />
        </Section>
        <Section title="文字">
          <textarea
            aria-label="字幕文字"
            value={caption.text}
            readOnly={unavailable}
            onChange={(event) => writeCaption(caption, event.currentTarget.value)}
            onSelect={keepCaret}
            onMouseUp={keepCaret}
          />
          <ActionRow>
            <button type="button" disabled={unavailable} onClick={split}>
              拆分字幕
            </button>
            <label className="film-inspector-check">
              <input
                type="checkbox"
                checked={Boolean(caption.review)}
                disabled={unavailable}
                onChange={(event) =>
                  event.currentTarget.checked ? updateCaption(caption, { review: true }) : writeCaption(caption, caption.text)
                }
              />
              待复核
            </label>
            <button
              type="button"
              className="film-inspector-danger"
              disabled={unavailable}
              onClick={() => applyChange({ ...cut, captions: cut.captions.filter((item) => item.id !== caption.id) }, captionTracks)}
            >
              删除
            </button>
          </ActionRow>
        </Section>
        <AllCaptions cut={cut} disabled={unavailable} change={(next) => applyChange(next, captionTracks)} fail={fail} />
      </>
    )
  }

  return (
    <SidePanel label="检视器" name={selectedItem ? KIND[selectedItem.kind] : '检视器'} close={onClose}>
      <div className="film-inspector" key={selected}>
        {selectedItem?.kind === 'clip' && renderClip(selectedItem.item)}
        {selectedItem?.kind === 'sound' && renderSound(selectedItem.item)}
        {selectedItem?.kind === 'caption' && renderCaption(selectedItem.item)}
        {!selectedItem && <p className="film-inspector-note">未找到片段</p>}
        {error && (
          <div className="film-inspector-error" role="alert">
            {error.message}
            <Said text={error.detail} />
          </div>
        )}
      </div>
    </SidePanel>
  )
}
