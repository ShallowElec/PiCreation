/** For the page's tests: a project others work in too, with its kernel, and the page that has it open. */
import {
  CommandBus,
  CommandError,
  defineCommand,
  type Actor,
  type CommandDef,
  type ProjectDocument,
  type Transaction,
} from '@picreation/core'
import type { AgentState } from '@picreation/kernel/shared/agent'
import type { Session, Update } from '@picreation/kernel/shared/api'
import { readImage } from '@picreation/kernel/shared/image'
import type { Worded } from '@picreation/kernel/shared/reason'
import { placeAfter, withDrafts, type Step } from '@picreation/kernel/shared/steps'
import { act } from 'react'
import { vi } from 'vitest'
import { api } from './bridge'
import { Store } from './store'

/** The page's agent with a single signed-in, metered provider. */
export const signedInAgent: AgentState = {
  providers: [{ id: 'p', name: '提供商', auth: ['api_key'], billing: 'metered', loggedIn: 'api_key', models: ['opus'], latest: 'opus' }],
  running: [],
  receipts: [],
}

/** What the kernel says of a project whose disk is full. */
export const FULL: Required<Worded> = {
  message: '项目未保存到磁盘：磁盘空间不足，腾出空间后重试',
  detail: "ENOSPC: no space left on device, open 'project.json'",
}

/** Arguments a command takes as they are. */
export const anyArgs = <A>() => ({ safeParse: (data: unknown) => ({ success: true, data }) }) as unknown as CommandDef<A>['args']

const write = (tx: Transaction, id: string, change: (steps: Step[]) => Step[]) => {
  const node = tx.document.nodes[id]!
  tx.put('nodes', { ...node, params: { ...node.params, steps: change(readImage(node)!.steps) } })
}
export const setParams = defineCommand({
  id: 'node.setParams',
  title: '修改卡片',
  effect: 'edit',
  about: { plumbing: 'a test' },
  args: anyArgs<{ id: string; params: object }>(),
  run: (tx, { id, params }) => tx.put('nodes', { ...tx.document.nodes[id]!, params: { ...tx.document.nodes[id]!.params, ...params } }),
})

/** What sets the edit steps of a picture, for its owner alone. */
export const stepCommands = [
  defineCommand({
    id: 'image.putStep',
    title: '添加步骤',
    effect: 'edit',
    about: { plumbing: 'a test' },
    args: anyArgs<{ id: string; after: string | null; step: Step }>(),
    run: (tx, { id, after, step }) =>
      write(tx, id, (had) => {
        const steps = had.filter((s) => s.draft === undefined)
        const at = placeAfter(steps, after)
        if (at < 0) throw new CommandError(`this picture has no step ${after}`)
        return steps.toSpliced(at, 0, step.on ? step : { ...step, draft: 'owner' })
      }),
  }),
  defineCommand({
    id: 'image.setSteps',
    title: '修改编辑步骤',
    effect: 'edit',
    about: { plumbing: 'a test' },
    args: anyArgs<{ id: string; steps: Step[] }>(),
    run: (tx, { id, steps }) =>
      write(tx, id, (had) => withDrafts(steps, steps.some((s) => s.draft) ? had.filter((s) => s.draft === undefined) : had)),
  }),
]

/** The project holds `document` and takes `commands`; the page's session says what else `session` does. */
export function openProject(commands: readonly Pick<CommandDef, 'id'>[], document?: ProjectDocument, session: object = {}) {
  const empty: ProjectDocument = { nodes: {}, edges: {} }
  const given = { documentId: 'start 1', document: document ?? empty, rev: 0, runs: [], ...session }
  const store = new Store(given as unknown as Session, { state: 'idle' })
  let [bus, starts] = [undefined as unknown as CommandBus, 0]
  /** Starts the kernel, with revisions of its own; the page hears of what changes while it is connected. */
  const start = (document?: ProjectDocument) => {
    starts++
    const onListenerError = (error: unknown) => {
      throw error
    }
    bus = new CommandBus(commands as unknown as CommandDef[], { newId: () => '', onListenerError, ...(document ? { document } : {}) })
    bus.subscribe((broadcast) => store.state.online && store.update({ broadcast, history: {} } satisfies Update))
  }
  start(document)
  /** Does what someone else asks for. */
  const others = (command: string, args: unknown, actor: Actor = 'user:other') => act(() => void bus.execute({ command, args, actor }))
  /** Has whoever else is there, or `actor`, undo what they did last. */
  const undoTheirs = (actor: Actor = 'user:other') => act(() => void bus.undoByActor(actor, { actor }))
  const pass = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))
  const disconnect = () => act(() => store.set({ online: false }))
  /** Connects the page again, by now to the project in the folder `dir`. */
  const connect = (dir = store.state.project.dir) =>
    act(() => {
      store.set({ doc: bus.document, rev: bus.rev, documentId: `start ${starts}`, project: { ...store.state.project, dir } })
      store.set({ online: true })
    })

  let reached = Promise.resolve()
  /** Holds back what the page sends until the function it returns is called. */
  const hold = () => {
    let release!: () => void
    reached = new Promise((resolve) => (release = resolve))
    return async () => {
      release()
      await pass()
    }
  }
  /** What goes wrong with the next saves the kernel takes, one each. */
  const troubles: ('no answer' | 'no news' | 'disk full' | 'refused' | 'forgotten')[] = []
  /** When the page sent each save. */
  const times: number[] = []
  const saves = vi.spyOn(api, 'execute').mockImplementation(async ({ command, args, baseRev, documentId, id }) => {
    times.push(Date.now())
    await reached
    if (!store.state.online) throw new Error('not connected')
    if (documentId !== undefined && documentId !== `start ${starts}`) return { ok: false, code: 'stale', rev: -1, message: '' }
    const trouble = troubles.shift()
    if (trouble === 'no answer' || trouble === 'no news') store.set({ online: false })
    if (trouble === 'refused') return { ok: false, code: 'invalid_args', rev: bus.rev, message: '' }
    if (trouble === 'forgotten') return { ok: false, code: 'forgotten', rev: bus.rev, message: '' }
    const outcome = bus.execute({ command, args, actor: 'user', baseRev: baseRev!, id: id! })
    if (trouble === 'no answer') throw new Error('connection lost')
    return trouble === 'disk full' && outcome.ok ? { ok: false, code: 'unsaved', rev: outcome.rev, ...FULL } : outcome
  })
  const restart = () => start(bus.document)
  const nodes = () => bus.document.nodes
  return { store, nodes, others, undoTheirs, pass, disconnect, connect, restart, hold, troubles, times, saves }
}
