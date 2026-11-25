import { createHash, randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { codec } from './codec'
import { KeptRuns } from './keptRuns'
import type { KernelParts } from './parts'
import { Project } from './project'
import { Session } from './session'
import { defaultRecipe, readImage } from './shared/image'

/**
 * Opens the project in `dir` as a session wired to the kernel's backends, log and events, with the runs kept from its
 * last time resumed. `previous` closes only once the project has opened, so a project that cannot open leaves it be.
 */
export async function openSession(parts: KernelParts, dir: string, name: string, previous: Session | null): Promise<Session> {
  const { dataDir, version, backends, logs, emit } = parts
  const project = await Project.open(dir, name, version)
  const keptFile = join(dataDir, 'runs', `${createHash('sha256').update(dir).digest('hex').slice(0, 16)}.json`)
  await mkdir(join(dataDir, 'runs'), { recursive: true })
  const kept = await KeptRuns.open(keptFile, (error) =>
    logs.add('kernel', 'warn', `gave up the runs kept for ${dir}: ${error instanceof Error ? error.message : String(error)}`),
  )
  await previous?.close()
  /** The pictures whose failure is in the log already, so each failure is logged once. */
  let failed = new Set<string>()
  const session: Session = new Session(
    project,
    {
      runner: (assetPath) => backends.runner(assetPath, codec),
      check: (job, assetPath) => backends.check(job, assetPath),
      checkEdit: (recipe, step, size) => backends.checkEdit(recipe, step, size),
      newRecipe: () => defaultRecipe(parts.settings(), backends.info()),
    },
    {
      update: (update) => emit('update', update),
      runs: (runs) => {
        for (const r of runs) {
          if (r.state !== 'failed' || failed.has(r.node)) continue
          const picture = readImage(session.bus.document.nodes[r.node])?.name || r.node
          logs.add('kernel', 'error', `run of "${picture}" failed: ${r.message}`)
        }
        failed = new Set(runs.flatMap((r) => (r.state === 'failed' ? [r.node] : [])))
        emit('runs', runs)
      },
      error: (error) => {
        logs.add('kernel', 'error', `could not save the project: ${error instanceof Error ? error.message : String(error)}`)
        emit('error', `没能保存项目：${error instanceof Error ? error.message : String(error)}`)
      },
    },
    randomUUID,
    kept,
  )
  session.resume()
  return session
}
