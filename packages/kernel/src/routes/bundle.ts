import { rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { ProjectDocument } from '@picreation/core'
import { accountOf } from '../auth'
import { bundleOf, hasModel, neededModels, receiveUpload, saveBundle, unpackBundle, uploadPath, usedPlugins, writeBundle } from '../bundle'
import { freeName } from '../delivery'
import { jailed } from '../jail'
import type { KernelParts } from '../parts'
import { refuseFolderGone, type Project } from '../project'
import type { ImportReport } from '../shared/api'
import { BUNDLE_EXTENSION, type bundleCalls } from '../shared/calls/bundle'
import { cleanName, day } from '../shared/delivery'
import { IMAGE } from '../shared/image'
import { KernelError, type CallContext, type Handlers } from '../shared/rpc'
import type { PreparedDownloads } from './delivery'

/** Where uploads to `POST /projects/import` wait to be imported. */
const uploadsOf = (dataDir: string): string => join(dataDir, 'uploads')

/**
 * Unpacks the bundle at `archive` into a project of its own and opens it, as `by` asked. Reads `archive` as given:
 * `importProject` jails a path a page sends first; the kernel's own sample board is not the person's to be jailed to.
 * The project goes into `by`'s own projects folder: on a server this kernel's is its project's owner's, which a person
 * the project is shared with may not write to, and whose projects the new one would be listed and charged as.
 */
export async function unpackProject(
  {
    workspace,
    persons,
    projects,
    openProject,
    backends,
    plugins,
    library,
  }: Pick<KernelParts, 'workspace' | 'persons' | 'projects' | 'openProject' | 'backends' | 'plugins' | 'library'>,
  archive: string,
  by: CallContext,
): Promise<ImportReport> {
  const account = accountOf(by.principal)
  const root = by.principal?.root
  const folder = await jailed(by.principal, workspace.projectsOf(persons.get(account), root))
  await refuseFolderGone(folder, await jailed(by.principal, workspace.ownOf(root)))
  const { dir, name, document, manifest } = await unpackBundle(archive, folder, (base) => projects.freeName(base, folder, account))
  const opened = await openProject(dir, name, by)
  const info = backends.info(account)
  const found = plugins.info().plugins
  return {
    dir,
    name,
    pictures: Object.values(document.nodes).filter((n) => n.type === IMAGE).length,
    models: manifest.models.map((m) => ({ ...m, present: hasModel(m, info, library.list()) })),
    plugins: manifest.plugins.map((p) => ({ ...p, installed: found.some((f) => f.id === p.id) })),
    ...opened,
  }
}

export function bundleRoutes(parts: KernelParts, prepared: PreparedDownloads): Handlers<typeof bundleCalls> {
  const { version, dataDir, current, projects, backends, library, contributions, steps } = parts

  /** The project in `dir`, the open one without it, and its document as its file has it: a bundle is read from the file. */
  async function saved(dir: string | undefined): Promise<{ project: Project; document: ProjectDocument }> {
    if (dir !== undefined && !projects.isOpen(dir)) {
      const project = await projects.other(dir, version)
      return { project, document: project.document }
    }
    const s = current()
    // The ledger too, as what a run or a paste just put down may still be on its way to the file.
    await Promise.all([s.project.save(s.bus.document), s.ledger.saved()])
    return { project: s.project, document: s.bus.document }
  }

  const unpack = (archive: string, by: CallContext) => unpackProject(parts, archive, by)

  return {
    async exportProject(given, ctx) {
      const folder = given.folder === undefined ? undefined : await jailed(ctx.principal, given.folder)
      const { project, document } = await saved(given.dir === undefined ? undefined : await jailed(ctx.principal, given.dir, true))
      const info = backends.info(accountOf(ctx.principal))
      const bundle = await bundleOf({
        dir: project.dir,
        app: version,
        assetPath: (id) => project.assetPath(id),
        models: neededModels(document, info, library.list()),
        plugins: usedPlugins(document, info, {
          nodeTypes: contributions.list('nodeTypes'),
          backends: contributions.list('backends', { enabled: true }),
        }),
        fields: (kind) => steps.contribution(kind),
      })
      const base = `${project.name} ${day(new Date())}`
      if (folder !== undefined) {
        const path = join(folder, `${await freeName(folder, base, BUNDLE_EXTENSION)}.${BUNDLE_EXTENSION}`)
        await saveBundle(bundle, path)
        return { path }
      }
      const name = `${cleanName(base)}.${BUNDLE_EXTENSION}`
      // Not application/zip: Safari unpacks a zip it downloads, and the user would get a folder instead of the file.
      return { download: prepared.add({ name, type: 'application/octet-stream', send: (write) => writeBundle(bundle, write) }) }
    },
    async importProject(source, ctx) {
      if ('path' in source) return unpack(await jailed(ctx.principal, source.path), ctx)
      const path = uploadPath(uploadsOf(dataDir), source.upload)
      const there = await stat(path).then(
        () => true,
        (error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
          throw error
        },
      )
      if (!there) throw new KernelError('not-found', '上传的项目文件已经不在了，请重新上传')
      try {
        return await unpack(path, ctx)
      } finally {
        await rm(path, { force: true })
      }
    },
  }
}

/** Keeps a bundle for `importProject`, answering its upload id. Not a call: the bundle arrives as the body of `POST /projects/import`. */
export function uploadProject({ dataDir }: KernelParts): (body: AsyncIterable<Uint8Array>) => Promise<string> {
  return (body) => receiveUpload(uploadsOf(dataDir), body)
}
