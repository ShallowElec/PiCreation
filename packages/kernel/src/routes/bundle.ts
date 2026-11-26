import { rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  BUNDLE_EXTENSION,
  bundleOf,
  hasModel,
  neededModels,
  receiveUpload,
  saveBundle,
  unpackBundle,
  uploadPath,
  usedPlugins,
  writeBundle,
} from '../bundle'
import { freeName } from '../delivery'
import type { KernelParts } from '../parts'
import type { bundleCalls } from '../shared/calls/bundle'
import { cleanName, day } from '../shared/delivery'
import { IMAGE } from '../shared/image'
import { KernelError, type Handlers } from '../shared/rpc'
import type { PreparedDownloads } from './delivery'

/** Where uploads to `POST /projects/import` wait to be imported. */
const uploadsOf = (dataDir: string): string => join(dataDir, 'uploads')

export function bundleRoutes(parts: KernelParts, prepared: PreparedDownloads): Handlers<typeof bundleCalls> {
  const { version, dataDir, current, workspace, backends, library, contributions, plugins, openProject } = parts

  async function unpack(archive: string) {
    const { dir, name, document, manifest } = await unpackBundle(archive, workspace.projects, (base) => workspace.freeName(base))
    await openProject(dir, name)
    const info = backends.info()
    const found = plugins.info().plugins
    return {
      dir,
      name,
      pictures: Object.values(document.nodes).filter((n) => n.type === IMAGE).length,
      models: manifest.models.map((m) => ({ ...m, present: hasModel(m, info, library.list()) })),
      plugins: manifest.plugins.map((p) => ({ ...p, installed: found.some((f) => f.id === p.id) })),
    }
  }

  return {
    async exportProject({ folder }) {
      const s = current()
      // What is bundled is project.json as saved, so the last change must be in it.
      await s.project.save(s.bus.document)
      const info = backends.info()
      const bundle = await bundleOf({
        dir: s.project.dir,
        app: version,
        assetPath: (id) => s.project.assetPath(id),
        models: neededModels(s.bus.document, info, library.list()),
        plugins: usedPlugins(s.bus.document, info, {
          nodeTypes: contributions.list('nodeTypes'),
          backends: contributions.list('backends', { enabled: true }),
        }),
      })
      const base = `${s.project.name} ${day(new Date())}`
      if (folder !== undefined) {
        const path = join(folder, `${await freeName(folder, base, BUNDLE_EXTENSION)}.${BUNDLE_EXTENSION}`)
        await saveBundle(bundle, path)
        return { path }
      }
      const name = `${cleanName(base)}.${BUNDLE_EXTENSION}`
      // Not application/zip: Safari unpacks a zip it downloads, and the user would get a folder instead of the file.
      const id = prepared.add({ name, type: 'application/octet-stream', send: (write) => writeBundle(bundle, write) })
      return { download: `/export/${id}/${encodeURIComponent(name)}` }
    },
    async importProject(source) {
      if ('path' in source) return unpack(source.path)
      const path = uploadPath(uploadsOf(dataDir), source.upload)
      const there = await stat(path).then(
        () => true,
        (error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
          throw error
        },
      )
      if (!there) throw new KernelError('not-found', '上传的项目包已经不在了，请重新上传')
      try {
        return await unpack(path)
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
