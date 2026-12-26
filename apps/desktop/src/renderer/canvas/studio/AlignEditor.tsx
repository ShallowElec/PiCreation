import { dialogueCues, dialogueText } from '@picreation/kernel/shared/dialogueCut'
import type { Result } from '@picreation/kernel/shared/image'
import { studioMedia, type StudioMedia } from '@picreation/kernel/shared/studio'
import type { StudioData } from '@picreation/plugin-api'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { DialogueDestination } from '../../film/DialogueDestination'
import { useFilm, type FilmEditor } from '../../film/project'
import { MediaPicker, mediaUrl, StudioExport, type EditorProps } from './fields'
import { Preview } from './Preview'
import { StudioWave, type Span } from './StudioWave'
import { DialoguePicker, recordedDesign, SpeechLanguage } from './VoiceEditor'
import './speechEditors.css'

type Words = NonNullable<StudioData['words']>
type Props = EditorProps<'align'>
const pageSize = 120

/** The gap between words has no highlight. Even a long recording is searched only along the playback clock. */
function wordAt(words: Words, time: number) {
  let first = 0
  let after = words.length
  while (first < after) {
    const mid = Math.floor((first + after) / 2)
    if (words[mid]!.end <= time) first = mid + 1
    else after = mid
  }
  const word = words[first]
  return word && word.start <= time ? first : -1
}

interface PlayerProps {
  source: StudioMedia
  result: Result
  player: RefObject<HTMLMediaElement | null>
  words: Words
  from: number
  until: number
  mark(index: number): void
  select(span: Span): void
}

function Player({ source, result, player, words, from, until, mark, select }: PlayerProps) {
  const [video, showVideo] = useState(source.kind === 'video')
  const [failed, fail] = useState(false)
  const [time, display] = useState(0)
  const [playing, play] = useState(false)
  const stop = useRef<number | null>(null)
  const anchors = useMemo(() => (from >= 0 && until > from ? [{ start: from, end: until, positive: true }] : []), [from, until])
  const tick = useCallback(() => {
    const element = player.current
    if (!element) return
    const end = stop.current
    if (end !== null && element.currentTime >= end) {
      stop.current = null
      element.pause()
      element.currentTime = end
    }
    display(element.currentTime)
    mark(wordAt(words, element.currentTime))
  }, [mark, player, words])
  // timeupdate alone can skip whole syllables. Only the transport redraws on every frame.
  useEffect(() => {
    if (!playing) return
    let frame = 0
    const update = () => {
      tick()
      frame = requestAnimationFrame(update)
    }
    update()
    return () => cancelAnimationFrame(frame)
  }, [playing, tick])
  const seek = (to: number) => {
    if (!player.current) return
    stop.current = null
    player.current.currentTime = to
    tick()
  }
  const preview = () => {
    const media = player.current
    if (!media) return
    seek(from)
    stop.current = until
    void media.play().catch((reason: unknown) => {
      if (reason instanceof DOMException && reason.name === 'AbortError') return
      if (media === player.current) fail(true)
    })
  }
  const controls = {
    ref: useCallback(
      (element: HTMLMediaElement | null) => {
        player.current = element
      },
      [player],
    ),
    controls: true,
    preload: 'metadata',
    'aria-label': video ? '对齐原视频' : '对齐音频',
    onPlaying: () => {
      play(true)
      fail(false)
    },
    onPause: () => {
      play(false)
      stop.current = null
    },
    onSeeked: tick,
    onTimeUpdate: tick,
    onError: () => fail(true),
  }
  return (
    <div className="speech-player">
      {video ? <video {...controls} playsInline src={mediaUrl(source.asset)} /> : <audio {...controls} src={mediaUrl(result.asset)} />}
      <StudioWave source={studioMedia(result)} anchors={anchors} time={time} seek={seek} select={select} />
      <div className="speech-row">
        <button className="btn" type="button" disabled={!anchors.length || failed} onClick={preview}>
          试听选区
        </button>
        <small>
          {time.toFixed(3)} / {result.duration?.toFixed(3)} 秒
        </small>
        {source.kind === 'video' && (
          <button
            type="button"
            className="link"
            onClick={() => {
              fail(false)
              play(false)
              stop.current = null
              showVideo(!video)
              display(0)
              mark(-1)
            }}
          >
            {video ? '仅听对齐音频' : '查看原视频'}
          </button>
        )}
      </div>
      {failed && <small role="alert">{video ? '无法播放原视频，可切换到对齐音频' : '无法播放音频，请检查素材'}</small>}
    </div>
  )
}

function Review({ props, result, words, editor }: { props: Props; result: Result; words: Words; editor: FilmEditor }) {
  const { spec, media, review, setReview, voice, start, store } = props
  const source = media[0]!
  const player = useRef<HTMLMediaElement>(null)
  const drag = useRef<number | null>(null)
  const [[anchor, end], range] = useState<Span>([0, words.length - 1])
  const [page, turn] = useState(0)
  const [active, highlight] = useState(-1)
  const bank = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (active >= 0) bank.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [active])
  const mark = useCallback((index: number) => {
    highlight(index)
    if (index >= 0) turn(Math.floor(index / pageSize))
  }, [])
  const choose = (index: number, to = index) => {
    range([index, to])
    turn(Math.floor(to / pageSize))
    const at = words[index]!.start
    if (player.current && at >= 0) {
      player.current.pause()
      player.current.currentTime = at
      highlight(index)
    }
  }
  const select = ([from, until]: Span) => {
    const first = words.findIndex((word) => word.end > from)
    const last = words.findLastIndex((word) => word.start < until)
    if (first >= 0 && last >= first) choose(first, last)
  }
  const first = Math.min(anchor, end)
  const last = Math.max(anchor, end)
  const selected = useMemo(() => words.slice(first, last + 1), [first, last, words])
  const spoken = useMemo(() => dialogueText(selected), [selected])
  const issues = useMemo(() => words.flatMap((word, i) => (word.uncertain ? [i] : [])), [words])
  const blocked = issues.some((i) => i >= first && i <= last)
  const word = words[anchor]!
  const before = words[anchor - 1]?.end ?? 0
  const after = words[anchor + 1]?.start ?? Math.min(source.duration ?? 0, result.duration ?? 0)
  const valid = word.text.trim() && word.start >= before && word.end > word.start && word.end <= after
  const update = (patch: Partial<Words[number]>) => setReview?.({ words: words.with(anchor, { ...word, uncertain: true, ...patch }) })
  const selectLine = () => {
    const cue = dialogueCues(words).find((cue) => cue.start <= word.start && cue.end >= word.end)
    if (cue) select([cue.start, cue.end])
  }
  const language = spec.language === 'yue' ? 'zh' : spec.language
  const offset = page * pageSize
  return (
    <div className="speech-desk speech-review">
      <section className="speech-stack" aria-label="跟读台词">
        <Player
          source={source}
          result={result}
          player={player}
          words={words}
          from={words[first]!.start}
          until={words[last]!.end}
          mark={mark}
          select={select}
        />
        <div className="speech-row">
          <strong>
            第 {first + 1}
            {first !== last && ` – ${last + 1}`} 词
          </strong>
          <button type="button" className="link" onClick={() => choose(0, words.length - 1)}>
            全选台词
          </button>
          <button type="button" className="link" disabled={!valid} onClick={selectLine}>
            选中整句
          </button>
          <small>点击定位，拖选或按住 Shift 连选</small>
        </div>
        <div
          className="speech-words"
          ref={bank}
          onPointerLeave={() => {
            drag.current = null
          }}
          onPointerUp={() => {
            drag.current = null
          }}
          onPointerCancel={() => {
            drag.current = null
          }}
        >
          {words.slice(offset, offset + pageSize).map((token, i) => {
            const index = offset + i
            return (
              <button
                type="button"
                key={index}
                aria-label={`第 ${index + 1} 词：${token.text}`}
                aria-current={active === index}
                aria-pressed={index >= first && index <= last}
                data-uncertain={!!token.uncertain}
                data-tip={token.uncertain ? '时间待校对' : `${token.start} – ${token.end} 秒`}
                onClick={(e) => choose(e.shiftKey ? anchor : index, index)}
                onPointerDown={(e) => {
                  if (e.pointerType === 'mouse' && !e.button) drag.current = e.shiftKey ? anchor : index
                }}
                onPointerEnter={(e) => {
                  if (drag.current !== null && e.buttons === 1) choose(drag.current, index)
                }}
              >
                {token.text || '空词'}
              </button>
            )
          })}
        </div>
        <div className="speech-row">
          {words.length > pageSize && (
            <>
              <button className="btn" type="button" disabled={!page} onClick={() => turn(page - 1)}>
                上一页
              </button>
              <small>
                {page + 1} / {Math.ceil(words.length / pageSize)}
              </small>
              <button className="btn" type="button" disabled={offset + pageSize >= words.length} onClick={() => turn(page + 1)}>
                下一页
              </button>
            </>
          )}
          <label>
            选至第{' '}
            <input
              type="number"
              aria-label="选至第几词"
              min={1}
              max={words.length}
              value={end + 1}
              onChange={(e) => {
                const next = Number(e.target.value)
                if (Number.isInteger(next) && next > 0 && next <= words.length) choose(anchor, next - 1)
              }}
            />{' '}
            词
          </label>
        </div>
      </section>
      <section className="speech-stack" aria-label="校对与剪辑">
        <div className="speech-row">
          <strong>校对第 {anchor + 1} 词</strong>
          {issues.length > 0 && (
            <button className="link studio-warn" type="button" onClick={() => choose(issues.find((i) => i > anchor) ?? issues[0]!)}>
              {issues.length} 词待校对
            </button>
          )}
          {review && (
            <button className="link" type="button" onClick={() => setReview?.(undefined)}>
              还原原始时码
            </button>
          )}
        </div>
        <fieldset className="speech-row" disabled={!setReview}>
          <input
            aria-label="词语"
            placeholder="词语"
            maxLength={256}
            value={word.text}
            onChange={(e) => update({ text: e.target.value })}
          />
          {(['start', 'end'] as const).map((field) => {
            const label = field === 'start' ? '开始' : '结束'
            return (
              <label key={field}>
                {label}
                <input
                  type="number"
                  step={0.001}
                  min={before}
                  max={after}
                  aria-label={`${label}时间（秒）`}
                  value={word[field] < 0 ? '' : word[field]}
                  onChange={(e) => update({ [field]: e.target.value === '' ? -1 : Number(e.target.value) })}
                />{' '}
                秒
              </label>
            )
          })}
          <button
            className="btn"
            type="button"
            disabled={!word.uncertain || !valid}
            onClick={() => update({ text: word.text.trim(), uncertain: false })}
          >
            确认时间
          </button>
        </fieldset>
        {!valid && (
          <small role="alert">
            请填写词语和有效的起止时间，范围 {before} – {after} 秒
          </small>
        )}
        {blocked && <small className="studio-warn">选区有待校对的词，请核对并确认时间后再剪辑。</small>}
        <div className="speech-row">
          <StudioExport format="srt" data={{ words }} disabled={issues.length > 0} />
          {voice && (
            <button
              className="btn"
              type="button"
              disabled={!spoken.trim() || spoken.length > 1500}
              onClick={() => voice(spoken, language, recordedDesign(editor, source.asset, spoken, language))}
            >
              重配选句
            </button>
          )}
        </div>
        {review && <small>校对仅用于本次导出和剪辑，不会改写原结果。</small>}
        {voice && spec.language === 'yue' && <small>声音设计不支持粤语，重配时会选用普通话。</small>}
        {voice && spoken.length > 1500 && <small>重配选句不能超过 1500 字。</small>}
        {start && (
          <DialogueDestination
            store={store}
            editor={editor}
            source={{ id: start.id, index: start.index, result }}
            selection={{ words, first, last }}
            blocked={blocked || start.cuts !== store.cuts}
          />
        )}
      </section>
    </div>
  )
}

export function AlignEditor(props: Props) {
  const { store, spec, media, result, set, review } = props
  const editor = useFilm(store)
  const input = media[0]!
  const prior = result?.made?.recipe.creation?.studio
  const same = prior?.spec.kind === 'align' && prior.media[0]?.asset === input.asset ? prior.spec : undefined
  const words = same && (review?.words ?? result?.studioData?.words)
  const current = same && same.transcript.trim() === spec.transcript.trim() && same.language === spec.language
  const fields = (
    <fieldset className="speech-stack" disabled={!!review}>
      <div className="speech-row">
        <SpeechLanguage spec={spec} choose={(language) => set({ ...spec, language })} />
        <DialoguePicker editor={editor} whole pick={({ text }) => set({ ...spec, transcript: text })} />
      </div>
      <label className="speech-script">
        对齐台词 · {spec.transcript.length} / 12000
        <textarea
          required
          rows={8}
          aria-label="对齐台词"
          maxLength={12000}
          placeholder="填写录音中实际说出的台词"
          value={spec.transcript}
          onChange={(e) => set({ ...spec, transcript: e.target.value })}
        />
      </label>
      {prior?.spec.kind === 'voice' && result?.asset === input.asset && (
        <button type="button" className="link" onClick={() => set({ ...spec, transcript: result.made!.recipe.prompt })}>
          带入原配音台词
        </button>
      )}
      <MediaPicker store={store} kinds={['audio', 'video']} label="更换台词素材" onPick={(source) => set(spec, [source])} />
      {same && !current && (
        <button type="button" className="link" onClick={() => set(same)}>
          还原结果台词并校对
        </button>
      )}
    </fieldset>
  )
  if (!current || !result || !words?.length)
    return (
      <div className="speech-desk">
        <Preview key={input.asset} media={input} label="待对齐素材" wave />
        {fields}
      </div>
    )
  return (
    <div className="speech-stack">
      <Review key={result.asset} props={props} result={result} words={words} editor={editor} />
      <details>
        <summary>原台词与对齐设置{review && ' · 还原时码后可修改'}</summary>
        {fields}
      </details>
    </div>
  )
}
