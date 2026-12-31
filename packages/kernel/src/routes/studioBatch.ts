import { randomUUID } from 'node:crypto'
import { accountOf, namedAccount, refusal, requireScope } from '../auth'
import {
  batchStamp,
  checkBatch,
  journalFile,
  nextStep,
  pauseBatch,
  reconcile,
  requestOf,
  restoreJournal,
  saveJournal,
  staleBatch,
  type BatchJournal,
} from '../film/batchJournal'
import { discloseBatch, disclosureHash, planBatch } from '../film/batchPlan'
import { runBatch } from '../film/studioBatch'
import { batchGenerators } from '../film/studioGeneration'
import type { KernelParts } from '../parts'
import type { ProcessSupervisor } from '../processes'
import type { Session } from '../session'
import type { studioBatchCalls } from '../shared/calls/studioBatch'
import { filmUnderWay } from '../shared/filmExport'
import { KernelError, type CallContext, type Handlers } from '../shared/rpc'
import { batchNeedsRun, type BatchPlan, type BatchSpec, type BatchStatus } from '../shared/studioBatch'
import type { ToolContext } from '../tools/registry'
import { filmService } from './film'

interface Control {
  stop: AbortController
  cancel: boolean
  terms: ReadonlyMap<number, string>
}
interface Book {
  file: string
  journal: BatchJournal | undefined
  writing?: boolean
  running?: { control: Control; done: Promise<BatchPlan> }
  disclosed?: { confirmation: string; terms: ReadonlyMap<number, string>; clients: Set<string> }
}
const busy = () => new KernelError('conflict', '已有逐集制作任务，请先等待或停止该任务')
const permitted = (ctx: CallContext, spec: BatchSpec) => {
  if (batchNeedsRun(spec)) requireScope(ctx.principal, 'run')
}

/** The same saved plan is shown by the panel and the agent. A page never supplies journal steps or a command to execute. */
export function studioBatchRoutes(parts: KernelParts, processes: ProcessSupervisor) {
  const service = filmService(parts, processes)
  const books = new WeakMap<Session, Map<string, Promise<Book>>>()
  const open = async (documentId: string, ctx: CallContext) => {
    requireScope(ctx.principal, 'own')
    requireScope(ctx.principal, 'edit')
    if (ctx.principal?.kind === 'agent' || (parts.accountNeeded && !ctx.principal?.account))
      throw new KernelError('forbidden', '请从项目所有者的页面发起逐集制作')
    const session = parts.current()
    if (session.documentId !== documentId) throw staleBatch()
    const account = accountOf(ctx.principal)
    let byAccount = books.get(session)
    if (!byAccount) books.set(session, (byAccount = new Map()))
    let loading = byAccount.get(account)
    if (!loading) {
      loading = session.alongside(async () => {
        const file = await journalFile(parts.dataDir, session.project.dir, account)
        return { file, journal: await restoreJournal(file, session) }
      })
      byAccount.set(account, loading)
      void loading.catch(() => byAccount.delete(account))
    }
    const book = await loading
    if (parts.current() !== session) throw staleBatch()
    return { session, book }
  }
  const known = (book: Book, id: string) => {
    if (!book.journal || book.journal.plan.id !== id) throw staleBatch()
    return book.journal
  }
  const snapshot = (journal: BatchJournal, session: Session) => {
    const plan = structuredClone(journal.plan)
    if (plan.state === 'planned' || plan.state === 'paused') {
      try {
        if (!journal.intent || batchStamp(session.bus.document) !== journal.intent.after) checkBatch(journal, session)
        plan.rev = session.bus.rev
      } catch (error) {
        if (!(error instanceof KernelError)) throw error
        plan.blockers.push(error.message)
      }
      const task = journal.tasks[nextStep(plan)]
      if (task && requestOf(journal, task)?.phase === 'queued')
        plan.warnings.push('上次生成可能已计费，继续时只核对原任务或恢复确认尚未提交的任务，不会重新收费提交。')
    }
    return plan
  }
  const execute = async (
    book: Book,
    session: Session,
    ctx: CallContext,
    journal: BatchJournal,
    running: Control,
    ending: AbortSignal,
    agent?: ToolContext,
  ) => {
    const { plan } = journal
    const id = randomUUID()
    const stop = () => {
      if (session.films.job?.id === id && filmUnderWay(session.films.job)) void session.films.cancel(id, ctx.principal)
    }
    const signal = AbortSignal.any([ending, running.stop.signal, ...(agent ? [agent.signal] : [])])
    signal.addEventListener('abort', stop, { once: true })
    try {
      signal.throwIfAborted()
      await reconcile(journal, session)
      if (plan.state !== 'done') {
        checkBatch(journal, session)
        plan.state = 'running'
        plan.confirmation = randomUUID()
        delete plan.error
        await saveJournal(book.file, journal)
        await service.room()
        await session.films.yieldCache()
        signal.throwIfAborted()
        if (parts.current() !== session) throw staleBatch()
        const gateway = parts.gateway
        const about = { id, kind: 'production' as const, cut: `制作 ${plan.spec.episodeIds.length} 集`, by: namedAccount(ctx.principal) }
        await service.start(
          session,
          about,
          '逐集制作失败，请检查媒体和本机运行环境',
          (work) =>
            runBatch(
              parts,
              service,
              session,
              ctx,
              journal,
              book.file,
              { ...work, signal: AbortSignal.any([work.signal, signal]) },
              running.terms,
              agent,
            ),
          gateway ? () => gateway.ask('filmTurn', {}) : undefined,
        ).done
      }
    } catch (error) {
      const message = running.cancel
        ? '已取消剩余任务，已完成的结果保留。'
        : signal.aborted
          ? '已暂停，已完成的结果保留。'
          : error instanceof KernelError
            ? error.message
            : '逐集制作中断，请检查保存状态与本机运行环境。'
      pauseBatch(plan, message, running.cancel)
    } finally {
      signal.removeEventListener('abort', stop)
    }
    await saveJournal(book.file, journal)
    return snapshot(journal, session)
  }
  return {
    async studioBatchStatus(documentId, ctx): Promise<BatchStatus> {
      const { session, book } = await open(documentId, ctx)
      const generators = refusal(ctx.principal, 'run') ? [] : batchGenerators(parts, session, ctx)
      return { generators, ...(book.journal && { batch: snapshot(book.journal, session) }) }
    },
    async studioBatchPlan(documentId, rev, spec, ctx) {
      const { session, book } = await open(documentId, ctx)
      permitted(ctx, spec)
      if (rev !== session.bus.rev) throw staleBatch()
      if (book.writing || book.running || book.journal?.plan.state === 'paused') throw busy()
      book.writing = true
      try {
        return await session.alongside(async (ending) => {
          const journal = await planBatch(parts, session, ctx, spec, book.journal?.outstanding ?? [])
          ending.throwIfAborted()
          await saveJournal(book.file, journal)
          book.journal = journal
          delete book.disclosed
          if (parts.current() !== session || rev !== session.bus.rev) throw staleBatch()
          return snapshot(journal, session)
        })
      } finally {
        delete book.writing
      }
    },
    async studioBatchDisclosure(documentId, id, confirmation, ctx) {
      const { session, book } = await open(documentId, ctx)
      const journal = known(book, id)
      const { plan } = journal
      requireScope(ctx.principal, 'run')
      const check = () => {
        if (book.running || book.writing) throw busy()
        if (
          parts.current() !== session ||
          journal !== book.journal ||
          plan.confirmation !== confirmation ||
          (plan.state !== 'planned' && plan.state !== 'paused') ||
          plan.blockers.length
        )
          throw staleBatch()
        if (!journal.intent || batchStamp(session.bus.document) !== journal.intent.after) checkBatch(journal, session)
      }
      check()
      const rows = await discloseBatch(parts, session, ctx, journal)
      check()
      const terms = new Map(rows.map(({ step, text }) => [step, disclosureHash(text)]))
      if (book.disclosed?.confirmation === confirmation) {
        const before = book.disclosed.terms
        // A page may still be showing the earlier terms. Never let its approval cover a later disclosure.
        if (before.size !== terms.size || rows.some(({ step }) => before.get(step) !== terms.get(step))) {
          plan.confirmation = randomUUID()
          delete book.disclosed
          throw staleBatch()
        }
      } else book.disclosed = { confirmation, terms, clients: new Set() }
      book.disclosed.clients.add(ctx.client ?? '')
      return rows
    },
    async studioBatchRun(documentId, id, confirmation, ctx, agent?: ToolContext) {
      const { session, book } = await open(documentId, ctx)
      const journal = known(book, id)
      const { plan } = journal
      permitted(ctx, plan.spec)
      if (book.running || book.writing) throw busy()
      if (plan.confirmation !== confirmation || (plan.state !== 'planned' && plan.state !== 'paused')) throw staleBatch()
      if (plan.blockers.length) throw new KernelError('refused', plan.blockers[0]!)
      if (!journal.intent) checkBatch(journal, session)
      const approval = book.disclosed
      const ready = approval?.confirmation === confirmation && approval.clients.has(ctx.client ?? '')
      if (plan.steps.some((step) => step.kind === 'generate' && step.state !== 'done') && !ready)
        throw new KernelError('refused', '请先核对本批待生成镜头的发送内容')
      const control: Control = { stop: new AbortController(), cancel: false, terms: ready ? approval.terms : new Map() }
      delete book.disclosed
      const done = session
        .alongside((ending) => execute(book, session, ctx, journal, control, ending, agent))
        .finally(() => {
          delete book.running
        })
      book.running = { control, done }
      return done
    },
    async studioBatchStop(documentId, id, cancel, ctx) {
      const { session, book } = await open(documentId, ctx)
      const journal = known(book, id)
      if (book.writing) throw busy()
      if (book.running) {
        const { running } = book
        running.control.cancel ||= cancel
        running.control.stop.abort()
        return running.done
      }
      if (journal.plan.state === 'paused' || journal.plan.state === 'planned') {
        book.writing = true
        try {
          await session.alongside(async () => {
            await reconcile(journal, session)
            pauseBatch(journal.plan, cancel ? '已取消剩余任务，已完成的结果保留。' : '已暂停，请核对计划后继续。', cancel)
            delete book.disclosed
            await saveJournal(book.file, journal)
          })
        } finally {
          delete book.writing
        }
      }
      return snapshot(journal, session)
    },
  } satisfies Handlers<typeof studioBatchCalls>
}
