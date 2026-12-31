/** The journal belongs to the kernel, never to an imported project or to the model. */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { ProjectDocument } from '@picreation/core'
import { z } from 'zod'
import { writeAtomic } from '../project'
import { privateProjectFolder } from '../projectFiles'
import type { Session } from '../session'
import { sumCosts } from '../shared/image'
import { KernelError } from '../shared/rpc'
import { costSchema } from '../shared/steps'
import { batchPlanSchema, type BatchPlan } from '../shared/studioBatch'
import type { GenerationCheckpoint } from './studioGeneration'

const key = z.string().min(1)
const checkpoint: z.ZodType<GenerationCheckpoint> = z.strictObject({
  node: key,
  run: key,
  fingerprint: key,
  cost: z.array(costSchema),
  phase: z.enum(['prepared', 'queued']),
})
const task = z.strictObject({ cutId: key, shot: key.optional(), fingerprint: key.optional(), node: key.optional() })
const receipt = z.strictObject({ after: key, result: z.string(), spent: z.array(costSchema), node: key.optional() })
const journalSchema = z
  .strictObject({
    version: z.literal(1),
    plan: batchPlanSchema,
    base: key,
    mark: z.boolean(),
    tasks: z.array(task),
    /** A project save can reach disk one instruction before its journal acknowledgement. */
    intent: receipt.optional(),
    /** Remain even after abandonment, so a new plan for the same shot can recover rather than submit again. */
    outstanding: z.array(z.strictObject({ shot: key, request: checkpoint })),
  })
  .refine(({ tasks, plan }) => tasks.length === plan.steps.length)

export type BatchJournal = z.infer<typeof journalSchema>
export type BatchTask = z.infer<typeof task>
export type BatchReceipt = z.infer<typeof receipt>

export const staleBatch = () => new KernelError('conflict', '项目、剪辑或生成设置已更改，请结束原计划并重新预览')

// Node records are immutable. Streaming their digests avoids serializing all the project's media histories at every checkpoint.
const digests = new WeakMap<object, string>()
export function batchStamp(doc: ProjectDocument, isolated?: string): string {
  const hash = createHash('sha256')
  const include = (record: object, fields: () => unknown) => {
    let value = digests.get(record)
    if (!value) {
      value = createHash('sha256').update(JSON.stringify(fields())).digest('hex')
      digests.set(record, value)
    }
    hash.update(value)
  }
  for (const node of Object.values(doc.nodes)) {
    if (node.id !== isolated) include(node, () => [node.id, node.type, node.params])
  }
  for (const edge of Object.values(doc.edges)) {
    if (edge.to.node !== isolated) include(edge, () => [edge.id, edge.from.node, edge.from.port, edge.to.node, edge.to.port])
  }
  return hash.digest('hex')
}

export const nextStep = (plan: BatchPlan) => plan.steps.findIndex((step) => step.state !== 'done')
export const requestOf = (journal: BatchJournal, task: BatchTask) => journal.outstanding.find((entry) => entry.shot === task.shot)?.request

/** Only the single, newly created request card and its copied input edges can change outside the batch's own saves. */
export function checkBatch(journal: BatchJournal, session: Session) {
  const task = journal.tasks[nextStep(journal.plan)]
  const isolated = task && requestOf(journal, task)?.node
  const { document, rev } = session.bus
  if (rev !== journal.plan.rev && !isolated) throw staleBatch()
  if (batchStamp(document, isolated) !== journal.base && (!isolated || batchStamp(document) !== journal.base)) throw staleBatch()
}

export function acknowledge(journal: BatchJournal, rev: number, done: BatchReceipt) {
  const { plan } = journal
  const i = nextStep(plan)
  const task = journal.tasks[i]!
  const step = plan.steps[i]!
  step.state = 'done'
  step.result = done.result
  step.progress = 1
  if (done.node) {
    task.node = done.node
    journal.outstanding = journal.outstanding.filter((entry) => entry.shot !== task.shot)
  }
  plan.spent = sumCosts([...plan.spent, ...done.spent])
  plan.rev = rev
  journal.base = done.after
  delete journal.intent
  if (i === plan.steps.length - 1) plan.state = 'done'
}

export function pauseBatch(plan: BatchPlan, message: string, cancelled = false) {
  const step = plan.steps[nextStep(plan)]
  if (!step) return
  step.state = 'pending'
  delete step.progress
  plan.confirmation = randomUUID()
  plan.state = cancelled ? 'cancelled' : 'paused'
  plan.error = message
}

export async function journalFile(dataDir: string, project: string, account: string): Promise<string> {
  const name = createHash('sha256').update(account).digest('hex')
  return join(await privateProjectFolder(dataDir, project), 'studio-batches', `${name}.json`)
}

export async function saveJournal(file: string, journal: BatchJournal) {
  try {
    await writeAtomic(file, JSON.stringify(journal), 0o600)
  } catch (cause) {
    throw new KernelError('unavailable', '无法保存逐集制作进度，请检查磁盘空间和写入权限', { cause })
  }
}

/** Never infer a successful charge from a revision. Only a matching, durable project commit can acknowledge a step. */
export async function reconcile(journal: BatchJournal, session: Session) {
  if (journal.intent && batchStamp(session.bus.document) === journal.intent.after) {
    const reason = await session.unsaved()
    if (reason) throw new KernelError('unavailable', `逐集制作结果尚未保存：${reason}`)
    if (batchStamp(session.bus.document) !== journal.intent.after) throw staleBatch()
    acknowledge(journal, session.bus.rev, journal.intent)
  }
}

export async function restoreJournal(file: string, session: Session): Promise<BatchJournal | undefined> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    return
  }
  let journal: BatchJournal
  try {
    journal = journalSchema.parse(JSON.parse(text))
  } catch (cause) {
    throw new KernelError('unavailable', '逐集制作记录损坏，请先核查项目与平台任务；未重新提交生成', { cause })
  }
  const { plan } = journal
  if (plan.state === 'done' || plan.state === 'cancelled') return journal
  await reconcile(journal, session)
  // A reopened bus has a fresh revision counter. Its contents, not the old number, identify the saved plan.
  plan.rev = session.bus.rev
  pauseBatch(plan, plan.error ?? '项目重新打开，请核对计划并确认继续')
  await saveJournal(file, journal)
  return journal
}
