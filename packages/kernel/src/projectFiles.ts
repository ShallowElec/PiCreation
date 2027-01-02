/** What the kernel's data folder keeps for each project, by the folder the project is in, and what becomes of it as that goes. */
import { createHash } from 'node:crypto'
import { mkdir, readdir, rename, rm, rmdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { lockOnceFree } from './lock'

/** What is one file a project and nothing more; its runs (`KeptRuns`) have more beside theirs. */
const KINDS = ['agents', 'questions'] as const
const key = (project: string) => createHash('sha256').update(project).digest('hex').slice(0, 16)
const privateProjects = (dataDir: string) => join(dataDir, 'project-private')
const privateRoot = (dataDir: string, project: string) => join(privateProjects(dataDir), key(project))

async function identity(project: string) {
  const { dev, ino, birthtimeNs } = await stat(project, { bigint: true })
  return `${dev}-${ino}-${birthtimeNs}`
}

/** The outer folder follows library moves; a different project put there by hand must not inherit the old one's work. */
export async function privateProjectFolder(dataDir: string, project: string): Promise<string> {
  return join(privateRoot(dataDir, project), await identity(project))
}

function missing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== 'ENOENT') throw error
}

async function* directories(dir: string) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(missing)
  for (const entry of entries ?? []) if (entry.isDirectory()) yield join(dir, entry.name)
}

export type AgentFileKind = 'learning' | 'recovery'

/** A first save must not miss another project's records halfway through a library move. */
export const lockPrivateFolders = (dataDir: string) => lockOnceFree(join(dataDir, '.private-folders.lock'))

/** Only when a shared key is absent. Skip unrelated archives, including all the projects' review media. */
export async function* privateAgentFiles(dataDir: string, kind: AgentFileKind) {
  const folder = kind === 'learning' ? 'agent-learning' : 'agent-tasks'
  const suffix = kind === 'learning' ? '.bin' : '.json.request'
  if (kind === 'learning') {
    const personal = await readdir(join(dataDir, folder), { withFileTypes: true }).catch(missing)
    for (const entry of personal ?? []) if (entry.isFile() && entry.name.endsWith(suffix)) yield join(entry.parentPath, entry.name)
  }
  for await (const root of directories(privateProjects(dataDir))) {
    for await (const project of directories(root)) {
      const entries = await readdir(join(project, folder), { recursive: true, withFileTypes: true }).catch(missing)
      for (const entry of entries ?? []) if (entry.isFile() && entry.name.endsWith(suffix)) yield join(entry.parentPath, entry.name)
    }
  }
}

/** The file of `kind` in the data folder `dataDir` for the project in `project`. */
export const projectFile = (dataDir: string, kind: (typeof KINDS)[number] | 'runs', project: string): string =>
  join(dataDir, kind, `${key(project)}.json`)

/** Gives the project now in `to` what was kept for it in `from`; only for a project not open. */
export async function moveProjectFiles(dataDir: string, from: string, to: string): Promise<void> {
  for (const kind of KINDS) await rename(projectFile(dataDir, kind, from), projectFile(dataDir, kind, to)).catch(missing)
  const source = privateRoot(dataDir, from)
  const kept = await readdir(source).catch(missing)
  if (!kept?.length) return
  // Restore calls before the rename, trash and relocation after it. During a cross-volume copy both folders exist.
  const [before, after] = await Promise.all([identity(from).catch(missing), identity(to).catch(missing)])
  const id = before ?? after
  if (!id || !kept.includes(id)) return
  const target = privateRoot(dataDir, to)
  await mkdir(target, { recursive: true, mode: 0o700 })
  const unlock = await lockPrivateFolders(dataDir)
  try {
    await rename(join(source, id), join(target, after ?? id))
    if (kept.length === 1) await rmdir(source)
  } finally {
    await unlock()
  }
}

/** Deletes what was kept for the project that was in `project`, so the next one made there does not go by it. */
export async function dropProjectFiles(dataDir: string, project: string): Promise<void> {
  for (const kind of KINDS) await rm(projectFile(dataDir, kind, project), { force: true })
  await rm(privateRoot(dataDir, project), { recursive: true, force: true })
}
