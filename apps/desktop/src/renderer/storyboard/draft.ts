import { activeEpisode, filmId, readFilm, replaceEpisode } from '@picreation/kernel/shared/film'
import { cardOfShot } from '@picreation/kernel/shared/shots'
import type { StoryDraft, StoryShot } from '@picreation/kernel/shared/story'
import { useCallback } from 'react'
import { randomId } from '../bridge'
import type { Point } from '../canvas/camera'
import { useFilm } from '../film/project'
import { useStore, type Store } from '../store'
import { applyShots } from './apply'
import { emptyShot, type Shot } from './plan'

export type { StoryDraft, StoryShot }

export function newShot(fields: Partial<Shot> = {}): StoryShot {
  return { ...emptyShot(''), ...fields, id: randomId(), imageIds: [] }
}

/** The script and shots of the episode open on this page, and the film they are of, edited through the film's one writer. */
export function useStory(store: Store) {
  const { film, closed, change: edit, flush } = useFilm(store)
  const doc = useStore(store, (s) => s.doc)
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
    const { documentId } = store.state
    if (!(await flush())) throw new Error('保存失败，未添加到画布')
    if (documentId !== store.state.documentId) throw new Error('项目已切换')
    const { doc } = store.state
    const { story } = readFilm(doc.nodes).film.episodes.find((e) => e.id === id) ?? { story: plan }
    const shots = story.shots.flatMap((shot, i) =>
      cardOfShot(doc, shot.id) ? [] : [{ ...shot, number: shot.number.trim() || String(i + 1) }],
    )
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
