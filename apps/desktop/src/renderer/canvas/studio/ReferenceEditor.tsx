import { activeEpisode, type OpenFilm } from '@picreation/kernel/shared/film'
import { mediaKinds } from '@picreation/kernel/shared/media'
import { lengthText, linesOf } from '@picreation/kernel/shared/shotLength'
import { shotWords } from '@picreation/kernel/shared/shotWords'
import { studioSize, type StudioMedia } from '@picreation/kernel/shared/studio'
import { useEffect, useMemo, useState } from 'react'
import { api } from '../../bridge'
import { shotSettings } from '../../film/shotSettings'
import { IconButton, Plus, Trash } from '../../icons'
import { Chip } from '../../ui/labels'
import { DirectorAsset, DirectorBoard, ReferenceLength, type Cue } from './DirectorEditor'
import { MediaPicker, type EditorProps } from './fields'

type Props = EditorProps<'reference'>
type Reference = Props['spec']
type Shot = Reference['shots'][number]
interface Slot {
  item: StudioMedia
  role: string
  was?: number
}
const labels = { image: '图片', video: '视频', audio: '声音' }
const hints = { image: '角色名、外观或场景', video: '参考哪段动作或运镜', audio: '谁的音色或哪种声音' }
const limits = { image: 9, video: 3, audio: 3 }
const presets = ['固定机位', '缓慢推进', '向后拉远', '环绕主体', '跟拍人物', '向右横移', '由低向高摇摄', '升高俯拍']
const secondsOptions = Array.from({ length: 14 }, (_, i) => i + 1)
const byKind = (a: Slot, b: Slot) => mediaKinds.indexOf(a.item.kind) - mediaKinds.indexOf(b.item.kind)
const subjectsOf = (slots: Slot[]) => slots.map(({ role }, index) => ({ index, role }))
const mediaOf = (slots: Slot[]) => slots.map((slot) => slot.item)
const say = (role: string, text: string) => (role ? `${role}：${text}` : text)

/** References are numbered by position, not file: two characters can appear in the same picture. */
function rebind(shots: Shot[], before: Slot[], after: Slot[]): Shot[] {
  return shots.map((shot) => {
    if (shot.speaker === undefined) return shot
    const { speaker, ...rest } = shot
    const index = after.findIndex((slot) => slot.was === speaker)
    if (index !== -1) return { ...rest, speaker: index }
    return shot.dialogue ? { ...rest, dialogue: say(before[speaker]!.role.trim(), shot.dialogue) } : rest
  })
}

/** Round boundaries once, not the individual durations. Leave room for very short replies at either end. */
function fromBoard(cues: Cue[], seconds: number, total: number, slots: Slot[]): Shot[] {
  let elapsed = 0,
    edge = 0
  return cues.map(({ shot, seconds: span, line }, i) => {
    const start = edge / 100
    elapsed += span
    edge = Math.min(seconds * 100 - (cues.length - i - 1), Math.max(edge + 1, Math.round((seconds * 100 * elapsed) / total)))
    const camera = [shot.size, shot.camera].filter(Boolean).join('，') || presets[0]!
    const words = shotWords({ ...shot, size: '', camera: '' }, [], 'video') || shot.source
    const sound = shot.sound
      .split('\n')
      .filter((text) => !linesOf(text).length)
      .join('\n')
      .trim()
    const action = [words || (line ? `${line.speaker}说话` : ''), sound].filter(Boolean).join('\n')
    const timed = { start, end: edge / 100, camera, action }
    if (!line) return timed
    const matches = slots.flatMap(({ item, role }, index) => (item.kind === 'image' && role.trim() === line.speaker ? [index] : []))
    return matches.length === 1
      ? { ...timed, speaker: matches[0], dialogue: line.words }
      : { ...timed, dialogue: say(line.speaker, line.words) }
  })
}

/** Only a shot's bound revision supplies a portrait. A spoken name alone isn't permission to use a different picture. */
function ReferenceImport({
  film,
  cues,
  slots,
  limit,
  set,
  prompt,
}: {
  film: OpenFilm
  cues: Cue[]
  slots: Slot[]
  limit: number
  set: Props['set']
  prompt: string
}) {
  const cast = useMemo(() => {
    const found = new Map<string, { asset: string; width?: number; height?: number }>()
    const conflicts = new Set<string>()
    for (const shot of new Set(cues.map((cue) => cue.shot))) {
      for (const { entity, revision } of shotSettings(film, shot)) {
        if (entity.kind !== 'character') continue
        const source = revision?.references.find((ref) => ref.kind === 'image')
        if (!source) continue
        const known = found.get(entity.name)
        if (known && known.asset !== source.asset) conflicts.add(entity.name)
        found.set(entity.name, source)
      }
    }
    for (const name of conflicts) found.delete(name)
    return { pictures: found, conflicts }
  }, [film, cues])
  const named = useMemo(
    () =>
      slots.map((slot) => {
        if (slot.item.kind !== 'image' || (slot.role.trim() && slot.role !== '人物')) return slot
        const names = [...cast.pictures].filter(([, source]) => source.asset === slot.item.asset)
        return names.length === 1 ? { ...slot, role: names[0]![0] } : slot
      }),
    [slots, cast],
  )
  const extra = [...cast.pictures].filter(([name]) => !named.some((slot) => slot.item.kind === 'image' && slot.role.trim() === name))
  const room = slots.length + extra.length <= limit && slots.filter((s) => s.item.kind === 'image').length + extra.length <= limits.image
  const missing = useMemo(() => [...cast.pictures.values()].filter((source) => !source.width || !source.height), [cast])
  const [sizes, saveSizes] = useState(() => new Map<string, { width: number; height: number }>())
  const [failure, fail] = useState('')
  useEffect(() => {
    if (!room || !missing.length) return
    let here = true
    fail('')
    void Promise.all(
      missing.map(async ({ asset }) => {
        const { width, height } = await api.studioMediaInfo(asset)
        return [asset, { width, height }] as const
      }),
    ).then(
      (result) => {
        if (here) saveSizes(new Map(result))
      },
      () => {
        if (here) fail('角色图读取失败，可单独添加图片')
      },
    )
    return () => {
      here = false
    }
  }, [missing, room])
  const additions = extra.flatMap(([role, { asset, width, height }]): Slot[] => {
    const size = width && height ? { width, height } : sizes.get(asset)
    return size ? [{ role, item: { kind: 'image', asset, ...size } }] : []
  })
  const total = cues.reduce((sum, cue) => sum + cue.seconds, 0)
  const seconds = Math.min(14, Math.max(1, Math.ceil(total - 1e-8)))
  const load = (next: Slot[]) => {
    const shots = fromBoard(cues, seconds, total, next)
    const story = activeEpisode(film).story
    const description = story.title.trim() || shots.find((shot) => shot.action.trim())?.action || ''
    set({ kind: 'reference', subjects: subjectsOf(next), shots, seconds }, mediaOf(next), prompt.trim() ? prompt : description)
  }
  return (
    <>
      <small>
        {cues.length} 段，{lengthText(total)} 排为 {seconds} 秒
      </small>
      <button type="button" className="btn small" onClick={() => load(named)}>
        导入镜头和台词
      </button>
      {cast.conflicts.size > 0 && <small>不同分镜中的{[...cast.conflicts].join('、')}外观不一致，请单独选图</small>}
      {extra.length > 0 && (
        <>
          {!room ? (
            <small>参考图位置不足，可先导入台词</small>
          ) : additions.length < extra.length ? (
            <small role="status">{failure || '正在读取角色图…'}</small>
          ) : (
            <button type="button" className="btn small" onClick={() => load([...named, ...additions].sort(byKind))}>
              连同 {extra.length} 张角色图导入
            </button>
          )}
          <small>{extra.map(([role]) => role).join('、')}</small>
        </>
      )}
    </>
  )
}

function References({
  slots,
  limit,
  store,
  tool,
  set,
  spec,
}: Pick<Props, 'store' | 'tool' | 'set' | 'spec'> & { slots: Slot[]; limit: number }) {
  const apply = (next: Slot[]) => set({ ...spec, subjects: subjectsOf(next), shots: rebind(spec.shots, slots, next) }, mediaOf(next))
  const supported = (kind: StudioMedia['kind']) => kind === 'image' || tool[kind]
  const counts = { image: 0, video: 0, audio: 0 }
  const names = slots.map(({ item: { kind } }) => `${labels[kind]} ${++counts[kind]}`)
  return (
    <section aria-label="本次使用的素材">
      <div className="direction-row">
        <strong>
          本次使用 {slots.length}/{limit}
        </strong>
        {mediaKinds.map(
          (kind) =>
            supported(kind) &&
            (slots.length < limit && counts[kind] < limits[kind] ? (
              <MediaPicker
                key={kind}
                store={store}
                label={`添加${labels[kind]}参考`}
                kinds={[kind]}
                onPick={(item) => apply([...slots, { item, role: '' }].sort(byKind))}
              />
            ) : (
              <Chip key={kind}>
                {labels[kind]} {counts[kind]}/{Math.min(limit, limits[kind])}
              </Chip>
            )),
        )}
      </div>
      <div className="direction-assets">
        {slots.map(({ item, role }, i) => {
          const kind = item.kind
          const label = names[i]!
          return (
            <div className="direction-asset" key={`${i}:${item.asset}`}>
              <div className="direction-row">
                <strong>{label}</strong>
                <small>{kind === 'image' ? `${item.width} × ${item.height}` : item.duration && lengthText(item.duration)}</small>
                <IconButton small label={`移除${label}`} disabled={slots.length === 1} onClick={() => apply(slots.toSpliced(i, 1))}>
                  <Trash />
                </IconButton>
              </div>
              <DirectorAsset item={item} label={label} />
              <input
                aria-label={`${label} 的${kind === 'image' ? '角色或用途' : '用途'}`}
                placeholder={hints[kind]}
                maxLength={240}
                value={role}
                aria-invalid={!role.trim()}
                onChange={(e) => set({ ...spec, subjects: subjectsOf(slots).with(i, { index: i, role: e.target.value }) })}
              />
              {supported(kind) ? (
                <MediaPicker
                  store={store}
                  label={`更换${label}`}
                  kinds={[kind]}
                  onPick={(next) => set(spec, mediaOf(slots).with(i, next))}
                />
              ) : (
                <small role="alert">此模型缺少对应组件，请移除</small>
              )}
            </div>
          )
        })}
      </div>
      <div className="direction-row">
        <small>
          图片最多 {Math.min(limit, limits.image)} 张
          {tool.video ? `，视频最多 ${Math.min(limit, limits.video)} 段，只取画面，声音需另选` : '，安装「H3 参考视频」后可选视频'}
          {tool.audio ? `；声音最多 ${Math.min(limit, limits.audio)} 段，支持 WAV 和 MP3` : '；安装「H3 参考音频」后可选声音'}
        </small>
        {slots.some((slot) => !slot.role.trim()) && <small role="alert">请为每份素材填写角色名或用途</small>}
        {spec.shots.some((shot) => shot.speaker !== undefined) && <small>更换外观沿用角色，移除图片后保留台词为画外音</small>}
        {(counts.video > 0 || counts.audio > 0) && <small>从开头参考，最长取成片时长</small>}
      </div>
    </section>
  )
}

function timing(shot: Shot, previous: number, limit: number) {
  if (!Number.isFinite(shot.start) || !Number.isFinite(shot.end) || shot.start < 0 || shot.end <= shot.start)
    return '请填写起止秒数，结束需晚于开始'
  if (shot.start < previous) return `与上镜重叠，请从 ${previous} 秒或之后开始`
  if (shot.end > limit) return `结束时间不能超过 ${limit} 秒`
  return ''
}

export function ReferenceEditor({ store, tool, spec, media, set, prompt }: Props) {
  const { seconds, shots } = spec
  const limit = tool.maxInputs ?? 15
  const slots = useMemo(
    () => media.map((item, was) => ({ item, was, role: spec.subjects.find((subject) => subject.index === was)!.role })),
    [media, spec.subjects],
  )
  const { width, height } = studioSize({ spec, media })
  const errors = shots.map((shot, i) => timing(shot, shots[i - 1]?.end ?? 0, seconds))
  const change = (i: number, patch: Partial<Shot>) => {
    const shot = { ...shots[i]!, ...patch }
    if (shot.speaker === undefined) delete shot.speaker
    if (!shot.dialogue) delete shot.dialogue
    set({ ...spec, shots: shots.with(i, shot) })
  }
  const last = shots.at(-1)!
  const spread = (seconds: number) => {
    const at = (i: number) => Math.round((100 * seconds * i) / shots.length) / 100
    set({ ...spec, seconds, shots: shots.map((shot, i) => ({ ...shot, start: at(i), end: at(i + 1) })) })
  }
  const split = last.end === seconds && seconds === 14
  const longest = split ? shots.reduce((a, b) => (a.end - a.start >= b.end - b.start ? a : b)) : last
  const add = () => {
    if (split) {
      const mid = (longest.start + longest.end) / 2
      const pair = [
        { ...longest, end: mid },
        { start: mid, end: longest.end, camera: longest.camera, action: '' },
      ]
      set({ ...spec, shots: shots.toSpliced(shots.indexOf(longest), 1, ...pair) })
    } else {
      const end = last.end === seconds ? Math.min(14, seconds + 3) : seconds
      set({ ...spec, seconds: end, shots: [...shots, { start: last.end, end, camera: last.camera, action: '' }] })
    }
  }
  return (
    <div className="studio-direction ui-digits">
      <DirectorBoard store={store} dialogue>
        {(cues, _, film) => <ReferenceImport film={film} cues={cues} slots={slots} limit={limit} set={set} prompt={prompt} />}
      </DirectorBoard>
      <References slots={slots} limit={limit} store={store} tool={tool} spec={spec} set={set} />
      <section aria-label="镜头与对白">
        <div className="direction-row">
          <strong>镜头 {shots.length}/12</strong>
          <label>
            目标片长{' '}
            <select
              aria-label="目标片长"
              value={seconds}
              onChange={(e) => {
                const target = Number(e.target.value)
                if (shots.length === 1 && last.start === 0 && last.end === seconds) spread(target)
                else set({ ...spec, seconds: target })
              }}
            >
              {secondsOptions.map((n) => (
                <option key={n} value={n}>
                  {n} 秒
                </option>
              ))}
            </select>
          </label>
          {shots.length > 1 && (
            <button type="button" className="btn small" onClick={() => spread(seconds)}>
              均分片长
            </button>
          )}
          <ReferenceLength seconds={seconds} />
          <Chip>
            {width} × {height}
          </Chip>
          <small>运镜和对白为生成引导，不保证逐帧同步</small>
        </div>
        <div className="direction-ruler" aria-hidden="true">
          {shots.map(
            ({ start, end }, i) =>
              !errors[i] && (
                <span
                  key={i}
                  style={{ position: 'absolute', left: `${(100 * start) / seconds}%`, width: `${(100 * (end - start)) / seconds}%` }}
                />
              ),
          )}
        </div>
        {shots.map((shot, i) => {
          const label = `镜头 ${i + 1}`
          return (
            <section className="direction-shot" key={i} aria-label={label}>
              <div className="direction-row">
                <strong>{label}</strong>
                {(['start', 'end'] as const).map((key) => (
                  <label key={key}>
                    {key === 'start' ? '从' : '至'}{' '}
                    <input
                      type="number"
                      inputMode="decimal"
                      aria-label={`${label} ${key === 'start' ? '开始' : '结束'}秒数`}
                      value={Number.isFinite(shot[key]) ? shot[key] : ''}
                      min={0}
                      max={seconds}
                      step="any"
                      aria-invalid={!!errors[i]}
                      onFocus={(e) => e.currentTarget.select()}
                      onChange={(e) => change(i, { [key]: e.target.value === '' ? NaN : Number(e.target.value) })}
                    />{' '}
                    秒
                  </label>
                ))}
                <select aria-label={`${label} 运镜预设`} value="" onChange={(e) => change(i, { camera: e.target.value })}>
                  <option value="" disabled>
                    运镜预设
                  </option>
                  {presets.map((preset) => (
                    <option key={preset} value={preset}>
                      {preset}
                    </option>
                  ))}
                </select>
                <input
                  className="direction-camera"
                  aria-label={`${label} 运镜`}
                  placeholder="景别和运镜"
                  value={shot.camera}
                  maxLength={240}
                  onChange={(e) => change(i, { camera: e.target.value })}
                />
                <IconButton
                  small
                  label={`移除${label}`}
                  disabled={shots.length === 1}
                  onClick={() => set({ ...spec, shots: shots.toSpliced(i, 1) })}
                >
                  <Trash />
                </IconButton>
              </div>
              {errors[i] && <small role="alert">{errors[i]}</small>}
              <textarea
                rows={2}
                aria-label={`${label} 动作`}
                placeholder="镜头内发生什么？"
                value={shot.action}
                maxLength={1000}
                onChange={(e) => change(i, { action: e.target.value })}
              />
              <div className="direction-speech">
                <select
                  aria-label={`${label} 发言人`}
                  value={shot.speaker ?? ''}
                  onChange={(e) => change(i, { speaker: e.target.value === '' ? undefined : Number(e.target.value) })}
                >
                  <option value="">画外音（未绑定）</option>
                  {slots.map(
                    ({ item, role }, n) =>
                      item.kind === 'image' && (
                        <option key={n} value={n}>
                          图片 {n + 1} · {role}
                        </option>
                      ),
                  )}
                </select>
                <textarea
                  rows={1}
                  aria-label={`${label} 台词`}
                  placeholder="可选台词"
                  value={shot.dialogue ?? ''}
                  maxLength={500}
                  onChange={(e) => change(i, { dialogue: e.target.value || undefined })}
                />
              </div>
              {shot.speaker !== undefined && !shot.dialogue?.trim() && <small role="alert">请填写发言人的台词，或改为未绑定</small>}
              {(shot.action.length > 1000 || shot.camera.length > 240 || (shot.dialogue?.length ?? 0) > 500) && (
                <small role="alert">请将动作缩至 1000 字、运镜 240 字、台词 500 字以内</small>
              )}
            </section>
          )
        })}
        {shots.length < 12 && (
          <button type="button" className="btn small" onClick={add} disabled={errors.some(Boolean)}>
            <Plus />
            {split ? `拆分镜头 ${shots.indexOf(longest) + 1}` : '添加镜头'}
          </button>
        )}
      </section>
    </div>
  )
}
