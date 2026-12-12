/**
 * Folders on the kernel's machine, for picking paths in a page that has no native dialog, such as a browser on another
 * machine. Any folder the kernel's user can read is listed: whoever holds the token is the owner, and could do as much
 * through the plugins they install. A person on a server is kept to their own folder (`jailed`), which is where their
 * trail starts, as 我的文件夹: the folders above it would only show how the server is laid out, and open nothing.
 */
import { access, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { PERSON_FILES } from './secrets'
import type { Folder, FolderEntry, Place } from './shared/api'
import { OWN_FOLDER } from './shared/calls/files'

/** The folder at `path`; with `root`, a folder `path` is inside of, its trail starts there. */
export async function listFolder(path: string, root?: string): Promise<Folder> {
  const dir = resolve(path)
  // What the server keeps at the top of a person's folder is no file of theirs, and `jailed` would refuse it.
  const kept: readonly string[] = dir === root ? Object.values(PERSON_FILES) : []
  const names = (await readdir(dir)).filter((name) => !kept.includes(name))
  // Links count as what they point to; what cannot be looked at (a dangling link, no permission) cannot be picked either.
  const entries = await Promise.all(
    names.map((name) => {
      const path = join(dir, name)
      return stat(path).then(
        (s): FolderEntry => (s.isDirectory() ? { name, path, kind: 'folder' } : { name, path, kind: 'file', size: s.size }),
        () => null,
      )
    }),
  )
  const trail: Place[] = []
  for (let at = dir; ; at = dirname(at)) {
    if (at === root) {
      trail.unshift({ name: OWN_FOLDER, path: at })
      break
    }
    // The top of a drive has no name of its own: C: on Windows; the root is named as in folderRoots.
    trail.unshift({ name: basename(at) || (at === '/' ? '根目录' : at.replace(/\\$/, '')), path: at })
    if (dirname(at) === at) break
  }
  return {
    path: dir,
    trail,
    entries: entries
      .filter((e): e is FolderEntry => e !== null)
      .sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'folder' ? -1 : 1)),
  }
}

/** The home folder, the projects folder, then each drive on Windows or the file system's root elsewhere. */
export async function folderRoots(projects: string): Promise<Place[]> {
  const roots = [
    { name: '主文件夹', path: homedir() },
    { name: '项目', path: projects },
  ]
  if (process.platform !== 'win32') return [...roots, { name: '根目录', path: '/' }]
  const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map((l) => `${l}:\\`)
  const there = await Promise.all(
    letters.map((path) =>
      access(path).then(
        () => true,
        () => false,
      ),
    ),
  )
  return [...roots, ...letters.filter((_, i) => there[i]).map((path) => ({ name: path.slice(0, 2), path }))]
}
