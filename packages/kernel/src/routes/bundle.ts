import { rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { ProjectDocument } from '@picreation/core'
import { accountOf } from '../auth'
import { bundleOf, hasModel, neededModels, receiveUpload, saveBundle, unpackBundle, uploadPath, usedPlugins, writeBundle } from '../bundle'
import { freeName } from '../delivery'
import { jailed } from '../jail'
import { KeptRuns, lacks } from '../keptRuns'
import type { KernelParts } from '../parts'
import { refuseFolderGone, type Project } from '../project'
import type { ImportReport } from '../shared/api'
import { BUNDLE_EXTENSION, type bundleCalls } from '../shared/calls/bundle'
import { cleanName, day } from '../shared/delivery'
import { IMAGE } from '../shared/image'
import { KernelError, type CallContext, type Handlers } from '../shared/rpc'
import type { PreparedDownloads } from './delivery'

/** What `exportProject` answers: where on the kernel's machine the file is, or where it is downloaded from. */
type Exported = { path?: string; download?: string }

type UnpackParts = Pick<
  KernelParts,
  'workspace' | 'persons' | 'projects' | 'unfinished' | 'leave' | 'openProject' | 'backends' | 'plugins' | 'library' | 'gateway' | 'logs'
>

/** Where uploads to `POST /projects/import` wait to be imported. */
const uploadsOf = (dataDir: string): string => join(dataDir, 'uploads')

/**
 * Unpacks the bundle at `archive` into a project of its own and opens it, as `by` asked. Reads `archive` as given:
 * `importProject` jails a path a page sends first; the kernel's own sample board is not the person's to be jailed to.
 * The project goes into `by`'s own projects folder: on a server this kernel's is its project's owner's, which a person
 * the project is shared with may not write to, and whose projects the new one would be listed and charged as.
 */
export async function unpackProject(
  { workspace, persons, projects, unfinished, leave, openProject, backends, plugins, library, gateway, logs }: UnpackParts,
  archive: string,
  by: CallContext,
): Promise<ImportReport> {
  const account = accountOf(by.principal)
  const root = by.principal?.root
  const folder = await jailed(by.principal, workspace.projectsOf(persons.get(account), root))
  await refuseFolderGone(folder, await jailed(by.principal, workspace.ownOf(root)))
  const leaving = await leave(by)
  const { dir, name, document, manifest } = await unfinished.in(folder, (temp) =>
    unpackBundle(archive, temp, folder, (base) => projects.freeName(base, folder, account)),
  )
  const opened = await projects
    .newIn(dir)
    .then(() => openProject(dir, name, by, leaving))
    .catch(async (error: unknown) => {
      // Imported once more, it is to be the only copy. One that is open by now stays, as only what follows failed, and so
      // does one on a server, whose gateway may have it on its list.
      if (!gateway && !(await projects.isOpen(dir)))
        await rm(dir, { recursive: true, force: true }).catch((left: unknown) =>
          logs.add('kernel', 'warn', `could not remove ${dir}: ${String(left)}`),
        )
      throw error
    })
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

export function bundleRoutes(
  parts: UnpackParts & Pick<KernelParts, 'version' | 'dataDir' | 'current' | 'contributions' | 'steps'>,
  prepared: PreparedDownloads,
): Handlers<typeof bundleCalls> {
  const { version, dataDir, current, projects, unfinished, backends, library, contributions, steps, logs } = parts

  /** The project in `dir`, and its document as its file has it: a bundle is read from the file. */
  async function saved(dir: string): Promise<{ project: Project; document: ProjectDocument }> {
    if (!(await projects.isOpen(dir))) {
      const project = await projects.other(dir, version)
      const kept = await KeptRuns.read(KeptRuns.fileOf(dataDir, project.dir), (error) =>
        logs.add(
          'kernel',
          'warn',
          `could not read a run kept for ${project.dir}: ${error instanceof Error ? error.message : String(error)}`,
        ),
      )
      // Only opening the project puts back what a run made that its file does not have, and the copy would be without it.
      if (kept.finished().some((made) => lacks(project.document, made)))
        throw new KernelError('refused', '这个项目有生成结果还没有保存：打开项目后再导出')
      return { project, document: project.document }
    }
    const s = current()
    // The ledger too, as what a run or a paste just put down may still be on its way to the file.
    await Promise.all([s.project.save(s.bus.document), s.ledger.saved()])
    return { project: s.project, document: s.bus.document }
  }

  const unpack = (archive: string, by: CallContext) => unpackProject(parts, archive, by)

  async function pack(given: { folder?: string; dir?: string }, ctx: CallContext): Promise<Exported> {
    const folder = given.folder === undefined ? undefined : await jailed(ctx.principal, given.folder)
    const dir = given.dir === undefined ? current().project.dir : await jailed(ctx.principal, given.dir, true)
    return projects.exporting(dir, async () => {
      const { project, document } = await saved(dir)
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
        await unfinished.in(folder, (temp) => saveBundle(bundle, temp, path))
        return { path }
      }
      const name = `${cleanName(base)}.${BUNDLE_EXTENSION}`
      // Not application/zip: Safari unpacks a zip it downloads, and the user would get a folder instead of the file.
      const send = (write: (chunk: Uint8Array) => Promise<void>) => projects.exporting(dir, () => writeBundle(bundle, write))
      return { download: prepared.add({ name, type: 'application/octet-stream', send }) }
    })
  }

  /** What each export with a `job` answers. They stay as long as the kernel runs: each is one a person asked for. */
  const jobs = new Map<string, Promise<Exported>>()

  return {
    exportProject({ job = '', ...given }, ctx) {
      const packed = jobs.get(job) ?? pack(given, ctx)
      if (job) jobs.set(job, packed)
      return packed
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
export function uploadProject({ dataDir }: Pick<KernelParts, 'dataDir'>): (body: AsyncIterable<Uint8Array>) => Promise<string> {
  return (body) => receiveUpload(uploadsOf(dataDir), body)
}
