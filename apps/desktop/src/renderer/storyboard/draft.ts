import { activeEpisode, filmId, readFilm, replaceEpisode } from '@picreation/kernel/shared/film'
import { cardOfShot } from '@picreation/kernel/shared/shots'
import { storyShot, type Shot } from '@picreation/kernel/shared/shotTable'
import type { StoryDraft, StoryShot } from '@picreation/kernel/shared/story'
import { shotDisplayNumber } from '@picreation/kernel/shared/storyboard'
import { useCallback } from 'react'
import { randomId } from '../bridge'
import type { Point } from '../canvas/camera'
import { useFilm } from '../film/project'
import type { Store } from '../store'
import { applyShots } from './apply'

export type { StoryDraft, StoryShot }

export function newShot(fields: Partial<Shot> = {}): StoryShot {
  return storyShot(randomId(), fields)
}

/** The script and shots of the episode open on this page, and the film they are of, edited through the film's one writer. */
export function useStory(store: Store) {
  const { film, doc, closed, change: edit, flush } = useFilm(store)
  const episode = activeEpisode(film)
  const { id, story: plan } = episode
  /** Takes the plan made of the one shown, or what to make of the plan as it is now. */
  const change = useCallback(
    (next: StoryDraft | ((current: StoryDraft) => StoryDraft)): void => {
      if (typeof next !== 'function') return void edit(replaceEpisode(film, { ...episode, story: next }))
      void edit((now) => {
        const open = now.episodes.find((e) => e.id === id)
        return open ? replaceEpisode(now, { ...open, story: next(open.story) }) : now
      })
    },
    [edit, film, episode, id],
  )
  const apply = async (at: Point) => {
    const { here } = store.operation()
    if (!(await flush())) throw new Error('保存失败，未添加到画布')
    if (!here()) throw new Error('项目或页面已切换')
    const { doc } = store.state
    const saved = readFilm(doc.nodes).film.episodes.find((e) => e.id === id)
    if (!saved) throw new Error('剧集已删除')
    const { story } = saved
    const shots = story.shots.flatMap((shot, i) => (cardOfShot(doc, shot.id) ? [] : [{ ...shot, number: shotDisplayNumber(shot, i) }]))
    if (!shots.length && story.shots.length) throw new Error('镜头已在画布上')
    return applyShots(store, { ...story, script: shots.length === story.shots.length ? story.script : '', shots }, at)
  }
  return {
    film,
    plan,
    /** Whether the page cannot read the script, which then takes no edit. */
    closed: closed.has(filmId('story', id)),
    change,
    flush,
    apply,
    linked: (shot: string) => cardOfShot(doc, shot),
  }
}
