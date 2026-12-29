/** Document commands use the open session's bus, including its checks and the agent's own undo history. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync } from 'node:fs'
import { equal, isPlainObject, type Change, type Invocation, type Outcome, type ProjectDocument } from '@picreation/core'
import { EFFECT_SCOPE, OWNER, requireScope } from '../auth'
import { sourceRefusal, withKeptSources } from '../keptSources'
import type { CatalogueEntry } from '../shared/catalogue'
import { KernelError } from '../shared/rpc'
import { overwrites, type Overwrites } from './fresh'
import type { Handles } from './handles'
import type { ToolContext } from './registry'

interface Preview {
  rev: number
  changes: Change[]
}

interface Batch {
  mark: symbol
  since: number
  previews: WeakMap<object, Preview>
  conflict?: Overwrites
}

/** The same call can also write through a page's handler. Its turn alone cannot tell two simultaneous calls apart. */
const active = new AsyncLocalStorage<Batch>()
export const currentBatch = (): symbol | undefined => active.getStore()?.mark

export function withDocumentActions<T>(ctx: ToolContext, work: (batch: Batch) => Promise<T>): Promise<T> {
  const { bus } = ctx.session
  return bus.inBatch(ctx.actor, (mark) => {
    const batch: Batch = { mark, since: bus.rev, previews: new WeakMap() }
    return active.run(batch, work, batch)
  })
}

function refused({ code, message }: Extract<Outcome, { ok: false }>): KernelError {
  if (code === 'denied') return new KernelError('forbidden', message)
  if (code === 'stale') return new KernelError('conflict', 'Not changed: read the affected records again with read_app, then retry.')
  return new KernelError(code === 'invalid_args' ? 'invalid' : 'refused', message)
}

export async function rollbackActions(ctx: ToolContext, mark: symbol): Promise<{ held: string[] }> {
  const { session, actor } = ctx
  if (session.closed) throw new KernelError('conflict', 'The project closed before the changes could be taken back.')
  const back = session.bus.rollback(mark, { actor, grant: ctx.grant('undo') })
  if (!back.ok) throw refused(back)
  ctx.handles.wrote(back.changes, back.rev)
  return { held: back.held }
}

type Resolve = (value: unknown) => unknown

/** Copy only the path to a resolved handle: raw edits may include the whole storyboard or a paste of many cards. */
function fields(value: unknown, resolve: Record<string, Resolve>): unknown {
  if (!isPlainObject(value)) return value
  let changed: Record<string, unknown> | undefined
  for (const [key, convert] of Object.entries(resolve)) {
    if (!Object.hasOwn(value, key)) continue
    const next = convert(value[key])
    if (next === value[key]) continue
    changed ??= { ...value }
    changed[key] = next
  }
  return changed ?? value
}

function items(value: unknown, convert: Resolve): unknown {
  if (!Array.isArray(value)) return value
  let changed: unknown[] | undefined
  for (const [i, item] of value.entries()) {
    const next = convert(item)
    if (next === item) continue
    changed ??= value.slice()
    changed[i] = next
  }
  return changed ?? value
}

/** Only references are handles. A prompt, a paste key, a shot id or a plugin's own JSON may itself say “p1”. */
export function commandArgs(entry: CatalogueEntry, args: unknown, ctx: ToolContext, { nodes } = ctx.session.bus.document): unknown {
  if (!isPlainObject(args)) return args
  const card = (value: unknown) =>
    typeof value === 'string' && /^[pxnf]\d+$/.test(value) && !Object.hasOwn(nodes, value) ? (ctx.handles.lookup(value) ?? value) : value
  if (entry.id.startsWith('edge.')) {
    const end = (value: unknown) => (isPlainObject(value) ? fields(value, { node: card }) : card(value))
    return fields(args, { from: end, to: end })
  }
  if (entry.id === 'shot.use') return fields(args, { card })
  if (entry.id === 'canvas.paste' && Array.isArray(args['nodes'])) {
    if (!args['use'] && !args['edges']) return args
    const keys = new Set(args['nodes'].flatMap((item: unknown) => (isPlainObject(item) ? [item['key']] : [])))
    const ref = (value: unknown) => (keys.has(value) ? value : card(value))
    return fields(args, {
      use: (list) => items(list, ref),
      edges: (list) => items(list, (edge) => fields(edge, { from: ref, to: ref })),
    })
  }
  if (entry.id.startsWith('shot.') || entry.id === 'film.save') return args
  const step = (value: unknown) => {
    if (typeof value !== 'string' || !/^s\d+$/.test(value)) return value
    const id = card(args['id'])
    const existing = typeof id === 'string' && nodes[id]?.params['steps']
    if (Array.isArray(existing) && existing.some((item: unknown) => isPlainObject(item) && item['id'] === value)) return value
    return ctx.handles.lookup(value) ?? value
  }
  const cards = (list: unknown) => items(list, (item) => fields(item, { id: card }))
  return fields(args, {
    id: card,
    ids: (list) => items(list, card),
    items: cards,
    moves: cards,
    frames: cards,
    step,
    after: step,
    steps: (list) => items(list, (item) => fields(item, { id: step })),
  })
}

/** Generic document edits cannot supply the media snapshots that only the handle-based studio tools resolve. */
export function suppliesStudioFiles(args: unknown): boolean {
  if (!isPlainObject(args)) return false
  const studio = (recipe: unknown) => isPlainObject(recipe) && isPlainObject(recipe.creation) && recipe.creation.studio !== undefined
  if (studio(args.recipe)) return true
  const params = args.params
  if (
    isPlainObject(params) &&
    (studio(params.recipe) ||
      (Array.isArray(params.results) &&
        params.results.some(
          (r: unknown) =>
            isPlainObject(r) &&
            (r.mesh !== undefined ||
              r.layers !== undefined ||
              r.tracking !== undefined ||
              r.extras !== undefined ||
              r.studioData !== undefined ||
              (isPlainObject(r.made) && studio(r.made.recipe))),
        )))
  )
    return true
  return [args.nodes, args.items, args.cards].some((list) => Array.isArray(list) && list.some(suppliesStudioFiles))
}

function invocation(entry: CatalogueEntry, args: unknown, ctx: ToolContext, preview?: ProjectDocument): Invocation {
  const { actor, session, turn, turnLabel } = ctx
  if (entry.source !== 'command' || !entry.effect) throw new KernelError('invalid', 'Expected a document command from find_action.')
  requireScope(ctx.principal, EFFECT_SCOPE[entry.effect])
  if (session.closed) throw new KernelError('conflict', 'The project changed. Read the open project with read_app first.')
  if (entry.id === 'shot.importManga')
    throw new KernelError('invalid', 'Use import_manga with a card and result, not supplied crops or files.')
  if (suppliesStudioFiles(args))
    throw new KernelError('invalid', 'Use edit_studio or edit_layers with project handles, not embedded source files.')
  const request = { command: entry.id, args }
  const why = sourceRefusal(request, preview ?? session.bus.document, (asset) => {
    if (preview) return session.project.peekAsset(asset) !== null
    const path = session.project.assetPath(asset)
    return path !== null && existsSync(path)
  })
  if (why) throw new KernelError('invalid', why)
  return {
    ...request,
    actor,
    ...session.stepAccount(ctx.account),
    ...(turn === undefined ? {} : { turn }),
    ...(turnLabel === undefined ? {} : { turnLabel }),
  }
}

function remember(handles: Handles, changes: readonly Change[], rev: number, state: { document: ProjectDocument; rev: number }): void {
  handles.wrote(changes, rev)
  const made = changes.flatMap(({ table, id, before }) => (table === 'nodes' && !before ? [id] : []))
  if (made.length) handles.saw(made, state)
}

export function previewCommand(
  entry: CatalogueEntry,
  args: unknown,
  ctx: ToolContext,
  sequence?: { document: ProjectDocument; since?: number; reads?: Handles; newId: () => string; result?: unknown },
): Change[] {
  const { bus } = ctx.session
  const request = invocation(entry, args, ctx, sequence?.document ?? bus.document)
  const handles = sequence ? (sequence.reads ??= ctx.handles.previewReads()) : ctx.handles
  if (sequence) {
    request.unseen = (changes) => {
      const over = overwrites(bus, ctx.actor, handles, changes, (id) => id)
      return over || unseen(ctx, changes, sequence.since ?? bus.rev, handles, sequence.document) ? 'record changed' : null
    }
  }
  const outcome = bus.preview(request, sequence)
  if (!outcome.ok) throw refused(outcome)
  if (sequence) {
    remember(handles, outcome.changes, outcome.rev, { document: sequence.document, rev: outcome.rev })
    sequence.result = outcome.result ?? { rev: outcome.rev, ids: outcome.changes.map(({ id }) => id) }
  } else if (isPlainObject(args)) active.getStore()?.previews.set(args, outcome)
  return outcome.changes
}

/** A draft uses temporary ids for additions. Every existing record, including one a removal takes with it, must match. */
function differs(preview: Preview, changes: readonly Change[]): boolean {
  const expected = new Map(preview.changes.flatMap(({ table, id, before }) => (before ? [[`${table}:${id}`, before] as const] : [])))
  for (const { table, id, before } of changes) {
    if (!before) continue
    const key = `${table}:${id}` as const
    if (!equal(expected.get(key), before)) return true
    expected.delete(key)
  }
  return expected.size > 0
}

/** A line is seen with its destination card. For a new line both ends must still be as the agent read them. */
function unseen(
  ctx: ToolContext,
  changes: readonly Change[],
  since: number,
  handles = ctx.handles,
  document = ctx.session.bus.document,
): boolean {
  const { bus } = ctx.session
  const stale = (id: string) => {
    const node = document.nodes[id]
    if (!node) return false
    if (handles.seen(id)) return !handles.knows(id, node, bus.writtenAt('nodes', id))
    return bus.writtenAt('nodes', id) > Math.max(since, handles.readAt([id]))
  }
  for (const { table, id, before, after } of changes) {
    if (table === 'nodes') {
      if (before && (!after || !handles.seen(id)) && stale(id)) return true
      continue
    }
    if (before && 'to' in before) {
      const seen = Math.max(handles.readAt([id]), handles.readAt([before.to.node]))
      if (bus.writtenAt('edges', id) > (seen || since)) return true
    }
    for (const edge of [before, after]) if (edge && 'to' in edge && (stale(edge.from.node) || stale(edge.to.node))) return true
  }
  return false
}

export async function documentAction(entry: CatalogueEntry, args: unknown, ctx: ToolContext): Promise<unknown> {
  const { session, handles, actor, keptSource } = ctx
  const { bus } = session
  const batch = active.getStore()
  const since = batch?.since ?? bus.rev
  const expected = isPlainObject(args) ? batch?.previews.get(args) : undefined
  ctx.signal.throwIfAborted()
  const request = invocation(entry, args, ctx)
  if (keptSource) {
    const withSources = withKeptSources(request, bus.document, (model) => keptSource(model, ctx.account ?? OWNER))
    if (withSources instanceof Promise) request.args = (await withSources).args
  }
  ctx.signal.throwIfAborted()
  if (session.closed || !ctx.stands()) throw new KernelError('conflict', 'The project or approval changed. Check this action again.')
  let own: readonly Change[] = []
  let over: Overwrites | undefined
  const outcome = bus.execute({
    ...request,
    ...(entry.effect === 'destructive' ? { grant: ctx.grant(entry.id) } : {}),
    unseen(changes) {
      own = changes
      over = overwrites(bus, actor, handles, changes, (id) => id)
      if (over) return over.error.message
      if (expected && expected.rev !== bus.rev && differs(expected, changes)) return 'preview changed'
      return unseen(ctx, changes, since) ? 'record changed' : null
    },
  })
  if (!outcome.ok) {
    if (over) {
      // Only the final batch reply knows whether the caller gets the whole refusal.
      if (batch) batch.conflict = over
      else over.tell()
      throw over.error
    }
    throw refused(outcome)
  }
  remember(handles, own, outcome.rev, bus)
  if (entry.id === 'film.save') await session.written(outcome.rev)
  return outcome.result ?? { rev: outcome.rev, ids: own.map(({ id }) => id) }
}
