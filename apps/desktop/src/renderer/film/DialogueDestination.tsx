import { equal } from '@picreation/core'
import { makeSound } from '@picreation/kernel/shared/assemble'
import { withSoundProperties } from '@picreation/kernel/shared/clipProperties'
import { applyDialogue } from '@picreation/kernel/shared/dialogueCut'
import { editCut, nextTimelineId } from '@picreation/kernel/shared/editCut'
import { activeCut, activeEpisode, filmId } from '@picreation/kernel/shared/film'
import { followCut, storedCut } from '@picreation/kernel/shared/followCut'
import { readImage, type Result } from '@picreation/kernel/shared/image'
import { mediaOf } from '@picreation/kernel/shared/media'
import { pictureLength, playedCut, type Cut } from '@picreation/kernel/shared/timeline'
import type { StudioData } from '@picreation/plugin-api'
import { useMemo, useState } from 'react'
import { wordsOf } from '../../shared/failure'
import { holds, useStore, type Store } from '../store'
import type { FilmEditor } from './project'

interface Props {
  store: Store
  editor: FilmEditor
  source: { id: string; index: number; result: Result }
  selection?: { words: NonNullable<StudioData['words']>; first: number; last: number }
  blocked?: boolean
}

function dub(cut: Cut, result: Result, at: number, replace: string): Cut {
  const recipe = result.made?.recipe
  if (result.kind !== 'audio' || recipe?.creation?.studio?.spec.kind !== 'voice') throw new Error('请选择已生成的配音')
  const source = mediaOf(recipe.prompt.slice(0, 64), result)
  if (!replace) {
    const sound = makeSound(cut, nextTimelineId(cut, 'voice'), source, at, { track: 'dialogue' })
    return editCut(cut, { type: 'addSound', sound: { ...sound, transcript: recipe.prompt } })
  }
  const sound = cut.sounds.find((item) => item.id === replace)
  if (!sound?.source || sound.track !== 'dialogue') throw new Error('原对白已更改，请重新选择')
  if (sound.source.asset === source.asset) throw new Error('这段对白已在使用此版本')
  const next = editCut(cut, { type: 'replaceSound', sound: sound.id, source })
  return withSoundProperties(next, sound.id, { transcript: recipe.prompt })
}

/** Write once through the film writer so clip, sound and captions also undo together. */
export function DialogueDestination({ store, editor, source, selection, blocked }: Props) {
  const episode = activeEpisode(editor.film)
  const stored = activeCut(episode)
  const backend = useStore(store, (s) => s.backend)
  const cut = useMemo(() => followCut(editor.doc, episode, stored, backend), [editor.doc, episode, stored, backend])
  const [scope] = useState(() => ({ visit: store.operation(), cuts: store.cuts }))
  const ready = useStore(store, (s) => s.online && holds(s, 'edit') && scope.visit.here() && store.cuts === scope.cuts)
  const [seconds, setSeconds] = useState('')
  const [replace, setReplace] = useState('')
  const [notice, tell] = useState('')
  const [error, fail] = useState('')
  const [pending, wait] = useState(false)
  const { result } = source
  const movie = result.made?.recipe.creation?.studio?.media[0]?.kind === 'video'
  const dubbing = !selection
  const available = useMemo(
    () => (dubbing ? playedCut(cut).sounds.filter((s) => s.track === 'dialogue' && s.source.kind === 'audio') : []),
    [cut, dubbing],
  )
  const length = useMemo(() => pictureLength(cut), [cut])
  const invalid =
    !ready ||
    editor.closed.has(filmId('cut', episode.id, cut.id)) ||
    !equal(readImage(editor.doc.nodes[source.id])?.results[source.index], result)
  const apply = async (action: Parameters<typeof applyDialogue>[2]) => {
    if (pending || blocked || invalid) return
    tell('')
    fail('')
    wait(true)
    try {
      const accepted = await editor.changeEpisode((doc, current) => {
        const live = activeCut(current)
        if (
          !scope.visit.here() ||
          !store.state.online ||
          scope.cuts !== store.cuts ||
          !holds(store.state, 'edit') ||
          current.id !== episode.id ||
          !equal(cut, followCut(doc, current, live, store.state.backend)) ||
          !equal(readImage(doc.nodes[source.id])?.results[source.index], result)
        )
          throw new Error('素材、剪辑或连接已更改，请重新打开工具箱')
        const start = seconds && !replace && !(movie && action !== 'captions') ? Math.round(Number(seconds) * cut.fps) : undefined
        if (start !== undefined && (!Number.isInteger(start) || Number(seconds) < 0 || start > 10_000_000))
          throw new Error('请填写有效的起始时间')
        const next = selection
          ? applyDialogue(cut, { ...result, studioData: { words: selection.words } }, action, selection.first, selection.last, start)
          : dub(cut, result, start ?? 0, replace)
        return { episode: { ...current, cuts: current.cuts.map((c) => (c === live ? storedCut(next) : c)) } }
      })
      if (!accepted) throw new Error('无法写入，请检查剪辑与编辑权限')
      if (!(await editor.flush())) throw new Error('剪辑改动尚未保存，请检查连接或解决编辑冲突')
      if (scope.visit.here()) tell(`${replace ? '已替换对白' : '已加入'} · ${episode.name} / ${cut.name}，可在剪辑中撤销`)
    } catch (reason) {
      fail(wordsOf(reason, '未能写入剪辑，请重试').message)
    } finally {
      wait(false)
    }
  }
  return (
    <section className="speech-destination" aria-label="写入当前剪辑">
      <div className="speech-row">
        <strong>
          {episode.name} · {cut.name}
        </strong>
        <small>
          {cut.fps} 帧/秒 · {+(length / cut.fps).toFixed(2)} 秒
        </small>
      </div>
      <div className="speech-row">
        {available.length > 0 && (
          <select aria-label="配音位置" value={replace} onChange={(e) => setReplace(e.target.value)}>
            <option value="">新增对白</option>
            {available.map((sound) => (
              <option key={sound.id} value={sound.id}>
                替换 · {+(sound.start / cut.fps).toFixed(2)} 秒 · {sound.transcript || sound.source.name}
              </option>
            ))}
          </select>
        )}
        {!replace && (
          <label>
            {movie ? '仅加字幕时起点' : '时间线起点'}
            <input
              aria-label="时间线起点（秒）"
              type="number"
              min={0}
              step={0.001}
              value={seconds}
              placeholder={selection ? '默认' : '0'}
              onChange={(e) => setSeconds(e.target.value)}
            />{' '}
            秒
          </label>
        )}
        {selection && <small>{movie ? '视频追加到片尾' : '声音默认从片头开始'}，单加字幕默认保留原时码</small>}
      </div>
      {!movie && !length && <small className="studio-warn">此剪辑还没有画面。可先加入声音，添加画面后再预览和加字幕。</small>}
      <fieldset className="speech-row" disabled={pending || invalid || blocked}>
        {selection ? (
          <>
            <button type="button" className="btn" onClick={() => void apply('captions')}>
              添加字幕
            </button>
            <button type="button" className="btn" onClick={() => void apply('cut')}>
              剪入时间线
            </button>
            <button type="button" className="btn" onClick={() => void apply('both')}>
              剪入并加字幕
            </button>
          </>
        ) : (
          <button type="button" className="btn" onClick={() => void apply('cut')}>
            {replace ? '替换对白' : '加入对白轨'}
          </button>
        )}
      </fieldset>
      {(invalid || error) && <small role="alert">{invalid ? '素材、剪辑或连接已更改，请重新打开工具箱' : error}</small>}
      {(pending || notice) && <small role="status">{pending ? '正在保存剪辑…' : notice}</small>}
    </section>
  )
}
