import type { Session } from '@picreation/kernel/shared/api'
import { emptyFilm, openEpisode, replaceEpisode, type Film } from '@picreation/kernel/shared/film'
import { FILM } from '@picreation/kernel/shared/nodeTypes'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { makePicture } from './assemble'
import { FilmWorkspace } from './FilmWorkspace'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const docOf = (film: Film) => ({ nodes: { [FILM]: { id: FILM, type: FILM, position: { x: 0, y: 0 }, params: film } }, edges: {} })

/** 剪辑 opened at shot `focusShot`, with the shots s1, s3 and s8 cut in, three seconds of each. */
function cutPage(focusShot: string) {
  const [episode] = emptyFilm().episodes
  const clips = ['s1', 's3', 's8'].map((shotId) => ({ ...makePicture(24), shotId }))
  const film = replaceEpisode(emptyFilm(), { ...episode!, cuts: [{ ...episode!.cuts[0]!, clips }] })
  const project = { name: '潮汐来信', dir: '/projects/tide' }
  const session = { project, document: docOf(film), rev: 0, runs: [], principal: { scopes: ['view', 'edit', 'own'] } }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ workspace: 'edit', focusShot })
  const page = mount(<FilmWorkspace store={store} />)
  return { store, page, film, playhead: () => page.tagged('div').find((d) => d.role === 'slider')?.['aria-valuenow'] }
}

it('opens at the shot asked for once, and an episode opened again where its playhead was left', async () => {
  const { store, page, film, playhead } = cutPage('s3')
  const asked = playhead()
  await page.click('下一个切点')
  const other = openEpisode(film, { title: '', script: '', shots: [] }, 'e2', '第 2 集').film
  await page.settle(() => store.set({ doc: docOf(other) }))
  await page.settle(() => store.set({ doc: docOf(film) }))
  expect([asked, playhead()]).toEqual([72, 144])
})

it.each(['画布', '项目'])('hands the shot it was opened at on to %s while nobody moved the playhead', async (way) => {
  const { store, page } = cutPage('s9')
  await page.click(way)
  expect(store.state).toMatchObject({ workspace: 'canvas', focusShot: 's9' })
})
