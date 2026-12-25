import { callUnderWay, type CallRecord } from '../activity'
import { OWNER } from '../auth'
import type { Ledger } from '../ledger'
import { digestOf } from '../questions'
import { KernelError } from '../shared/rpc'
import type { Consent } from '../spend'
import { Waits } from './consent'
import type { ToolContext, ToolResult } from './registry'

// These actions can encounter a price question inside their handler. Nothing may be recorded as started while it waits.
const AT_GATE = new Set([
  'run',
  'runSteps',
  'continueRuns',
  'runPluginCommand',
  'selectObject',
  'applyFix',
  'colabGenerate',
  'machinesConnect',
  'machineInstall',
  'machineDownload',
  'machineUpload',
  'savePreferences',
])

interface Context extends Pick<ToolContext, 'actor' | 'account' | 'turn' | 'loose' | 'signal' | 'mode' | 'stands' | 'deferred'> {
  session: Pick<ToolContext['session'], 'ledger'>
}

type Blocked = { error: unknown; waits: ToolResult | undefined; ruled: CallRecord['ruled'] }
interface Pending {
  digest: string
  began: Promise<Blocked | undefined>
}

const pending = new WeakMap<Ledger, Map<string, Pending>>()
const gates = new WeakMap<Context, NonNullable<Consent['beforeSpend']>>()

/** The dispatcher attaches this to each actual spend of the line, even those a plugin makes across the process boundary. */
export const beforeSpend = (ctx: Context): Consent['beforeSpend'] => gates.get(ctx)

/**
 * While deciding, a retry gets the same question or refusal. Only an approved request about to leave gets a durable
 * marker. After it leaves, neither a second question nor an error proves that the platform did not charge.
 */
export async function once(ctx: Context, key: string, id: string, args: unknown, start: () => Promise<unknown>): Promise<unknown> {
  const { actor, turn, signal } = ctx
  const { ledger } = ctx.session
  if (!key.trim()) throw new KernelError('invalid', 'Give this spend a nonempty once key. Reuse it when retrying this line.')
  if (turn === undefined) throw new KernelError('invalid', 'Start a task before spending and pass its handle as task.')
  signal.throwIfAborted()
  const scoped = digestOf('once', [ctx.account ?? OWNER, actor, turn, key])
  const digest = digestOf(id, args)
  const calls = pending.get(ledger) ?? new Map<string, Pending>()
  const first = calls.get(scoped)
  const prior = first?.digest ?? ledger.reserved(scoped)
  if (prior !== undefined) {
    if (prior !== digest)
      throw new KernelError('invalid', 'This once key belongs to a different spend in this task. Use a new key only for a new spend.')
    const blocked = await first?.began
    signal.throwIfAborted()
    if (!blocked) return { alreadyStarted: true }
    if (blocked.waits) {
      const record = callUnderWay.getStore()
      if (record) record.ruled = blocked.ruled
      ctx.deferred?.(blocked.waits)
    }
    throw blocked.error
  }

  const began = Promise.withResolvers<Blocked | undefined>()
  pending.set(ledger, calls)
  calls.set(scoped, { digest, began: began.promise })
  let started = false
  let closed = false
  let written: Promise<() => Promise<void>> | undefined
  const save = () => (written ??= ledger.reserve(scoped, digest, ctx.loose ? { actor, turn } : undefined))
  const sent = () => {
    started = true
    began.resolve(undefined)
  }
  const checkOpen = () => {
    signal.throwIfAborted()
    if (closed) throw new KernelError('refused', 'The call ended before this spend could start.')
  }
  const prepare = async () => {
    checkOpen()
    const mode = ctx.mode
    await save()
    return () => {
      checkOpen()
      const now = ctx.mode
      if (!ctx.stands() || (mode !== now && (now === 'review' || mode === 'bypass')))
        throw new KernelError('refused', 'The mode changed. Submit this line again for review.')
      sent()
    }
  }
  try {
    if (AT_GATE.has(id)) gates.set(ctx, prepare)
    else {
      const commit = await prepare()
      commit()
    }
    const result = await start()
    if (!started) {
      // A plugin may consume the error from its price question and return normally. A genuinely free call can finish
      // without reaching the gate at all, e.g. connecting a machine which is already online.
      const waits = ctx.deferred?.()
      if (waits) throw new Waits(waits)
      await save()
      sent()
    }
    return result
  } catch (error) {
    if (!started) {
      closed = true
      const waits = ctx.deferred?.() ?? (error instanceof Waits ? error.answer : undefined)
      began.resolve({ error, waits, ruled: callUnderWay.getStore()?.ruled })
      if (written) {
        const release = await written
        await release()
      }
    }
    throw error
  } finally {
    closed = true
    calls.delete(scoped)
    gates.delete(ctx)
  }
}
