/** What the kernel's data folder keeps for each project, by the folder the project is in, and what becomes of it as that goes. */
import { createHash } from 'node:crypto'
import { rename, rm } from 'node:fs/promises'
import { join } from 'node:path'

/** What is one file a project and nothing more; its runs (`KeptRuns`) have more beside theirs. */
const KINDS = ['agents', 'questions'] as const

/** The file of `kind` in the data folder `dataDir` for the project in `project`. */
export const projectFile = (dataDir: string, kind: (typeof KINDS)[number] | 'runs', project: string): string =>
  join(dataDir, kind, `${createHash('sha256').update(project).digest('hex').slice(0, 16)}.json`)

/** Gives the project now in `to` what was kept for it in `from`; only for a project not open. */
export async function moveProjectFiles(dataDir: string, from: string, to: string): Promise<void> {
  for (const kind of KINDS)
    await rename(projectFile(dataDir, kind, from), projectFile(dataDir, kind, to)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
}

/** Deletes what was kept for the project that was in `project`, so the next one made there does not go by it. */
export async function dropProjectFiles(dataDir: string, project: string): Promise<void> {
  for (const kind of KINDS) await rm(projectFile(dataDir, kind, project), { force: true })
}
