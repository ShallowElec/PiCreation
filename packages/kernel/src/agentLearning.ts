/** A private notebook, never part of the project, its activity or a model transcript. */
import { randomUUID } from 'node:crypto'
import { requireScope } from './auth'
import type { GatewayLink } from './gatewayLink'
import { learningText, type LearningEvidence } from './learningEvidence'
import { accessLearning, type LearningRequest } from './learningStore'
import { holderOf } from './personal'
import type { Session } from './session'
import type { LearningChange, LearningEntry, LearningState } from './shared/learning'
import { KernelError, type CallContext } from './shared/rpc'

function owner({ principal, agent }: CallContext) {
  requireScope(principal, 'edit')
  if (agent || principal?.acting || principal?.kind === 'agent') throw new KernelError('forbidden', '请从自己的项目页面管理记忆和技能')
  return holderOf(principal)
}

export class AgentLearning {
  readonly #root: string
  readonly #gateway: GatewayLink | undefined

  constructor(dataDir: string, gateway?: GatewayLink) {
    this.#root = dataDir
    this.#gateway = gateway
  }

  read(session: Session, caller: CallContext): Promise<LearningState> {
    return this.#access(session, caller, { kind: 'read' })
  }

  /** Read only the authorized model context and reserve the personal notes until this turn ends. */
  start(session: Session, caller: CallContext, turn: string): Promise<LearningState> {
    return this.#access(session, caller, { kind: 'start', turn })
  }

  /** Closing the project or revoking a device must not prevent release. */
  async end(_session: Session, { principal }: CallContext, turn: string): Promise<void> {
    if (this.#gateway && principal?.kind === 'person' && principal.account && principal.device)
      await this.#gateway.ask('endLearning', { account: principal.account, device: principal.device.id, turn })
  }

  change(
    session: Session,
    caller: CallContext,
    revision: number,
    change: LearningChange,
    source: LearningEntry['source'],
    signal?: AbortSignal,
  ): Promise<LearningState> {
    return this.#access(session, caller, { kind: 'change', revision, change, source }, signal)
  }

  async observe(session: Session, caller: CallContext, evidence: LearningEvidence): Promise<void> {
    const { id, sample, text } = evidence
    if (learningText(id) !== text) throw new KernelError('invalid', '请检查偏好建议的来源')
    await this.#access(session, caller, { kind: 'observe', id, sample })
  }

  /** Only for a direct request from the person. Saving it does not opt this project into learning or sending notes. */
  remember(session: Session, caller: CallContext, text: string, signal?: AbortSignal): Promise<LearningState> {
    return this.#access(session, caller, { kind: 'remember', text }, signal)
  }

  #access(session: Session, caller: CallContext, request: Extract<LearningRequest, { kind: 'observe' }>): Promise<null>
  #access(
    session: Session,
    caller: CallContext,
    request: Exclude<LearningRequest, { kind: 'observe' }>,
    signal?: AbortSignal,
  ): Promise<LearningState>
  async #access(session: Session, caller: CallContext, request: LearningRequest, signal?: AbortSignal): Promise<LearningState | null> {
    const holder = owner(caller)
    return session.alongside(async (ending) => {
      const check = () => {
        // An observation belongs to an action that has already succeeded. Session.close waits for it to drain.
        if ((ending.aborted && request.kind !== 'observe') || signal?.aborted) throw new KernelError('refused', '记忆和技能操作已取消')
        if (holder !== owner(caller)) throw new KernelError('conflict', '身份已更改，请刷新后重试')
      }
      const gateway = this.#gateway
      if (!gateway)
        return accessLearning({ dataDir: this.#root, personDir: this.#root, projectDir: session.project.dir, holder }, request, check)
      check()
      const { principal } = caller
      if (principal?.kind !== 'person' || !principal.account || principal.id !== principal.account || !principal.device)
        throw new KernelError('forbidden', '请从自己的项目页面管理记忆和技能')
      const operation = { account: principal.account, device: principal.device.id, operation: randomUUID() }
      const stop = request.kind === 'observe' ? undefined : signal ? AbortSignal.any([ending, signal]) : ending
      const reply = Promise.withResolvers<LearningState | null>()
      // A change can still be queued behind a write from another project's kernel.
      const cancel = () => void gateway.ask('cancelLearning', operation).catch(reply.reject)
      stop?.addEventListener('abort', cancel, { once: true })
      try {
        void gateway.ask('learning', { ...operation, request }).then(reply.resolve, reply.reject)
        const state = await reply.promise
        check()
        return state
      } catch (error) {
        // The gateway might have reserved the notes just before the caller went away.
        if (request.kind === 'start')
          await gateway.ask('endLearning', { account: operation.account, device: operation.device, turn: request.turn })
        throw error
      } finally {
        stop?.removeEventListener('abort', cancel)
      }
    })
  }
}
