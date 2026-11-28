import { libraryModels, queryModels } from '../modelQuery'
import type { KernelParts } from '../parts'
import type { modelsCalls } from '../shared/calls/models'
import { KernelError, type Handlers } from '../shared/rpc'

export function modelsRoutes({ library, backends, queue, updates }: KernelParts): Handlers<typeof modelsCalls> {
  const models = () =>
    libraryModels({
      entries: library.list(),
      about: (id) => library.about(id),
      info: backends.info(),
      libraries: backends.libraries(),
      incoming: queue.incoming(library.dir),
      updates: updates.current(),
    })
  return {
    queryModels: (query) => queryModels(models(), query, library.state().folders),
    importModels: (paths) => library.import(paths),
    forgetModels: (path) => library.forget(path),
    removeModels: (ids, options) => library.remove(ids, options?.files === true),
    moveModels: (ids, folder) => library.move(ids, folder),
    refreshModels: async (ids) => {
      await library.refresh(ids)
      await updates.check()
    },
    favouriteModels: (ids, on) => {
      // A platform's model is not in the library, which keeps the mark of any id it is given.
      const listed = new Set(models().map((m) => m.id))
      const unknown = ids.find((id) => !listed.has(id))
      if (unknown !== undefined) throw new KernelError('not-found', '模型库中没有这个模型')
      return library.favourite(ids, on)
    },
    setModelType: (id, type) => library.setType(id, type),
    setModelCard: (id, card) => library.setCard(id, card),
    rescanModels: (tools) => library.rescan(tools === true),
  }
}
