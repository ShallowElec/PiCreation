import { defineCommand } from '@picreation/core'
import { filmPlace, type FilmEdit } from '@picreation/kernel/shared/film'
import { anyArgs } from '../fakeProject'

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
