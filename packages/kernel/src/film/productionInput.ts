import { randomUUID } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, relative, sep } from 'node:path'
import type { ProjectDocument } from '@picreation/core'
import type { Cost } from '@picreation/plugin-api'
import type { KernelParts } from '../parts'
import { resolveAsset } from '../routes/film'
import type { Session } from '../session'
import type { BackendInfo } from '../shared/api'
import type { MediaEntry } from '../shared/filmCreation'
import { creationMedia } from '../shared/creationMedia'
import { readFilm, type Episode, type Film } from '../shared/film'
import type { Offering } from '../shared/image'
import { KernelError } from '../shared/rpc'
import type { Cut, FilmSource } from '../shared/timeline'
import type { HandoffResult } from '../shared/workprint'
import type { FinishInput } from './finish'
import type { FilmWork } from './jobs'

export interface ProductionInput extends FinishInput {
  doc: ProjectDocument
  film: Film
  offering: Offering
  backend?: BackendInfo
  media(): MediaEntry[]
  newId(): string
  progress(fraction: number): void
  models: string
  local: boolean
  put(path: string, origins: string[]): Promise<string>
  deliver(name: string, mime: string, write: (send: (chunk: Uint8Array) => Promise<void>) => Promise<void>): Promise<HandoffResult>
  label?: string
  generate?(id: string, cap: Cost): Promise<{ source: FilmSource; spent: Cost[] }>
}

/** Resolve the snapshot once. Derivatives stay independent of preview proxies and cannot refer to host files. */
export function productionInput(
  parts: KernelParts,
  session: Session,
  account: string,
  episode: Episode,
  cut: Cut,
  job: FilmWork & Pick<FinishInput, 'dir' | 'runtime' | 'room'>,
  local: boolean,
  delivery?: Pick<ProductionInput, 'deliver' | 'label' | 'media'>,
): ProductionInput {
  const doc = session.bus.document
  const { film } = readFilm(doc.nodes)
  const offering = parts.backends.info(account)
  let media: MediaEntry[] | undefined
  const check = () => {
    job.signal.throwIfAborted()
    if (parts.current() !== session) throw new KernelError('conflict', '项目已切换，请重新制作')
  }
  return {
    ...job,
    doc,
    film,
    episode,
    cut,
    entities: film.entities,
    offering,
    backend: offering,
    local,
    models: parts.library.dir,
    newId: randomUUID,
    media: () => (media ??= creationMedia(doc, film, offering)),
    resolve: resolveAsset(session),
    async put(file, origins) {
      check()
      const [folder, actual, stat] = await Promise.all([realpath(job.dir), realpath(file), lstat(file)])
      const name = relative(folder, actual)
      if (!stat.isFile() || stat.nlink !== 1 || !stat.size || isAbsolute(name) || name.split(sep)[0] === '..')
        throw new KernelError('invalid', '制作结果必须来自本次任务的临时目录')
      await job.room(stat.size)
      const label = await session.labelOf(origins)
      check()
      return session.project.putFile(actual, label)
    },
    async deliver() {
      throw new KernelError('refused', '请从文件面板选择交付内容')
    },
    ...delivery,
  }
}
