import { shotAt } from '@picreation/kernel/shared/shotPlaces'
import { shotDisplayNumber } from '@picreation/kernel/shared/storyboard'
import { goTo } from '../../pages'
import { useStore, type Store } from '../../store'

/** Which shot of a storyboard a card shows, by its number there now; pressed, it goes to that shot. */
export function ShotBadge({ store, shot }: { store: Store; shot: string | undefined }) {
  const number = useStore(store, ({ doc }) => {
    const place = shot === undefined ? undefined : shotAt(doc.nodes, shot)
    return (
      place &&
      shotDisplayNumber(
        place.shot,
        place.episode.story.shots.findIndex(({ id }) => id === shot),
      )
    )
  })
  if (shot === undefined || number === undefined) return null
  return (
    <button className="card2d-tag card2d-shot" aria-label={`在分镜中查看镜头 ${number}`} onClick={() => goToShot(store, shot)}>
      分镜 {number}
    </button>
  )
}

/** Opens the storyboard the shot is in, which can be another episode's than the one open. */
function goToShot(store: Store, shot: string): void {
  const place = shotAt(store.state.doc.nodes, shot)
  if (!place) return
  store.set({ opened: { ...store.state.opened, episode: place.episode.id } })
  goTo(store, { workspace: 'board', shot })
}
