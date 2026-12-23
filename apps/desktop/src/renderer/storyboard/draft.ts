import type { ProjectDocument } from '@picreation/core'
import { IMAGE } from '@picreation/kernel/shared/image'
import { activeEpisode, filmId, readFilm, replaceEpisode } from '@picreation/kernel/shared/film'
import type { StoryDraft, StoryShot } from '@picreation/kernel/shared/story'
import { useCallback, useMemo } from 'react'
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

function links(doc: ProjectDocument): Map<string, string> {
  const map = new Map<string, string>()
  for (const node of Object.values(doc.nodes)) {
    const id = node.params['shotId']
    if (node.type === IMAGE && typeof id === 'string' && !map.has(id)) map.set(id, node.id)
  }
  return map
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
    const existing = links(doc)
    const shots = story.shots.flatMap((shot, i) =>
      existing.has(shot.id) ? [] : [{ ...shot, number: shot.number.trim() || String(i + 1) }],
    )
    if (!shots.length && story.shots.length) throw new Error('镜头已在画布上')
    return applyShots(store, { ...story, script: shots.length === story.shots.length ? story.script : '', shots }, at)
  }
  const byShot = useMemo(() => links(doc), [doc])
  return {
    film,
    plan,
    /** Whether the page cannot read the script, which then takes no edit. */
    closed: closed.has(filmId('story', id)),
    change,
    flush,
    apply,
    linked: (shot: string) => byShot.get(shot),
  }
}
