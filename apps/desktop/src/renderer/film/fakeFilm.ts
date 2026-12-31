import { defineCommand } from '@picreation/core'
import { filmEdit, filmPlace, readFilm, type FilmEdit } from '@picreation/kernel/shared/film'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import { anyArgs, type openProject } from '../fakeProject'

export const saveFilm = defineCommand({
  id: 'film.save',
  title: '编辑影片',
  effect: 'edit',
  about: { plumbing: 'a test' },
  args: anyArgs<FilmEdit>(),
  run(tx, { put, remove }) {
    for (const { id, params } of put) tx.put('nodes', { id, type: filmPlace(id)!.type, position: { x: 0, y: 0 }, params })
    for (const id of remove) tx.remove('nodes', id)
  },
})

const recipe = defaultRecipe(
  { model: 'moss', tier: 'high', width: 1024, height: 1024, count: 1 },
  { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] },
)

/** A picture `asset`, or with `duration` a video, that the card of shot `shotId`, or one of none, has finished. */
export const finishPicture = defineCommand({
  id: 'picture.finish',
  title: '生成图片',
  effect: 'edit',
  about: { plumbing: 'a test' },
  args: anyArgs<{ asset: string; shotId?: string; duration?: number }>(),
  run(tx, { asset, shotId, duration }) {
    const params = {
      name: '新图',
      recipe,
      results: [{ asset, width: 1280, height: 720, ...(duration && { kind: 'video', duration }) }],
      current: 0,
      size: 256,
      ...(shotId && { shotId }),
    }
    tx.put('nodes', { id: `card-${shotId ?? asset}`, type: IMAGE, position: { x: 0, y: 0 }, params })
  },
})

/** Someone else changes the film, though nothing that its cuts play. */
export function changeFilm({ nodes, others }: Pick<ReturnType<typeof openProject>, 'nodes' | 'others'>): void {
  const { film } = readFilm(nodes())
  others('film.save', filmEdit(film, { ...film, preferences: [{ id: 'calm', kind: 'look', text: '少用推镜' }] }, nodes(), 1))
}
