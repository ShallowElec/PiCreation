import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode, type SyntheticEvent } from 'react'
import { changedLock, lockText, type EditAction } from '@picreation/kernel/shared/editCut'
import { styleCut, type StyleOp } from '@picreation/kernel/shared/editEffects'
import { neutralGrade, type Grade, type Master } from '@picreation/kernel/shared/finish'
import { moveItems } from '@picreation/kernel/shared/montage'
import type { Worded } from '@picreation/kernel/shared/reason'
import { lengthText } from '@picreation/kernel/shared/shotLength'
import type { Version } from '@picreation/kernel/shared/shots'
import {
  detached,
  firstTransition,
  laidOut,
  playedCut,
  shortBy,
  sourceEnd,
  unplayed,
  type Caption,
  type Cut,
  type DrawnSound,
  type FilmClip,
  type FilmSource,
  type Overlay,
  type PlayedCaption,
  type PlayedClip,
  type SoundClip,
  tied,
  type Track,
} from '@picreation/kernel/shared/timeline'
import {
  beforeClip,
  duplicateSound,
  fadeProblem,
  lengthFrom,
  lengthTo,
  patched,
  reviewCaption,
  selectedTimelineItem,
  soundName,
  splitCaption,
  tracksLocked,
  transcriptCaption,
  transitionTo,
  withClipProperties,
  withoutCaption,
  withSoundProperties,
} from '@picreation/kernel/shared/clipProperties'
import {
  applySoundCaptionImport,
  prepareSoundCaptionImport,
  prepareSoundCaptionTranscription,
  type PreparedSoundCaptionImport,
} from '@picreation/kernel/shared/soundSubtitleImport'
import { wordsOf } from '../../shared/failure'
import { SidePanel } from '../chrome/SidePanel'
import { Said } from '../said'
import { EffectFields } from './EffectFields'
import { CaptionFigures } from './ImportCaptions'
import { Field, LaneField, NumberField } from './InspectorFields'
import { MotionFields } from './MotionFields'
import { RetimeFields } from './RetimeFields'
import { TextFields } from './TextFields'
import './inspector.css'

export interface InspectorProps {
  cut: Cut
  selected: string
  /** Bring a followed caption's words into the visible part of a short inspector, without taking the keyboard. */
  showWords?: boolean
  selectedIds?: readonly string[]
  range?: { start: number; end: number }
  frame?: number
  onSeek?(frame: number): void
  onTrackMask?(id: string, index: number): void
  onMatchCut?(id: string): void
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

const KIND = { clip: '画面', overlay: '叠加画面', sound: '声音', caption: '字幕', title: '标题' } as const

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="film-inspector-section">
      <h3>{title}</h3>
      {children}
    </section>
  )
}

function Source({ kind, name, children }: { kind: keyof typeof KIND; name: string; children?: ReactNode }) {
  return (
    <>
      <h3 className="film-inspector-name">{name}</h3>
      <div className="film-inspector-source">
        {KIND[kind]}
        {children}
      </div>
    </>
  )
}

function ActionRow({ children }: { children: ReactNode }) {
  return <div className="film-inspector-actions">{children}</div>
}

function GradeFields({
  grade,
  disabled,
  change,
  fail,
}: {
  grade: Grade | undefined
  disabled: boolean
  change(grade?: Grade): void
  fail(message: string): void
}) {
  const values = grade ?? neutralGrade
  const field = (key: keyof Grade, label: string, min: number, max: number) => {
    const ev = key === 'exposure'
    const factor = ev ? 1 : 100
    return (
      <NumberField
        label={label}
        unit={ev ? 'EV' : '%'}
        value={Number((values[key] * factor).toFixed(2))}
        min={min}
        max={max}
        step={ev ? 0.05 : 1}
        disabled={disabled}
        onValue={(value) =>
          value >= min && value <= max ? change({ ...values, [key]: value / factor }) : fail(`${label}范围为 ${min} 到 ${max}`)
        }
      />
    )
  }
  return (
    <Section title="调色">
      <div className="film-inspector-grid film-text-grid">
        {field('exposure', '曝光', -2, 2)}
        {field('contrast', '对比度', 0, 200)}
        {field('temperature', '冷暖', -100, 100)}
        {field('saturation', '饱和度', 0, 200)}
      </div>
      <ActionRow>
        <button type="button" disabled={disabled || !grade} onClick={() => change()}>
          重置调色
        </button>
      </ActionRow>
    </Section>
  )
}

function MasterFields({
  master,
  disabled,
  change,
  fail,
}: {
  master: Master | undefined
  disabled: boolean
  change(master?: Master): void
  fail(message: string): void
}) {
  const values = master ?? { gain: 1, enhance: false, denoise: false }
  const toggle = (key: 'denoise' | 'enhance', label: string) => (
    <button type="button" disabled={disabled} aria-pressed={values[key]} onClick={() => change({ ...values, [key]: !values[key] })}>
      {label}
    </button>
  )
  return (
    <Section title="智能混音">
      <NumberField
        label="增益"
        unit="倍"
        value={Number(values.gain.toFixed(3))}
        min={0}
        max={8}
        step={0.05}
        disabled={disabled}
        onValue={(gain) => (gain >= 0 && gain <= 8 ? change({ ...values, gain }) : fail('增益范围为 0 到 8'))}
      />
      <ActionRow>
        {toggle('denoise', '降噪')}
        {toggle('enhance', '人声增强')}
        {master?.duck?.length ? (
          <button type="button" disabled={disabled} onClick={() => change(patched(master, { duck: undefined }))}>
            关闭对白避让
          </button>
        ) : null}
        <button type="button" disabled={disabled || !master} onClick={() => change()} data-tip="保留音量和手动关键帧">
          关闭智能混音
        </button>
      </ActionRow>
    </Section>
  )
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
      <TextFields cut={cut} disabled={disabled} change={change} fail={fail} />
    </Section>
  )
}

export function Inspector({
  cut,
  selected,
  showWords,
  selectedIds,
  range: selectionRange,
  frame,
  onSeek,
  onTrackMask,
  onMatchCut,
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
  const words = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    if (showWords) words.current?.scrollIntoView({ block: 'center' })
  }, [showWords, selected])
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
      const blocked = changedLock(cut, next)
      if (blocked) return fail(lockText(blocked))
      onChange(next)
      setError('')
    } catch (reason) {
      setProblem(wordsOf(reason, '无法编辑片段，请重试'))
    }
  }
  const style = (op: StyleOp) => {
    if (readOnly) return
    try {
      onChange(styleCut(cut, op))
      setError('')
    } catch (reason) {
      setProblem(wordsOf(reason, '无法应用效果，请检查片段和参数'))
    }
  }
  const updateClip = (clip: FilmClip, patch: Partial<FilmClip> & { lane?: number }) =>
    applyChange(withClipProperties(cut, clip.id, patch), clipTracks)
  const moveOverlay = (clip: Overlay, start: number) => {
    if (!Number.isInteger(start) || start < 0) return fail('时间线入必须是非负帧')
    try {
      applyChange(moveItems(cut, [clip.id], start - clip.start), clipTracks)
    } catch (reason) {
      setProblem(wordsOf(reason, '无法移动叠加画面'))
    }
  }
  const updateSound = (sound: DrawnSound, patch: Partial<SoundClip>, extraTracks: Track[] = []) => {
    const problem = fadeProblem(sound.frames, patch)
    if (problem) return fail(problem)
    applyChange(withSoundProperties(cut, sound.id, patch), [...soundTracks(sound), ...extraTracks])
  }
  const updateCaption = (caption: PlayedCaption, patch: Partial<Caption>) =>
    applyChange({ ...cut, captions: cut.captions.map((item) => (item.id === caption.id ? patched(item, patch) : item)) }, captionTracks)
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
  const renderClip = (clip: PlayedClip | Overlay, raw: FilmClip) => {
    const overlay = 'lane' in clip
    const trackLocked = locked(...clipTracks)
    const unavailable = trackLocked || !!raw.protected
    const rangeless = unavailable || clip.source?.kind !== 'video'
    const { reverse, freeze, curve } = clip.retime ?? {}
    const trimmedByTime = !!(reverse || curve)
    const sourceOut = Math.floor(sourceEnd(clip) + 1e-6)
    const version = versions.findIndex(({ source }) => source.asset === clip.source?.asset)
    const inUse = versions.findIndex(({ inUse }) => inUse)
    const short = shortBy(clip, cut.fps)
    const lost = cutOff.get(clip.id) ?? 0
    const before = overlay ? undefined : beforeClip(cut, clip.id)
    const silent =
      !overlay && detached(cut).has(clip.id)
        ? detached({ sounds: [...laidOut(cut).sounds.values()].map(({ item }) => item) }).has(clip.id)
          ? '声音在自己的轨道上，在那里调音量'
          : '原声已被剪掉，点「分离音频」恢复'
        : undefined
    const transition = clip.transitionFrames || clip.transition === 'match' ? clip.transition : 'cut'
    const timed = transition !== 'cut' && transition !== 'match'
    const canMatch =
      onMatchCut &&
      !overlay &&
      !clip.excluded &&
      !rangeless &&
      !trimmedByTime &&
      !freeze &&
      before?.source &&
      before.source.kind !== 'audio'
    const setTransition = (transition: FilmClip['transition'], transitionFrames: number) =>
      style({ action: 'set', ids: [clip.id], transition, transitionFrames })
    const setSourceIn = (value: number) => {
      if (!Number.isInteger(value) || value < 0) return fail('源入点必须是非负帧')
      if (freeze) return applyEdit({ type: 'slip', clip: clip.id, frames: value - clip.inFrame }, clipTracks)
      applyEdit({ type: 'trimStart', clip: clip.id, frames: lengthFrom(clip, value, cut.fps) }, clipTracks)
    }
    const setSourceEnd = (value: number) => {
      if (!Number.isInteger(value) || value <= clip.inFrame) return fail('源出点必须晚于源入点')
      applyEdit({ type: 'rippleTrim', clip: clip.id, frames: lengthTo(clip, value, cut.fps) }, clipTracks)
    }
    return (
      <>
        <section className="film-inspector-section">
          <Source kind={overlay ? 'overlay' : 'clip'} name={clip.name}>
            {overlay && <span className="film-inspector-timing">{range(clip.start, clip.frames, cut.fps)}</span>}
            {!overlay && clip.shotId && onShot && (
              <button type="button" className="film-inspector-link" onClick={() => onShot(clip.shotId!)}>
                回到分镜
              </button>
            )}
          </Source>
          {clip.excluded && <p className="film-inspector-note">已从成片排除</p>}
          <ActionRow>
            <button
              type="button"
              disabled={trackLocked || (!raw.protected && !raw.source)}
              onClick={() => updateClip(clip, raw.protected ? { protected: undefined } : { follows: undefined, protected: true })}
            >
              {raw.protected ? '解除保护' : '保护镜头'}
            </button>
          </ActionRow>
          <p className="film-inspector-note">
            {raw.protected
              ? '镜头已保护，不能移动或修改。解除后仍保留当前版本。'
              : !raw.source
                ? '有画面素材后才能保护镜头。'
                : '保护会固定当前版本，并禁止移动和修改。'}
          </p>
        </section>
        <EffectFields
          cut={cut}
          clip={clip}
          selectedIds={selectedIds}
          range={selectionRange}
          frame={frame}
          onSeek={onSeek}
          onTrackMask={onTrackMask}
          disabled={unavailable}
          styleCut={style}
          fail={fail}
        />
        <Section title={`素材 · 帧 · ${cut.fps} fps`}>
          {overlay && (
            <>
              <NumberField
                label="时间线入"
                unit="帧"
                value={clip.start}
                min={0}
                disabled={unavailable}
                onValue={(start) => moveOverlay(clip, start)}
              />
              <LaneField
                label="叠加轨"
                lane={clip.lane}
                min={1}
                disabled={unavailable}
                change={(lane) => updateClip(clip, { lane })}
                fail={fail}
              />
            </>
          )}
          <NumberField label="源入" unit="帧" value={clip.inFrame} min={0} disabled={rangeless || trimmedByTime} onValue={setSourceIn} />
          <NumberField
            label="源出"
            unit="帧"
            value={sourceOut}
            min={clip.inFrame + 1}
            disabled={rangeless || !!reverse || !!freeze}
            onValue={setSourceEnd}
          />
          <NumberField
            label="时长"
            unit="帧"
            value={clip.frames}
            min={1}
            disabled={unavailable || Boolean(clip.excluded)}
            onValue={(frames) => applyEdit({ type: 'rippleTrim', clip: clip.id, frames }, clipTracks)}
          />
          <NumberField
            label={curve || freeze ? '恒定速度' : '速度'}
            value={clip.speed}
            min={0.1}
            max={8}
            step={0.1}
            disabled={rangeless || !!curve || !!freeze}
            onValue={(speed) => applyEdit({ type: 'setSpeed', clip: clip.id, speed }, clipTracks)}
          />
          {clip.source?.kind === 'video' && (
            <RetimeFields
              item={raw}
              start={clip.start}
              frame={frame}
              onSeek={onSeek}
              disabled={unavailable}
              change={(retime) => style({ action: 'set', ids: [raw.id], retime: retime ?? null })}
              fail={fail}
            />
          )}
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
        <Section title={clip.source?.kind === 'image' ? '自动运镜与关键帧' : '变换与关键帧'}>
          <MotionFields
            item={raw}
            start={clip.start}
            visible={clip}
            frame={frame}
            onSeek={onSeek}
            disabled={unavailable}
            silent={silent}
            change={(patch) => updateClip(clip, patch)}
            fail={fail}
          />
        </Section>
        <GradeFields grade={raw.grade} disabled={unavailable} change={(grade) => updateClip(clip, { grade })} fail={fail} />
        {!silent && (clip.source?.kind === 'video' || raw.master) && (
          <MasterFields master={raw.master} disabled={unavailable} change={(master) => updateClip(clip, { master })} fail={fail} />
        )}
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
          <Field label="转场">
            <select
              aria-label="转场"
              value={transition}
              disabled={unavailable}
              onChange={(event) => {
                const next = event.currentTarget.value as FilmClip['transition']
                if (next === 'match') {
                  if (canMatch) onMatchCut(clip.id)
                  return
                }
                const value = transitionTo(clip, before, cut.fps, next)
                setTransition(value.transition, value.transitionFrames)
              }}
            >
              <option value="cut">切</option>
              <option value="fade" disabled={transition !== 'fade' && !firstTransition('fade', clip, cut.fps, before)}>
                淡入淡出
              </option>
              {/* The first picture has none before it to dissolve from. */}
              {Object.entries({
                dissolve: '叠化',
                push: '左推',
                pull: '右拉',
                wipe: '擦除',
                zoom: '缩放',
                blur: '模糊',
                flash: '闪白',
              }).map(([value, label]) => (
                <option key={value} value={value} disabled={!overlay && !before}>
                  {label}
                </option>
              ))}
              {((!overlay && onMatchCut) || transition === 'match') && (
                <option value="match" disabled={!canMatch}>
                  匹配切换
                </option>
              )}
            </select>
          </Field>
          <NumberField
            label="转场帧"
            unit="帧"
            value={timed ? clip.transitionFrames : 0}
            min={0}
            disabled={unavailable || !timed}
            onValue={(transitionFrames) =>
              Number.isInteger(transitionFrames) && transitionFrames >= 0
                ? setTransition(transitionFrames ? transition : 'cut', transitionFrames)
                : fail('转场帧必须是非负整数')
            }
          />
          {transition === 'match' && (
            <p className="film-inspector-note">
              匹配入点后直接切换
              {canMatch && (
                <button type="button" className="film-inspector-link" onClick={() => onMatchCut(clip.id)}>
                  重新匹配
                </button>
              )}
            </p>
          )}
        </Section>
        {!overlay && versions.length > 0 && (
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
            {!overlay && clip.source?.kind === 'video' && onDetachAudio && (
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
            {!overlay && (
              <>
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
              </>
            )}
            {(!overlay || clip.source.kind === 'video') && (
              <>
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
              </>
            )}
            {!overlay && (
              <>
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
              </>
            )}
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

  const renderSound = (sound: DrawnSound, raw: SoundClip, start: number) => {
    const linkedTo = tied(raw.start)?.[0] ?? ''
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
      applyChange(withSoundProperties(cut, sound.id, { transcript }), transcriptTracks)
    }
    const setTrack = (track: SoundClip['track']) => {
      if (track === sound.track) return
      updateSound(sound, { track }, [track])
    }
    const duplicate = () => {
      const action = duplicateSound(cut, sound)
      if (!action) return fail('声音缺少素材')
      applyEdit(action, soundTracks(sound))
    }
    const createCaption = () => {
      const action = transcriptCaption(cut, sound)
      if (!action) return fail('先填写转写')
      applyEdit(action, captionTracks)
    }
    return (
      <>
        <section className="film-inspector-section">
          <Source kind="sound" name={soundName(sound)}>
            <span>{soundTrackName[sound.track]}</span>
          </Source>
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
        </section>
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
            value={Math.floor(sourceEnd(sound) + 1e-6)}
            min={sound.inFrame + 1}
            disabled={unavailable || !sound.source || !!sound.retime?.reverse || !!sound.retime?.freeze}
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
          {raw.source && (
            <RetimeFields
              item={raw}
              start={start}
              frame={frame}
              onSeek={onSeek}
              disabled={unavailable}
              change={(retime) => style({ action: 'set', ids: [raw.id], retime: retime ?? null })}
              fail={fail}
            />
          )}
        </Section>
        <Section title="音量与关键帧">
          <MotionFields
            item={raw}
            start={start}
            visible={sound}
            frame={frame}
            onSeek={onSeek}
            disabled={unavailable}
            change={(patch) => updateSound(sound, patch)}
            fail={fail}
          />
        </Section>
        {(sound.source || raw.master) && (
          <MasterFields master={raw.master} disabled={unavailable} change={(master) => updateSound(sound, { master })} fail={fail} />
        )}
        <Section title="混音">
          <div className="film-inspector-grid">
            <NumberField
              label="淡入"
              unit="帧"
              value={sound.fadeIn}
              min={0}
              max={sound.frames}
              disabled={unavailable}
              onValue={(fadeIn) => updateSound(sound, { fadeIn })}
            />
            <NumberField
              label="淡出"
              unit="帧"
              value={sound.fadeOut}
              min={0}
              max={sound.frames}
              disabled={unavailable}
              onValue={(fadeOut) => updateSound(sound, { fadeOut })}
            />
          </div>
          <Field label="轨道">
            <select
              aria-label="轨道"
              value={sound.track}
              disabled={unavailable}
              onChange={(event) => setTrack(event.currentTarget.value as SoundClip['track'])}
            >
              <option value="dialogue" disabled={cut.locked.includes('dialogue')}>
                对白
              </option>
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
          <LaneField
            label="音轨编号"
            lane={sound.lane}
            disabled={unavailable}
            change={(lane) => updateSound(sound, { lane: lane || undefined })}
            fail={fail}
          />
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
        <section className="film-inspector-section">
          <Source
            kind={caption.lane ? 'title' : 'caption'}
            name={caption.lane ? `文字轨 ${caption.lane}` : caption.soundId ? '关联对白' : '独立字幕'}
          >
            <span className="film-inspector-timing">时间线 {range(caption.start, caption.frames, cut.fps)}</span>
          </Source>
        </section>
        <Section title={`时间 · 帧 · ${cut.fps} fps`}>
          <LaneField
            label="文字轨"
            lane={caption.lane}
            disabled={unavailable}
            change={(lane) => updateCaption(caption, { lane: lane || undefined })}
            fail={fail}
          />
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
            ref={words}
            aria-label={caption.lane ? '标题文字' : '字幕文字'}
            autoFocus={!showWords && !unavailable && !caption.text}
            value={caption.text}
            readOnly={unavailable}
            onChange={(event) => writeCaption(caption, event.currentTarget.value)}
            onSelect={keepCaret}
            onMouseUp={keepCaret}
          />
          <ActionRow>
            <button type="button" disabled={unavailable} onClick={split}>
              {caption.lane ? '拆分标题' : '拆分字幕'}
            </button>
            <label className="film-inspector-check">
              <input
                type="checkbox"
                checked={Boolean(caption.review)}
                disabled={unavailable}
                onChange={(event) =>
                  event.currentTarget.checked
                    ? applyChange(reviewCaption(cut, caption.id), captionTracks)
                    : writeCaption(caption, caption.text)
                }
              />
              待复核
            </label>
            <button
              type="button"
              className="film-inspector-danger"
              disabled={unavailable}
              onClick={() => applyChange(withoutCaption(cut, caption.id), captionTracks)}
            >
              删除
            </button>
          </ActionRow>
        </Section>
        <Section title={caption.lane ? '标题样式' : '当前字幕样式'}>
          <TextFields cut={cut} caption={caption} disabled={unavailable} change={(next) => applyChange(next, captionTracks)} fail={fail} />
        </Section>
        {!caption.lane && <AllCaptions cut={cut} disabled={unavailable} change={(next) => applyChange(next, captionTracks)} fail={fail} />}
      </>
    )
  }

  return (
    <SidePanel
      label="检视器"
      name={
        selectedItem?.kind === 'caption' && selectedItem.item.lane
          ? KIND.title
          : selectedItem?.kind === 'clip' && 'lane' in selectedItem.item
            ? KIND.overlay
            : selectedItem
              ? KIND[selectedItem.kind]
              : '检视器'
      }
      close={onClose}
    >
      <div className="film-inspector" key={`${cut.id}:${selected}`}>
        {selectedItem?.kind === 'clip' && renderClip(selectedItem.item, selectedItem.raw)}
        {selectedItem?.kind === 'sound' && renderSound(selectedItem.item, selectedItem.raw, selectedItem.start)}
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
